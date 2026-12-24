import {
  Enums,
  RenderingEngine,
  cache,
  getGpuMemoryTotal,
  init as initCornerstone,
  isCornerstoneInitialized,
  setVolumesForViewports,
  volumeLoader,
  type Types,
} from "@cornerstonejs/core"
import type { ArtifactRef, RegularGrid, Vec3 } from "@medical-spatial/contracts"
import {
  flatOffsetZYX,
  validateRegularGrid,
  voxelToWorldLPS,
  worldLPSToVoxel,
} from "@medical-spatial/spatial"
import {
  ResourceBudgetManager,
  type ResourceUsageInput,
} from "./resource-budget.js"
import { CornerstoneDistanceToolManager } from "./distance-tool.js"
import { SliceFetchScheduler, isAbortLikeError } from "./slice-scheduler.js"
import {
  DEFAULT_WINDOW_LEVEL_PRESETS,
  resolveModalityAndIntensityUnit,
  type MprPlane,
  type PlaneOrientationLabels,
  type SliceRescaleEntry,
  type WebGL2DriverLimits,
} from "./types.js"
import {
  DEFAULT_AXIAL_SLICE_CACHE_BUDGET_BYTES,
  type CapabilityBlockReasonCode,
  type CoreDistanceMeasurementInput,
  type FirstFrameEvent,
  type FrameQuality,
  type GeometryCapability,
  type IsolatedLateEvent,
  type IsolatedLateEventKind,
  type MountViewerOptions,
  type MprReadyEvent,
  type OpenVolumeOptions,
  type PlaneLandmarkProbe,
  type PlaneSliceStatus,
  type QuantitativeActionKind,
  type QuantitativeActionResult,
  type ResourceBudgetLimits,
  type ResourceBudgetSnapshot,
  type StudyEventAttribution,
  type ViewerAxialSliceData,
  type ViewerCapabilities,
  type ViewerCrosshairState,
  type ViewerDataSource,
  type ViewerDistanceMeasurementRecord,
  type ViewerErrorEvent,
  type ViewerInteractionMode,
  type ViewerLayout,
  type ViewerLifecycleStage,
  type ViewerMaskVolumeData,
  type ViewerProgressEvent,
  type ViewerSegmentDescriptor,
  type ViewerSegmentState,
  type ViewerState,
  type ViewerTelemetry,
  type ViewerViewportAttachConfig,
  type VolumeBackingMode,
  type VolumeBackingStage,
  type VolumeDataIntegritySummary,
} from "./viewer-types.js"
import {
  decomposeGridForCornerstone,
  lpsDirectionToAnatomicalLabel,
  probeWebGL2DriverLimits,
  readJsHeapUsedBytes,
} from "./webgl-limits.js"

const MPR_PLANES: readonly MprPlane[] = ["axial", "coronal", "sagittal"]

const DEFAULT_ORIENTATION_LABELS: Record<MprPlane, PlaneOrientationLabels> = {
  axial: { top: "A", bottom: "P", left: "R", right: "L" },
  coronal: { top: "S", bottom: "I", left: "R", right: "L" },
  sagittal: { top: "S", bottom: "I", left: "A", right: "P" },
}

const TWO_D_ORIENTATION_LABELS: PlaneOrientationLabels = {
  top: "2D-T",
  bottom: "2D-B",
  left: "2D-L",
  right: "2D-R",
}

const MIN_ZOOM = 0.25
const MAX_ZOOM = 16
const BATCH_SLICE_CHUNK_SIZE = 16
const MAX_CONCURRENT_SLICE_FETCHES = 4
const MAX_CONCURRENT_MASK_LOADS = 4
const MAX_ISOLATED_LATE_EVENT_HISTORY = 50

type TypedVolumeArray = Int16Array | Uint16Array | Uint8Array | Float32Array

export class ViewerCapabilityError extends Error {
  readonly code: CapabilityBlockReasonCode
  readonly action: QuantitativeActionKind

  constructor(
    code: CapabilityBlockReasonCode,
    action: QuantitativeActionKind,
    message: string,
  ) {
    super(message)
    this.name = "ViewerCapabilityError"
    this.code = code
    this.action = action
  }
}

interface StudySessionContext {
  readonly studySessionId: string
  readonly openGeneration: number
  readonly volume: ArtifactRef
  readonly volumeRefKey: string
  readonly projectId: string | null
  readonly workspaceId: string | null
  readonly authSessionId: string | null
  readonly permissions: readonly string[]
  readonly dataSource: ViewerDataSource
}

interface PinnedRecoverySnapshot {
  readonly session: StudySessionContext
  readonly segmentationRef: ArtifactRef | null
  readonly crosshairVoxel: [number, number, number] | null
  readonly windowWidth: number
  readonly windowLevel: number
  readonly windowPresetId: string
  readonly layout: ViewerLayout
  readonly geometryCapability: GeometryCapability
  readonly wasMprReady: boolean
  readonly volumeBackingMode: VolumeBackingMode
  readonly axialSliceCacheBudgetBytes: number
  readonly segmentOverrides: ReadonlyArray<{
    readonly segmentId: string
    readonly visible: boolean
    readonly opacity: number
    readonly colorRgb: [number, number, number]
  }>
  readonly selectedSegmentId: string | null
}

interface InternalSegment {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  colorRgb: [number, number, number]
  visible: boolean
  opacity: number
  readonly voxelCount: number
  readonly volumeMm3: number
  readonly volumeMl: number
  readonly bboxIjk:
    | readonly [number, number, number, number, number, number]
    | null
  readonly previewMeshBytes: number | null
  volumeMask: ViewerMaskVolumeData | null
  readonly axialSliceMasks: Map<number, Uint8Array>
}

interface PlaneBinding {
  readonly plane: MprPlane
  readonly viewportId: string
  hostEl: HTMLElement
  csEl: HTMLDivElement
  stageCanvas: HTMLCanvasElement
  overlayCanvas: HTMLCanvasElement
  zoom: number
  pan: [number, number]
  baseParallelScale: number | null
  listenerAbort: AbortController
  maskCanvas: HTMLCanvasElement | null
  maskCtx: CanvasRenderingContext2D | null
  maskImgData: ImageData | null
  maskRgba32: Uint32Array | null
  maskCacheKey: string | null
  stageOffCanvas: HTMLCanvasElement | null
  stageOffCtx: CanvasRenderingContext2D | null
  stageImgData: ImageData | null
  stageScratchRgba: Uint8ClampedArray | null
}

let nextViewerInstanceId = 1

function nowMs(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now()
}

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100
}

function normalizeZero(v: number): number {
  return v === 0 ? 0 : v
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)))
}

function clampFloat(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function normalizePositiveBudgetBytes(
  value: number | undefined,
  fallback: number,
): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback
}

function bytesPerVoxelForDtype(dtype: RegularGrid["dtype"]): number {
  switch (dtype) {
    case "uint8":
      return 1
    case "int16":
    case "uint16":
      return 2
    case "float32":
      return 4
  }
}

function allocateVolumeBuffer(
  dtype: RegularGrid["dtype"],
  length: number,
): TypedVolumeArray {
  switch (dtype) {
    case "int16":
      return new Int16Array(length)
    case "uint16":
      return new Uint16Array(length)
    case "uint8":
      return new Uint8Array(length)
    case "float32":
      return new Float32Array(length)
  }
}

function metadataForDtype(dtype: RegularGrid["dtype"]): {
  BitsAllocated: number
  BitsStored: number
  HighBit: number
  PixelRepresentation: number
} {
  switch (dtype) {
    case "uint8":
      return { BitsAllocated: 8, BitsStored: 8, HighBit: 7, PixelRepresentation: 0 }
    case "uint16":
      return { BitsAllocated: 16, BitsStored: 16, HighBit: 15, PixelRepresentation: 0 }
    case "float32":
      return { BitsAllocated: 32, BitsStored: 32, HighBit: 31, PixelRepresentation: 1 }
    case "int16":
    default:
      return { BitsAllocated: 16, BitsStored: 16, HighBit: 15, PixelRepresentation: 1 }
  }
}

function getOrientationAxis(plane: MprPlane): Enums.OrientationAxis {
  switch (plane) {
    case "axial":
      return Enums.OrientationAxis.AXIAL
    case "coronal":
      return Enums.OrientationAxis.CORONAL
    case "sagittal":
      return Enums.OrientationAxis.SAGITTAL
  }
}

function blendRgbaPixel(
  rgba: Uint8ClampedArray,
  pixelIndex: number,
  r: number,
  g: number,
  b: number,
  alpha: number,
): void {
  const p = pixelIndex * 4
  const prevA255 = rgba[p + 3]
  if (prevA255 === 0) {
    rgba[p] = r
    rgba[p + 1] = g
    rgba[p + 2] = b
    rgba[p + 3] = Math.round(alpha * 255)
    return
  }
  const invA = 1 - alpha
  const prevA = prevA255 / 255
  const outA = alpha + prevA * invA
  if (outA <= 0) return
  rgba[p] = Math.round((r * alpha + rgba[p] * prevA * invA) / outA)
  rgba[p + 1] = Math.round((g * alpha + rgba[p + 1] * prevA * invA) / outA)
  rgba[p + 2] = Math.round((b * alpha + rgba[p + 2] * prevA * invA) / outA)
  rgba[p + 3] = Math.round(outA * 255)
}

function createAbortError(message = "Operation aborted"): Error {
  const err = new Error(message)
  err.name = "AbortError"
  return err
}

function formatVolumeRefKey(ref: ArtifactRef | null): string | null {
  return ref ? `${ref.id}@${ref.revision}` : null
}

function hasEditPermission(permissions: readonly string[]): boolean {
  if (permissions.length === 0) return true
  return permissions.some((p) => {
    const lower = p.toLowerCase()
    return (
      lower === "*" ||
      lower.includes("write") ||
      lower.includes("edit") ||
      lower.includes("annotate")
    )
  })
}

function estimateSegmentPreviewMeshBytes(seg: InternalSegment): number {
  if (!seg.visible || seg.voxelCount <= 0) return 0
  if (seg.previewMeshBytes !== null && seg.previewMeshBytes >= 0) {
    return seg.previewMeshBytes
  }
  // Surface area scales ~ V^(2/3); approximate vertices + normals + indices (~144 B per surface patch)
  return Math.max(65_536, Math.round(Math.pow(seg.voxelCount, 2 / 3) * 144))
}

function validateAxialSlice(
  slice: ViewerAxialSliceData | null | undefined,
  expectedZ: number,
  nx: number,
  ny: number,
  dtype: RegularGrid["dtype"],
): ViewerAxialSliceData {
  if (!slice || typeof slice !== "object") {
    throw new Error(`Missing axial slice frame for z=${expectedZ}.`)
  }
  if (slice.sliceIndex !== expectedZ) {
    throw new Error(
      `Axial slice index mismatch: expected z=${expectedZ}, received z=${slice.sliceIndex}.`,
    )
  }
  if (slice.width !== nx || slice.height !== ny) {
    throw new Error(
      `Axial slice dimensions mismatch for z=${expectedZ}: expected ${nx}x${ny}, received ${slice.width}x${slice.height}.`,
    )
  }
  if (slice.dtype !== dtype) {
    throw new Error(
      `Axial slice dtype mismatch for z=${expectedZ}: expected "${dtype}", received "${slice.dtype}".`,
    )
  }
  const expectedPixels = nx * ny
  const expectedBpv = bytesPerVoxelForDtype(dtype)
  const minBytes = expectedPixels * expectedBpv
  if (!slice.rawValues || slice.rawValues.length !== expectedPixels) {
    throw new Error(
      `Axial slice pixel length mismatch for z=${expectedZ}: expected ${expectedPixels}, received ${slice.rawValues?.length ?? 0}.`,
    )
  }
  if (
    slice.rawValues.BYTES_PER_ELEMENT !== expectedBpv ||
    slice.rawValues.byteLength < minBytes
  ) {
    throw new Error(
      `Axial slice typed-array byte mismatch for z=${expectedZ}: expected ${expectedBpv} B/voxel (>=${minBytes} B), received ${slice.rawValues.BYTES_PER_ELEMENT} B/voxel (${slice.rawValues.byteLength} B).`,
    )
  }
  if (!Number.isFinite(slice.byteLength) || slice.byteLength < minBytes) {
    throw new Error(
      `Axial slice byteLength truncated for z=${expectedZ}: expected >=${minBytes}, received ${slice.byteLength}.`,
    )
  }
  if (
    !Number.isFinite(slice.rescaleSlope) ||
    slice.rescaleSlope === 0 ||
    !Number.isFinite(slice.rescaleIntercept)
  ) {
    throw new Error(
      `Invalid rescale metadata on axial slice z=${expectedZ} (slope=${slice.rescaleSlope}, intercept=${slice.rescaleIntercept}).`,
    )
  }
  return slice
}

function computeOrientationLabelsFromGrid(
  grid: RegularGrid,
): Record<MprPlane, PlaneOrientationLabels> {
  const geom = decomposeGridForCornerstone(grid)
  const d0: Vec3 = [geom.direction[0], geom.direction[1], geom.direction[2]]
  const d1: Vec3 = [geom.direction[3], geom.direction[4], geom.direction[5]]
  const d2: Vec3 = [geom.direction[6], geom.direction[7], geom.direction[8]]
  const neg = (v: Vec3): Vec3 => [-v[0], -v[1], -v[2]]
  return {
    axial: {
      top: lpsDirectionToAnatomicalLabel(neg(d1)),
      bottom: lpsDirectionToAnatomicalLabel(d1),
      left: lpsDirectionToAnatomicalLabel(neg(d0)),
      right: lpsDirectionToAnatomicalLabel(d0),
    },
    coronal: {
      top: lpsDirectionToAnatomicalLabel(d2),
      bottom: lpsDirectionToAnatomicalLabel(neg(d2)),
      left: lpsDirectionToAnatomicalLabel(neg(d0)),
      right: lpsDirectionToAnatomicalLabel(d0),
    },
    sagittal: {
      top: lpsDirectionToAnatomicalLabel(d2),
      bottom: lpsDirectionToAnatomicalLabel(neg(d2)),
      left: lpsDirectionToAnatomicalLabel(neg(d1)),
      right: lpsDirectionToAnatomicalLabel(d1),
    },
  }
}

function sampleSegmentAtVoxel(
  seg: InternalSegment,
  nx: number,
  x: number,
  y: number,
  z: number,
): boolean {
  if (seg.volumeMask) {
    const [ox, oy, oz] = seg.volumeMask.originIjk
    const [dx, dy, dz] = seg.volumeMask.dimensionsXYZ
    if (
      x < ox ||
      x >= ox + dx ||
      y < oy ||
      y >= oy + dy ||
      z < oz ||
      z >= oz + dz
    ) {
      return false
    }
    const idx = x - ox + dx * (y - oy + dy * (z - oz))
    return seg.volumeMask.maskData[idx] > 0
  }
  const axialSlice = seg.axialSliceMasks.get(z)
  if (!axialSlice) return false
  return axialSlice[x + nx * y] > 0
}

function computeChecksumForArray(arr: ArrayLike<number>): number {
  let hash = 2166136261 >>> 0
  const len = arr.length
  const step = Math.max(1, Math.floor(len / 4096))
  for (let i = 0; i < len; i += step) {
    const val = Math.trunc(arr[i]) & 0xffff
    hash ^= val
    hash = Math.imul(hash, 16777619) >>> 0
  }
  if (len > 0) {
    hash ^= Math.trunc(arr[len - 1]) & 0xffff
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash >>> 0
}

function frameQualityLabel(quality: FrameQuality): string {
  switch (quality) {
    case "verified-lossless":
      return "VERIFIED LOSSLESS"
    case "incomplete-frames":
      return "INCOMPLETE FRAMES — QUANTITATIVE DISABLED"
    case "lossy-placeholder":
      return "LOSSY PLACEHOLDER — QUANTITATIVE DISABLED"
    case "stale-mapping":
      return "STALE MAPPING — QUANTITATIVE DISABLED"
  }
}

/**
 * Pure-vanilla, zero-React embeddable medical image viewer controller.
 *
 * MS-17 + MS-18 capabilities:
 *   - Stage 1 (Reliable First Frame) -> Stage 2 (Shared-Volume 3-Plane MPR)
 *   - Strict Study A -> B switching isolation (tagged events, immediate abort, zero cross-study leaks)
 *   - 2D-only geometry detection & explicit frame quality gating (`MISSING_3D_GEOMETRY` / `FRAME_QUALITY_BLOCKED`)
 *   - Explicit CPU/VRAM budget watermark 4-step staged degradation (`ResourceBudgetManager`) with
 *     exact LPS + HU parity in `local-fullres-reslice` fallback mode
 *   - Tab visibility pause, last-view complete cleanup, and WebGL context-loss recovery from pinned revision
 */
export class ViewerController {
  private readonly instanceId: number
  private readonly renderingEngineId: string
  private readonly container: HTMLElement
  private defaultDataSource: ViewerDataSource | null
  private readonly hostSignal?: AbortSignal
  private readonly autoHydrateMpr: boolean
  private readonly defaultVolumeBackingMode: VolumeBackingMode
  private readonly defaultAxialSliceCacheBudgetBytes: number
  private readonly prefetchRadius: number
  private readonly onFirstFrameCb?: (event: FirstFrameEvent) => void
  private readonly onMprReadyCb?: (event: MprReadyEvent) => void
  private readonly onProgressCb?: (event: ViewerProgressEvent) => void
  private readonly onErrorCb?: (error: ViewerErrorEvent) => void
  private readonly onIsolatedLateEventCb?: (event: IsolatedLateEvent) => void

  private readonly lifecycleAbort = new AbortController()
  private readonly scheduler: SliceFetchScheduler<ViewerAxialSliceData>
  private readonly budgetManager: ResourceBudgetManager
  private readonly distanceTool: CornerstoneDistanceToolManager
  private readonly listeners = new Set<(state: ViewerState) => void>()
  private readonly driverLimits: WebGL2DriverLimits
  private readonly rootEl: HTMLDivElement
  private readonly planeBindings = new Map<MprPlane, PlaneBinding>()

  private renderingEngine: RenderingEngine | null = null
  private activeVolumeId: string | null = null
  private activeVolumeImageIds: string[] = []
  private webglContextAbort: AbortController | null = null
  private attachedWebglCanvases: HTMLCanvasElement[] = []
  private pendingContextRestoreAbort: AbortController | null = null
  private pendingContextRestoreCount = 0
  private renderMode: "cornerstone-webgl2" | "canvas2d-fallback" | "empty" =
    "empty"

  private stage: ViewerLifecycleStage = "idle"
  private layout: ViewerLayout
  private interactive = false
  private disposed = false
  private visibilityPaused = false
  private renderDirtyWhileHidden = false
  private contextLost = false
  private contextLossCount = 0
  private contextRecoveryCount = 0
  private documentVisibilityListenerAttached = false
  private hostAbortListenerAttached = false

  private openGeneration = 0
  private activeSession: StudySessionContext | null = null
  private activeOpenAbort: AbortController | null = null
  private sliceJumpSequence = 0
  private isolatedLateEventCount = 0
  private isolatedLateEvents: IsolatedLateEvent[] = []
  private pinnedRecoveryTarget: PinnedRecoverySnapshot | null = null

  private geometryCapability: GeometryCapability | null = null
  private missingGeometryFields: string[] = []
  private frameQuality: FrameQuality = "verified-lossless"
  private frameQualityReason: string | null = null
  private loadedSourceFrameQuality: FrameQuality = "verified-lossless"
  private loadedSourceFrameQualityReason: string | null = null
  private sourceFrameQuality: FrameQuality = "verified-lossless"
  private sourceFrameQualityReason: string | null = null
  private spatialMappingStale = false
  private spatialMappingStaleReason: string | null = null
  private missingSliceIndices = new Set<number>()
  private explicitPreviewMeshBytes: number | null = null

  private volumeRef: ArtifactRef | null = null
  private volumeName: string | null = null
  private volumeModality: string | null = null
  private volumeIntensityUnit: string | null = null
  private readonly hasExplicitInitialWindow: boolean
  private readonly defaultWindowWidth: number
  private readonly defaultWindowLevel: number
  private segmentationRef: ArtifactRef | null = null
  private segmentationApprovedHead: ArtifactRef | null = null
  private segmentationReferenceLabel: string | null = null
  private grid: RegularGrid | null = null
  private dimensionsXYZ: [number, number, number] | null = null
  private volumeDtype: RegularGrid["dtype"] = "int16"
  private sharedVolumeData: TypedVolumeArray | null = null
  private hydratedSlices: Uint8Array | null = null
  private hydratedSliceCount = 0
  private reusedSliceCount = 0
  private activeVolumeBackingMode: VolumeBackingMode
  private activeAxialSliceCacheBudgetBytes: number
  private volumeBackingStage: VolumeBackingStage = "unloaded"
  private promotedFromBoundedCount = 0
  private reusedCachedSlicesOnPromotion = 0
  private sliceRescale: SliceRescaleEntry[] = []

  private segments: InternalSegment[] = []
  private selectedSegmentId: string | null = null
  private pendingRecoverySegmentOverrides: {
    readonly openGeneration: number
    readonly overrides: PinnedRecoverySnapshot["segmentOverrides"]
    readonly selectedSegmentId: string | null
  } | null = null
  private overlayRevision = 0
  private orientationLabelsSyncedForVolume = false

  private crosshairVoxel: [number, number, number] | null = null
  private windowPresetId = "soft-tissue"
  private windowWidth: number
  private windowLevel: number

  private firstFrameEmittedForOpen = false
  private firstFrameCount = 0
  private firstFrameMs: number | null = null
  private mprReadyMs: number | null = null
  private lastError: ViewerErrorEvent | null = null

  private mprReadyPromise: Promise<MprReadyEvent> | null = null
  private resolveMprReady: ((event: MprReadyEvent) => void) | null = null
  private rejectMprReady: ((reason?: unknown) => void) | null = null
  private openStartTimestamp = 0

  private orientationLabels: Record<MprPlane, PlaneOrientationLabels> = {
    axial: { ...DEFAULT_ORIENTATION_LABELS.axial },
    coronal: { ...DEFAULT_ORIENTATION_LABELS.coronal },
    sagittal: { ...DEFAULT_ORIENTATION_LABELS.sagittal },
  }

  private readonly lastRenderedStageRgba: Record<
    MprPlane,
    { width: number; height: number; rgba: Uint8ClampedArray } | null
  > = {
    axial: null,
    coronal: null,
    sagittal: null,
  }

  private readonly onHostAbort = () => {
    this.hostAbortListenerAttached = false
    this.dispose()
  }

  private readonly onDocumentVisibilityChange = () => {
    if (this.disposed || typeof document === "undefined") return
    this.setDocumentHidden(document.visibilityState === "hidden")
  }

  constructor(options: MountViewerOptions) {
    this.instanceId = nextViewerInstanceId++
    this.renderingEngineId = `ms-viewer-engine-${this.instanceId}`
    this.container = options.container
    this.defaultDataSource = options.dataSource
    this.hostSignal = options.signal
    this.layout = options.layout ?? "mpr-3plane"
    this.autoHydrateMpr = options.autoHydrateMpr ?? true
    this.defaultVolumeBackingMode = options.volumeBackingMode ?? "eager-shared"
    this.defaultAxialSliceCacheBudgetBytes = normalizePositiveBudgetBytes(
      options.axialSliceCacheBudgetBytes,
      DEFAULT_AXIAL_SLICE_CACHE_BUDGET_BYTES,
    )
    this.activeVolumeBackingMode = this.defaultVolumeBackingMode
    this.activeAxialSliceCacheBudgetBytes = this.defaultAxialSliceCacheBudgetBytes
    this.prefetchRadius = Math.max(0, options.prefetchRadius ?? 2)
    this.hasExplicitInitialWindow =
      options.windowWidth !== undefined || options.windowLevel !== undefined
    this.defaultWindowWidth = options.windowWidth ?? 400
    this.defaultWindowLevel = options.windowLevel ?? 40
    this.windowWidth = this.defaultWindowWidth
    this.windowLevel = this.defaultWindowLevel
    this.onFirstFrameCb = options.onFirstFrame
    this.onMprReadyCb = options.onMprReady
    this.onProgressCb = options.onProgress
    this.onErrorCb = options.onError
    this.onIsolatedLateEventCb = options.onIsolatedLateEvent
    if (options.onStateChange) {
      this.listeners.add(options.onStateChange)
    }

    this.budgetManager = new ResourceBudgetManager(options.budgetLimits)
    this.scheduler = new SliceFetchScheduler<ViewerAxialSliceData>({
      maxCacheBytes: this.budgetManager.getLimits().imageCacheBudgetBytes,
    })
    this.driverLimits = probeWebGL2DriverLimits()
    this.distanceTool = new CornerstoneDistanceToolManager({
      ownerId: `viewer-${this.instanceId}`,
      getFrameId: () => this.grid?.spatial.frameId ?? null,
      getVolumeRef: () => (this.volumeRef ? { ...this.volumeRef } : null),
      getViewportElements: () =>
        MPR_PLANES.map((p) => this.planeBindings.get(p)?.csEl).filter(
          (el): el is HTMLDivElement => Boolean(el),
        ),
      getViewportIds: () =>
        MPR_PLANES.map((p) => this.planeBindings.get(p)?.viewportId).filter(
          (id): id is string => Boolean(id),
        ),
      getRenderingEngineId: () => this.renderingEngine?.id ?? null,
      assertCanMeasure3D: () => this.assertQuantitativeActionAllowed("measure-3d"),
      onCommitDistance: options.onCommitDistance,
      onStateChange: () => {
        if (this.disposed) return
        this.renderOverlays()
        this.emit()
      },
    })

    this.rootEl = document.createElement("div")
    this.rootEl.className = "ms-viewer-root"
    this.rootEl.setAttribute("data-testid", "ms-viewer-root")
    this.rootEl.setAttribute("data-layout", this.layout)
    this.rootEl.style.display = "grid"
    this.rootEl.style.gap = "10px"
    this.rootEl.style.width = "100%"

    for (const plane of MPR_PLANES) {
      const planeCell = document.createElement("div")
      planeCell.className = `ms-viewer-plane ms-viewer-plane-${plane}`
      planeCell.setAttribute("data-testid", `ms-viewer-plane-${plane}`)
      planeCell.setAttribute("data-plane", plane)
      planeCell.style.position = "relative"
      planeCell.style.overflow = "hidden"
      planeCell.style.background = "#06090f"
      planeCell.style.minHeight = "260px"
      planeCell.style.aspectRatio = "1 / 1"

      const binding = this.createPlaneBinding(plane, planeCell)
      this.planeBindings.set(plane, binding)
      this.rootEl.append(planeCell)
    }

    this.applyLayoutToDom()

    if (this.hostSignal?.aborted) {
      this.disposed = true
      this.stage = "disposed"
      this.defaultDataSource = null
      this.lifecycleAbort.abort()
      for (const binding of this.planeBindings.values()) {
        binding.listenerAbort.abort()
      }
      this.scheduler.dispose()
      this.budgetManager.resetForRelease()
      this.container.replaceChildren()
      return
    }

    this.container.replaceChildren(this.rootEl)
    if (this.hostSignal) {
      this.hostSignal.addEventListener("abort", this.onHostAbort, { once: true })
      this.hostAbortListenerAttached = true
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener(
        "visibilitychange",
        this.onDocumentVisibilityChange,
        { signal: this.lifecycleAbort.signal },
      )
      this.documentVisibilityListenerAttached = true
      if (document.visibilityState === "hidden") {
        this.visibilityPaused = true
      }
    }
  }

  private getCurrentAttribution(): StudyEventAttribution {
    if (this.activeSession) {
      return {
        studySessionId: this.activeSession.studySessionId,
        openGeneration: this.activeSession.openGeneration,
        volume: { ...this.activeSession.volume },
        volumeRefKey: this.activeSession.volumeRefKey,
        projectId: this.activeSession.projectId,
        workspaceId: this.activeSession.workspaceId,
        permissions: [...this.activeSession.permissions],
      }
    }
    return {
      studySessionId: `study-session-${this.instanceId}-${this.openGeneration}`,
      openGeneration: this.openGeneration,
      volume: this.volumeRef ? { ...this.volumeRef } : null,
      volumeRefKey: formatVolumeRefKey(this.volumeRef),
      projectId: null,
      workspaceId: null,
      permissions: [],
    }
  }

  private attributionForSession(
    session: StudySessionContext,
  ): StudyEventAttribution {
    return {
      studySessionId: session.studySessionId,
      openGeneration: session.openGeneration,
      volume: { ...session.volume },
      volumeRefKey: session.volumeRefKey,
      projectId: session.projectId,
      workspaceId: session.workspaceId,
      permissions: [...session.permissions],
    }
  }

  private recordIsolatedLateEvent(
    kind: IsolatedLateEventKind,
    originSession: StudySessionContext,
    detail: string,
  ): void {
    const event: IsolatedLateEvent = {
      ...this.attributionForSession(originSession),
      kind,
      activeStudySessionId: this.activeSession?.studySessionId ?? null,
      activeOpenGeneration: this.openGeneration,
      detail,
      timestampMs: roundMs(nowMs()),
    }
    this.isolatedLateEventCount += 1
    this.isolatedLateEvents.push(event)
    if (this.isolatedLateEvents.length > MAX_ISOLATED_LATE_EVENT_HISTORY) {
      this.isolatedLateEvents.shift()
    }
    this.onIsolatedLateEventCb?.(event)
    if (!this.disposed) {
      this.emit()
    }
  }

  private trackSessionCall<T>(
    session: StudySessionContext,
    kind: IsolatedLateEventKind,
    detail: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    let promise: Promise<T>
    try {
      promise = fn()
    } catch (err) {
      if (
        !this.disposed &&
        session.openGeneration !== this.openGeneration &&
        !isAbortLikeError(err)
      ) {
        const msg = err instanceof Error ? err.message : String(err)
        this.recordIsolatedLateEvent(
          "error",
          session,
          `${detail} (late error isolated: ${msg})`,
        )
      }
      throw err
    }
    promise.then(
      () => {
        if (!this.disposed && session.openGeneration !== this.openGeneration) {
          this.recordIsolatedLateEvent(
            kind,
            session,
            `${detail} (late resolved after switch to gen=${this.openGeneration})`,
          )
        }
      },
      (err) => {
        if (
          !this.disposed &&
          session.openGeneration !== this.openGeneration &&
          !isAbortLikeError(err)
        ) {
          const msg = err instanceof Error ? err.message : String(err)
          this.recordIsolatedLateEvent(
            "error",
            session,
            `${detail} (late error isolated: ${msg})`,
          )
        }
      },
    )
    return promise
  }

  private emitProgress(
    session: StudySessionContext,
    loadedSlices: number,
    totalSlices: number,
  ): void {
    if (this.disposed) return
    if (session.openGeneration !== this.openGeneration) {
      this.recordIsolatedLateEvent(
        "progress",
        session,
        `late progress ${loadedSlices}/${totalSlices}`,
      )
      return
    }
    const percent =
      totalSlices > 0
        ? Math.min(100, Math.round((loadedSlices / totalSlices) * 1000) / 10)
        : 0
    const ev: ViewerProgressEvent = {
      ...this.attributionForSession(session),
      stage: this.stage,
      loadedSlices,
      totalSlices,
      percent,
    }
    this.onProgressCb?.(ev)
  }

  private createPlaneBinding(
    plane: MprPlane,
    hostEl: HTMLElement,
  ): PlaneBinding {
    hostEl.style.position = "relative"
    hostEl.style.overflow = "hidden"

    const csEl = document.createElement("div")
    csEl.className = `ms-cs-viewport ms-cs-viewport-${plane}`
    csEl.setAttribute("data-testid", `ms-viewer-cs-${plane}`)
    csEl.style.position = "absolute"
    csEl.style.inset = "0"
    csEl.style.width = "100%"
    csEl.style.height = "100%"

    const stageCanvas = document.createElement("canvas")
    stageCanvas.className = `ms-viewer-stage-canvas ms-viewer-stage-${plane}`
    stageCanvas.setAttribute("data-testid", `ms-viewer-stage-${plane}`)
    stageCanvas.style.position = "absolute"
    stageCanvas.style.inset = "0"
    stageCanvas.style.width = "100%"
    stageCanvas.style.height = "100%"
    stageCanvas.style.display = "block"
    stageCanvas.style.pointerEvents = "none"

    const overlayCanvas = document.createElement("canvas")
    overlayCanvas.className = `ms-viewer-overlay ms-viewer-overlay-${plane}`
    overlayCanvas.setAttribute("data-testid", `ms-viewer-overlay-${plane}`)
    overlayCanvas.style.position = "absolute"
    overlayCanvas.style.inset = "0"
    overlayCanvas.style.width = "100%"
    overlayCanvas.style.height = "100%"
    overlayCanvas.style.pointerEvents = "none"

    hostEl.replaceChildren(csEl, stageCanvas, overlayCanvas)

    const binding: PlaneBinding = {
      plane,
      viewportId: `ms-viewer-${this.instanceId}-${plane}`,
      hostEl,
      csEl,
      stageCanvas,
      overlayCanvas,
      zoom: 1,
      pan: [0, 0],
      baseParallelScale: null,
      listenerAbort: new AbortController(),
      maskCanvas: null,
      maskCtx: null,
      maskImgData: null,
      maskRgba32: null,
      maskCacheKey: null,
      stageOffCanvas: null,
      stageOffCtx: null,
      stageImgData: null,
      stageScratchRgba: null,
    }
    this.bindPlanePointerEvents(binding)
    stageCanvas.addEventListener(
      "webglcontextlost",
      (ev) => {
        if (typeof ev.preventDefault === "function") {
          ev.preventDefault()
        }
        this.handleWebGLContextLost(stageCanvas)
      },
      { signal: binding.listenerAbort.signal },
    )
    return binding
  }

  private bindPlanePointerEvents(binding: PlaneBinding): void {
    const opts = { signal: binding.listenerAbort.signal }

    let dragMode: "none" | "pan" | "wl" = "none"
    let dragStartX = 0
    let dragStartY = 0
    let startPan: [number, number] = [0, 0]
    let startWidth = this.windowWidth
    let startLevel = this.windowLevel

    binding.hostEl.addEventListener(
      "contextmenu",
      (ev) => {
        ev.preventDefault()
      },
      opts,
    )

    binding.hostEl.addEventListener(
      "pointerdown",
      (ev) => {
        if (this.disposed || !this.dimensionsXYZ || !this.interactive || this.contextLost) {
          return
        }
        if (!this.isPlaneActive(binding.plane)) return

        if (ev.button === 1 || (ev.button === 0 && ev.shiftKey)) {
          dragMode = "pan"
          dragStartX = ev.clientX
          dragStartY = ev.clientY
          startPan = [...binding.pan]
          return
        }
        if (ev.button === 2) {
          dragMode = "wl"
          dragStartX = ev.clientX
          dragStartY = ev.clientY
          startWidth = this.windowWidth
          startLevel = this.windowLevel
          return
        }

        // In "length" interaction mode, suppress hostEl left-click crosshair jump so it
        // NEVER conflicts with @cornerstonejs/tools LengthTool mousedown + 400ms double-click tolerance.
        if (this.distanceTool.getInteractionMode() === "length") {
          if (this.renderMode !== "cornerstone-webgl2" && this.grid) {
            const rect = binding.hostEl.getBoundingClientRect()
            const cx = ev.clientX - rect.left
            const cy = ev.clientY - rect.top
            const world = this.canvasPointToWorldLPS(binding, cx, cy)
            if (world) {
              this.distanceTool.handleFallbackPointPick(world)
            }
          }
          return
        }

        const rect = binding.hostEl.getBoundingClientRect()
        const cx = ev.clientX - rect.left
        const cy = ev.clientY - rect.top
        if (this.grid) {
          const world = this.canvasPointToWorldLPS(binding, cx, cy)
          if (world) {
            this.setCrosshair(world)
          }
        } else {
          const voxel = this.canvasPointTo2DVoxel(binding, cx, cy)
          if (voxel) {
            this.setCrosshairVoxel(voxel)
          }
        }
      },
      opts,
    )

    binding.hostEl.addEventListener(
      "pointermove",
      (ev) => {
        if (this.disposed || dragMode === "none") return
        const dx = ev.clientX - dragStartX
        const dy = ev.clientY - dragStartY
        if (dragMode === "pan") {
          this.setPan(startPan[0] + dx, startPan[1] + dy, binding.plane)
        } else if (dragMode === "wl") {
          const scale = startWidth < 10 ? Math.max(1e-4, startWidth / 200) : 1
          const nextWidth =
            scale === 1
              ? Math.max(1, Math.round(startWidth + dx * 2))
              : Math.max(1e-6, startWidth + dx * 2 * scale)
          const nextLevel =
            scale === 1 ? Math.round(startLevel + dy) : startLevel + dy * scale
          this.setWindowLevel(nextWidth, nextLevel)
        }
      },
      opts,
    )

    const endDrag = () => {
      dragMode = "none"
    }
    binding.hostEl.addEventListener("pointerup", endDrag, opts)
    binding.hostEl.addEventListener("pointercancel", endDrag, opts)
    binding.hostEl.addEventListener("pointerleave", endDrag, opts)

    binding.hostEl.addEventListener(
      "wheel",
      (ev) => {
        if (this.disposed || !this.dimensionsXYZ || !this.interactive || this.contextLost) {
          return
        }
        if (!this.isPlaneActive(binding.plane)) return
        ev.preventDefault()
        if (ev.ctrlKey) {
          const factor = ev.deltaY < 0 ? 1.15 : 1 / 1.15
          this.setZoom(binding.zoom * factor, binding.plane)
          return
        }
        const delta = ev.deltaY > 0 ? 1 : -1
        void this.stepSlice(binding.plane, delta).catch((err) => {
          this.handleBackgroundSliceError(err)
        })
      },
      { ...opts, passive: false },
    )
  }

  private getCanvasLogicalSize(binding: PlaneBinding): readonly [number, number] {
    const rect = binding.hostEl.getBoundingClientRect()
    const w = rect.width || binding.stageCanvas.width || 256
    const h = rect.height || binding.stageCanvas.height || 256
    return [w, h]
  }

  private canvasPointTo2DVoxel(
    binding: PlaneBinding,
    cx: number,
    cy: number,
  ): [number, number, number] | null {
    if (!this.dimensionsXYZ || !this.crosshairVoxel) return null
    const [w, h] = this.getCanvasLogicalSize(binding)
    const [nx, ny] = this.dimensionsXYZ
    const [, , vz] = this.crosshairVoxel
    const normX = ((cx - w / 2 - binding.pan[0]) / binding.zoom + w / 2) / w
    const normY = ((cy - h / 2 - binding.pan[1]) / binding.zoom + h / 2) / h
    const u = clampInt(normX * nx - 0.5, 0, nx - 1)
    const v = clampInt(normY * ny - 0.5, 0, ny - 1)
    return [u, v, vz]
  }

  private canvasPointToWorldLPS(
    binding: PlaneBinding,
    cx: number,
    cy: number,
  ): Vec3 | null {
    if (!this.grid || !this.crosshairVoxel) return null
    if (this.renderingEngine && this.renderMode === "cornerstone-webgl2") {
      const vp = this.renderingEngine.getViewport(
        binding.viewportId,
      ) as Types.IVolumeViewport | undefined
      if (vp) {
        const w = vp.canvasToWorld([cx, cy])
        return [w[0], w[1], w[2]]
      }
    }

    const [w, h] = this.getCanvasLogicalSize(binding)
    const [nx, ny, nz] = this.grid.dimensionsXYZ
    const [vx, vy, vz] = this.crosshairVoxel
    const sliceW = binding.plane === "sagittal" ? ny : nx
    const sliceH = binding.plane === "axial" ? ny : nz

    const normX = ((cx - w / 2 - binding.pan[0]) / binding.zoom + w / 2) / w
    const normY = ((cy - h / 2 - binding.pan[1]) / binding.zoom + h / 2) / h
    const u = clampInt(normX * sliceW - 0.5, 0, sliceW - 1)
    const v = clampInt(normY * sliceH - 0.5, 0, sliceH - 1)

    if (binding.plane === "axial") {
      return voxelToWorldLPS(this.grid, [u, v, vz])
    }
    if (binding.plane === "coronal") {
      const z = nz - 1 - v
      return voxelToWorldLPS(this.grid, [u, vy, z])
    }
    const z = nz - 1 - v
    return voxelToWorldLPS(this.grid, [vx, u, z])
  }

  private isPlaneActive(plane: MprPlane): boolean {
    if (this.disposed || this.contextLost || !this.dimensionsXYZ || !this.crosshairVoxel) {
      return false
    }
    if (plane === "axial") return this.interactive
    if (this.geometryCapability === "2d-only") return false
    return this.stage === "mpr-ready"
  }

  private applyLayoutToDom(): void {
    this.rootEl.setAttribute("data-layout", this.layout)
    this.rootEl.style.gridTemplateColumns =
      this.layout === "axial" ? "1fr" : "repeat(3, minmax(220px, 1fr))"
    for (const plane of MPR_PLANES) {
      const binding = this.planeBindings.get(plane)
      if (!binding) continue
      const hidden = this.layout === "axial" && plane !== "axial"
      binding.hostEl.style.display = hidden ? "none" : "block"
    }
  }

  async attachViewport(config: ViewerViewportAttachConfig): Promise<void> {
    if (this.disposed) return
    const existing = this.planeBindings.get(config.plane)
    if (existing) {
      existing.listenerAbort.abort()
      existing.stageCanvas.width = 0
      existing.stageCanvas.height = 0
      existing.overlayCanvas.width = 0
      existing.overlayCanvas.height = 0
      this.releasePlanePool(existing)
      this.lastRenderedStageRgba[config.plane] = null
    }
    const nextBinding = this.createPlaneBinding(config.plane, config.element)
    if (existing) {
      nextBinding.zoom = existing.zoom
      nextBinding.pan = [...existing.pan]
    }
    this.planeBindings.set(config.plane, nextBinding)

    if (
      this.stage === "mpr-ready" &&
      !this.contextLost &&
      this.grid &&
      this.sharedVolumeData &&
      this.driverLimits.webgl2Available &&
      this.budgetManager.getRenderStrategy() === "shared-volume-mpr"
    ) {
      await this.setupCornerstoneSharedVolume(
        this.grid,
        this.sharedVolumeData,
        this.openGeneration,
        this.activeOpenAbort?.signal,
      )
    }
    this.renderAllPlanes()
  }

  setLayout(layout: ViewerLayout): void {
    if (this.disposed) return
    if (this.layout === layout) return
    this.layout = layout
    this.applyLayoutToDom()
    this.resize()
    this.capturePinnedRecoverySnapshot()
    this.emit()

    if (
      layout === "mpr-3plane" &&
      this.volumeBackingStage === "axial-bounded" &&
      this.geometryCapability === "3d-regular-grid" &&
      this.stage === "first-frame-ready" &&
      this.activeSession &&
      this.activeOpenAbort
    ) {
      void this.hydrateMpr().catch(() => {
        // Hydration errors are routed through emitError / onErrorCb
      })
    }
  }

  subscribe(listener: (state: ViewerState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    const snap = this.snapshot()
    for (const listener of this.listeners) {
      listener(snap)
    }
  }

  private emitError(
    code: string,
    message: string,
    session?: StudySessionContext,
  ): void {
    const attr = session
      ? this.attributionForSession(session)
      : this.getCurrentAttribution()
    const errEvent: ViewerErrorEvent = {
      ...attr,
      code,
      message,
      stage: this.stage,
    }
    this.lastError = errEvent
    this.stage = "error"
    this.onErrorCb?.(errEvent)
    this.emit()
  }

  // --- Frame Quality & Quantitative Capability Gating ---

  computeCapabilities(): ViewerCapabilities {
    if (this.disposed) {
      return {
        canView2D: false,
        canViewMpr3D: false,
        canEdit: false,
        canMeasure3D: false,
        canObserveQuantitative: false,
        blockReasonCode: "VIEWER_NOT_READY",
        blockReasonMessage: "Viewer has been disposed.",
        reasons: ["VIEWER_NOT_READY"],
      }
    }

    if (this.contextLost) {
      return {
        canView2D: false,
        canViewMpr3D: false,
        canEdit: false,
        canMeasure3D: false,
        canObserveQuantitative: false,
        blockReasonCode: "CONTEXT_LOST",
        blockReasonMessage:
          "WebGL GPU context lost — waiting to recover from pinned revision.",
        reasons: ["CONTEXT_LOST"],
      }
    }

    if (!this.interactive) {
      return {
        canView2D: false,
        canViewMpr3D: false,
        canEdit: false,
        canMeasure3D: false,
        canObserveQuantitative: false,
        blockReasonCode: "VIEWER_NOT_READY",
        blockReasonMessage: "Viewer is not interactive yet.",
        reasons: ["VIEWER_NOT_READY"],
      }
    }

    const reasons: string[] = []
    if (this.geometryCapability === "2d-only") {
      reasons.push("MISSING_3D_GEOMETRY")
    }
    if (this.frameQuality !== "verified-lossless") {
      reasons.push("FRAME_QUALITY_BLOCKED", `FRAME_QUALITY:${this.frameQuality}`)
    }

    if (this.geometryCapability === "2d-only") {
      return {
        canView2D: true,
        canViewMpr3D: false,
        canEdit: false,
        canMeasure3D: false,
        canObserveQuantitative: false,
        blockReasonCode: "MISSING_3D_GEOMETRY",
        blockReasonMessage:
          "2D Only — 3D Quantitative Disabled (missing 3D patient affine/spacing/FrameOfReferenceUID).",
        reasons,
      }
    }

    if (this.frameQuality !== "verified-lossless") {
      return {
        canView2D: true,
        canViewMpr3D: this.stage === "mpr-ready",
        canEdit: false,
        canMeasure3D: false,
        canObserveQuantitative: false,
        blockReasonCode: "FRAME_QUALITY_BLOCKED",
        blockReasonMessage:
          this.frameQualityReason ??
          `Quantitative edit, observation, and 3D measurement disabled due to frame quality "${this.frameQuality}".`,
        reasons,
      }
    }

    const activePerms = this.activeSession?.permissions ?? []
    const canEditByPerm = hasEditPermission(activePerms)
    if (!canEditByPerm) {
      reasons.push("PERMISSION_DENIED:edit")
    }

    return {
      canView2D: true,
      canViewMpr3D: true,
      canEdit: canEditByPerm,
      canMeasure3D: true,
      canObserveQuantitative: true,
      blockReasonCode: null,
      blockReasonMessage: null,
      reasons,
    }
  }

  assertQuantitativeActionAllowed(action: QuantitativeActionKind): void {
    const caps = this.computeCapabilities()
    if (action === "edit" && caps.canEdit) return
    if (action === "measure-3d" && caps.canMeasure3D) return
    if (action === "observe-quantitative" && caps.canObserveQuantitative) return

    if (action === "edit" && caps.blockReasonCode === null && !caps.canEdit) {
      throw new ViewerCapabilityError(
        "PERMISSION_DENIED",
        action,
        "Active study permissions are read-only; edit operation denied.",
      )
    }
    const code: CapabilityBlockReasonCode =
      caps.blockReasonCode ?? "VIEWER_NOT_READY"
    const message =
      caps.blockReasonMessage ??
      `Quantitative action "${action}" blocked (${code}).`
    throw new ViewerCapabilityError(code, action, message)
  }

  tryQuantitativeAction<T>(
    action: QuantitativeActionKind,
    fn: () => T,
  ): QuantitativeActionResult<T> {
    try {
      this.assertQuantitativeActionAllowed(action)
      return { ok: true, value: fn() }
    } catch (err) {
      if (err instanceof ViewerCapabilityError) {
        return {
          ok: false,
          code: err.code,
          message: err.message,
        }
      }
      throw err
    }
  }

  private syncEffectiveFrameQuality(): void {
    if (this.spatialMappingStale) {
      this.frameQuality = "stale-mapping"
      this.frameQualityReason =
        this.spatialMappingStaleReason ??
        "Viewport spatial mapping invalidated — re-validation required before quantitative operations."
      return
    }
    if (this.missingSliceIndices.size > 0) {
      this.frameQuality = "incomplete-frames"
      this.frameQualityReason =
        this.sourceFrameQuality === "incomplete-frames" &&
        this.sourceFrameQualityReason
          ? this.sourceFrameQualityReason
          : `Incomplete series (${this.missingSliceIndices.size} missing slice(s)).`
      return
    }
    this.frameQuality = this.sourceFrameQuality
    this.frameQualityReason =
      this.sourceFrameQuality === "verified-lossless"
        ? null
        : (this.sourceFrameQualityReason ??
          `Frame quality degraded to "${this.sourceFrameQuality}" — quantitative edit, observation, and 3D measurement disabled.`)
  }

  setFrameQuality(quality: FrameQuality, reason?: string | null): void {
    if (this.disposed) return
    if (quality === "stale-mapping") {
      this.spatialMappingStale = true
      this.spatialMappingStaleReason =
        reason ??
        "Viewport spatial mapping invalidated — re-validation required before quantitative operations."
    } else if (quality === "verified-lossless") {
      // Clear only spatial staleness & manual demo overrides; never promote a genuinely
      // non-lossless or incomplete loaded source to "verified-lossless".
      this.spatialMappingStale = false
      this.spatialMappingStaleReason = null
      this.sourceFrameQuality = this.loadedSourceFrameQuality
      this.sourceFrameQualityReason = this.loadedSourceFrameQualityReason
    } else {
      this.spatialMappingStale = false
      this.spatialMappingStaleReason = null
      this.sourceFrameQuality = quality
      this.sourceFrameQualityReason =
        reason ??
        `Frame quality degraded to "${quality}" — quantitative edit, observation, and 3D measurement disabled.`
    }
    this.syncEffectiveFrameQuality()
    this.renderOverlays()
    this.emit()
  }

  invalidateSpatialMapping(
    reason = "Viewport spatial mapping invalidated — re-validation required before quantitative operations.",
  ): void {
    if (this.disposed) return
    this.spatialMappingStale = true
    this.spatialMappingStaleReason = reason
    this.syncEffectiveFrameQuality()
    this.renderOverlays()
    this.emit()
  }

  revalidateSpatialMapping(): void {
    if (this.disposed) return
    // Clears ONLY spatial-mapping staleness; preserves underlying sourceFrameQuality
    // (such as "lossy-placeholder" or "incomplete-frames") so non-lossless sources stay blocked.
    this.spatialMappingStale = false
    this.spatialMappingStaleReason = null
    this.syncEffectiveFrameQuality()
    this.renderOverlays()
    this.emit()
  }

  // --- Resource Budget Watermarks & 4-Step Staged Degradation ---

  setPreviewMeshBytes(bytes: number | null): void {
    if (this.disposed) return
    this.explicitPreviewMeshBytes =
      bytes !== null && Number.isFinite(bytes) && bytes >= 0
        ? Math.floor(bytes)
        : null
    this.evaluateResourceBudget()
    this.emit()
  }

  private estimatePreviewMeshBaseBytes(): number {
    if (this.disposed) return 0
    if (this.explicitPreviewMeshBytes !== null) {
      return this.explicitPreviewMeshBytes
    }
    let total = 0
    for (const seg of this.segments) {
      total += estimateSegmentPreviewMeshBytes(seg)
    }
    return total
  }

  private computeMaskBufferBytes(): number {
    if (this.disposed) return 0
    let maskBufferBytes = 0
    for (const seg of this.segments) {
      if (seg.volumeMask) {
        maskBufferBytes += seg.volumeMask.maskData.byteLength
      }
      for (const sl of seg.axialSliceMasks.values()) {
        maskBufferBytes += sl.byteLength
      }
    }
    return maskBufferBytes
  }

  private computeStagingArrayBytes(): number {
    if (this.disposed) return 0
    let bytes = 0
    for (const plane of MPR_PLANES) {
      const rendered = this.lastRenderedStageRgba[plane]
      if (rendered) bytes += rendered.rgba.byteLength
    }
    return bytes
  }

  private measureResourceUsage(): ResourceUsageInput {
    if (this.disposed) {
      return {
        imageCacheBytes: 0,
        extraArrayBytes: 0,
        gpu3DVolumeTextureBytes: 0,
        gpu2DSliceTextureBytes: 0,
        previewMeshBaseBytes: 0,
        pinnedResourceCount: 0,
        unpinnedResourceCount: 0,
        webgl2Available: false,
        exceedsMax3DTextureDim: false,
        visibilityPaused: false,
        forceLocalReslice: false,
      }
    }

    const imageCacheBytes = this.scheduler.getCachedBytes()
    const sharedVolumeBytes = this.sharedVolumeData?.byteLength ?? 0
    const maskBufferBytes = this.computeMaskBufferBytes()
    const stagingArrayBytes = this.computeStagingArrayBytes()
    const extraArrayBytes = sharedVolumeBytes + maskBufferBytes + stagingArrayBytes

    const dims = this.dimensionsXYZ
    const nx = dims?.[0] ?? 0
    const ny = dims?.[1] ?? 0
    const nz = dims?.[2] ?? 0
    const bpv = bytesPerVoxelForDtype(this.volumeDtype)
    const texBpv = this.driverLimits.bytesPerVoxelEstimate

    const overlay2DBytes =
      dims && this.interactive
        ? MPR_PLANES.reduce((acc, p) => {
            const b = this.planeBindings.get(p)
            if (!b || !this.isPlaneActive(p)) return acc
            return acc + b.overlayCanvas.width * b.overlayCanvas.height * 4
          }, 0)
        : 0

    const gpu3DVolumeTextureBytes =
      this.grid && this.sharedVolumeData && this.geometryCapability === "3d-regular-grid"
        ? nx * ny * nz * texBpv + overlay2DBytes
        : 0

    const gpu2DSliceTextureBytes =
      this.volumeBackingStage === "axial-bounded"
        ? 0
        : dims && this.interactive
          ? nx * ny * bpv + overlay2DBytes
          : 0

    const exceedsMax3DTextureDim =
      Boolean(this.grid) &&
      this.driverLimits.webgl2Available &&
      this.driverLimits.max3DTextureSize > 0 &&
      (nx > this.driverLimits.max3DTextureSize ||
        ny > this.driverLimits.max3DTextureSize ||
        nz > this.driverLimits.max3DTextureSize)

    const visibleSegWithMask = this.segments.filter(
      (s) => s.visible && (s.volumeMask !== null || s.axialSliceMasks.size > 0),
    ).length
    const hiddenSegWithUnpinnedMasks = this.segments.reduce((acc, s) => {
      if (s.visible) return acc
      return acc + s.axialSliceMasks.size
    }, 0)

    const pinnedResourceCount =
      (this.sharedVolumeData ? 1 : 0) +
      this.scheduler.getPinnedCount() +
      visibleSegWithMask
    const unpinnedResourceCount =
      this.scheduler.getUnpinnedCount() + hiddenSegWithUnpinnedMasks

    return {
      imageCacheBytes,
      extraArrayBytes,
      gpu3DVolumeTextureBytes,
      gpu2DSliceTextureBytes,
      previewMeshBaseBytes: this.estimatePreviewMeshBaseBytes(),
      pinnedResourceCount,
      unpinnedResourceCount,
      webgl2Available: this.driverLimits.webgl2Available && !this.contextLost,
      exceedsMax3DTextureDim,
      visibilityPaused: this.visibilityPaused,
      forceLocalReslice: this.geometryCapability === "2d-only",
    }
  }

  private evictUnpinnedResources(targetImageCacheBytes: number): {
    readonly evictedCount: number
    readonly freedBytes: number
  } {
    const sliceRes = this.scheduler.evictUnpinned(targetImageCacheBytes)
    let evictedCount = sliceRes.evictedCount
    let freedBytes = sliceRes.freedBytes

    const activeZ = this.crosshairVoxel?.[2] ?? -1
    for (const seg of this.segments) {
      if (seg.visible) continue
      for (const [z, mask] of [...seg.axialSliceMasks.entries()]) {
        if (z === activeZ) continue
        seg.axialSliceMasks.delete(z)
        evictedCount += 1
        freedBytes += mask.byteLength
      }
    }
    return { evictedCount, freedBytes }
  }

  evaluateResourceBudget(): ResourceBudgetSnapshot {
    const prevStrategy = this.budgetManager.getRenderStrategy()
    const snap = this.budgetManager.evaluate({
      evictUnpinned: (targetCacheBytes) =>
        this.evictUnpinnedResources(targetCacheBytes),
      cancelPrefetch: () => this.scheduler.cancelBackgroundRequests(),
      onFallbackLocalReslice: () => {
        if (this.renderMode === "cornerstone-webgl2" || this.renderingEngine) {
          // Same-volume Low-VRAM Step 4 fallback: destroy old WebGL2 engine while
          // preserving committed Core distance measurements on the Canvas2D overlay.
          this.releaseCornerstoneResources({
            preserveMeasurements: true,
            keepFallbackAnnotations: true,
          })
        }
        if (this.interactive && !this.contextLost) {
          this.renderMode = "canvas2d-fallback"
          for (const binding of this.planeBindings.values()) {
            binding.stageCanvas.style.display = "block"
          }
        }
      },
      measureUsage: () => this.measureResourceUsage(),
    })

    if (
      snap.renderStrategy === "local-fullres-reslice" &&
      prevStrategy !== "local-fullres-reslice" &&
      this.interactive &&
      !this.contextLost
    ) {
      this.renderAllPlanes()
    }
    return snap
  }

  async setBudgetLimits(
    overrides: Partial<ResourceBudgetLimits>,
  ): Promise<ResourceBudgetSnapshot> {
    if (this.disposed) return this.budgetManager.snapshot()
    const prevStrategy = this.budgetManager.getRenderStrategy()
    this.budgetManager.setLimits(overrides)
    const snap = this.evaluateResourceBudget()
    this.scheduler.setByteBudget(this.getEffectiveSchedulerByteBudget())

    // If budget was relaxed back to shared-volume-mpr while MPR is ready and WebGL2 is available,
    // restore the Cornerstone3D shared volume cleanly.
    if (
      prevStrategy === "local-fullres-reslice" &&
      snap.renderStrategy === "shared-volume-mpr" &&
      this.stage === "mpr-ready" &&
      !this.contextLost &&
      this.grid &&
      this.sharedVolumeData &&
      this.driverLimits.webgl2Available &&
      this.renderMode !== "cornerstone-webgl2"
    ) {
      await this.setupCornerstoneSharedVolume(
        this.grid,
        this.sharedVolumeData,
        this.openGeneration,
        this.activeOpenAbort?.signal,
      )
      this.applyWindowLevelToViewports()
      this.syncCrosshairToViewports()
      this.budgetManager.syncPassiveUsage(this.measureResourceUsage())
    } else if (this.interactive && !this.contextLost) {
      this.renderAllPlanes()
    }

    this.emit()
    return this.budgetManager.snapshot()
  }

  async recoverFromDegradation(): Promise<ResourceBudgetSnapshot> {
    if (this.disposed) return this.budgetManager.snapshot()
    this.budgetManager.resetLimits()
    const limits = this.budgetManager.getLimits()
    return this.setBudgetLimits(limits)
  }

  // --- Tab Visibility Pause & WebGL Context-Loss Recovery ---

  setDocumentHidden(hidden: boolean): void {
    if (this.disposed) return
    if (this.visibilityPaused === hidden) return
    this.visibilityPaused = hidden
    if (hidden) {
      this.scheduler.cancelBackgroundRequests()
      this.evaluateResourceBudget()
      this.emit()
      return
    }
    this.evaluateResourceBudget()
    if (this.renderDirtyWhileHidden && !this.contextLost) {
      this.renderDirtyWhileHidden = false
      this.syncCrosshairToViewports()
    }
    this.emit()
  }

  private capturePinnedRecoverySnapshot(): void {
    if (!this.activeSession || !this.geometryCapability) return
    this.pinnedRecoveryTarget = {
      session: this.activeSession,
      segmentationRef: this.segmentationRef ? { ...this.segmentationRef } : null,
      crosshairVoxel: this.crosshairVoxel ? [...this.crosshairVoxel] : null,
      windowWidth: this.windowWidth,
      windowLevel: this.windowLevel,
      windowPresetId: this.windowPresetId,
      layout: this.layout,
      geometryCapability: this.geometryCapability,
      wasMprReady: this.stage === "mpr-ready",
      volumeBackingMode: this.activeVolumeBackingMode,
      axialSliceCacheBudgetBytes: this.activeAxialSliceCacheBudgetBytes,
      segmentOverrides: this.segments.map((s) => ({
        segmentId: s.segmentId,
        visible: s.visible,
        opacity: s.opacity,
        colorRgb: [...s.colorRgb] as [number, number, number],
      })),
      selectedSegmentId: this.selectedSegmentId,
    }
  }

  private attachWebglContextListeners(): void {
    this.detachWebglContextListeners()
    const abort = new AbortController()
    this.webglContextAbort = abort
    const canvases: HTMLCanvasElement[] = []

    for (const binding of this.planeBindings.values()) {
      const found = binding.csEl.querySelectorAll("canvas")
      for (const canvas of found) {
        if (!(canvas instanceof HTMLCanvasElement)) continue
        canvases.push(canvas)
        canvas.addEventListener(
          "webglcontextlost",
          (ev) => {
            if (typeof ev.preventDefault === "function") {
              ev.preventDefault()
            }
            this.handleWebGLContextLost(canvas)
          },
          { signal: abort.signal },
        )
      }
    }
    this.attachedWebglCanvases = canvases
  }

  private detachWebglContextListeners(): void {
    if (this.webglContextAbort) {
      this.webglContextAbort.abort()
      this.webglContextAbort = null
    }
    this.attachedWebglCanvases = []
  }

  private clearPendingContextRestoreListeners(): void {
    if (this.pendingContextRestoreAbort) {
      this.pendingContextRestoreAbort.abort()
      this.pendingContextRestoreAbort = null
    }
    this.pendingContextRestoreCount = 0
  }

  private handleWebGLContextLost(sourceCanvas?: HTMLCanvasElement): void {
    if (this.disposed || this.contextLost) return
    this.capturePinnedRecoverySnapshot()

    const restoreTargets = new Set<HTMLCanvasElement>(this.attachedWebglCanvases)
    if (sourceCanvas) {
      restoreTargets.add(sourceCanvas)
    }

    this.contextLost = true
    this.contextLossCount += 1
    this.interactive = false
    this.stage = "context-lost"
    this.scheduler.cancelBackgroundRequests()
    this.releaseCornerstoneResources()
    this.renderMode = "empty"

    // Preserve dedicated webglcontextrestored listeners across releaseCornerstoneResources()
    // so real DOM `webglcontextrestored` events automatically trigger pinned-revision recovery.
    this.clearPendingContextRestoreListeners()
    if (restoreTargets.size > 0) {
      const restoreAbort = new AbortController()
      this.pendingContextRestoreAbort = restoreAbort
      for (const canvas of restoreTargets) {
        canvas.addEventListener(
          "webglcontextrestored",
          () => {
            void this.restoreContext().catch((err) => {
              if (!isAbortLikeError(err) && !this.disposed) {
                const msg =
                  err instanceof Error
                    ? err.message
                    : "Failed to recover WebGL context."
                this.emitError("WEBGL_CONTEXT_RESTORE_FAILED", msg)
              }
            })
          },
          { signal: restoreAbort.signal, once: true },
        )
      }
      this.pendingContextRestoreCount = restoreTargets.size
    }

    for (const plane of MPR_PLANES) {
      this.renderPlaneOverlay(plane)
    }
    this.budgetManager.syncPassiveUsage(this.measureResourceUsage())
    this.emit()
  }

  /**
   * Deterministic helper for tests and M2 Ship: simulates GPU `webglcontextlost`
   * (dispatching a real cancelable `webglcontextlost` event on an attached WebGL canvas
   * when present, or on the axial stage canvas in Canvas2D/happy-dom environments).
   */
  simulateContextLoss(): void {
    if (this.disposed || this.contextLost) return
    const targetCanvas =
      this.attachedWebglCanvases[0] ??
      this.planeBindings.get("axial")?.stageCanvas
    if (targetCanvas && typeof Event !== "undefined") {
      const ev = new Event("webglcontextlost", { cancelable: true })
      targetCanvas.dispatchEvent(ev)
      if (this.contextLost) return
    }
    this.handleWebGLContextLost(targetCanvas)
  }

  /**
   * Recovers cleanly after WebGL context loss from the exact pinned `volumeRef@revision`
   * and `segmentationRef@revision`, restoring landmark crosshair, W/L, layout, and segments.
   */
  async restoreContext(): Promise<ViewerState> {
    if (this.disposed) {
      throw createAbortError("ViewerController is disposed.")
    }
    if (!this.contextLost) {
      return this.snapshot()
    }

    this.clearPendingContextRestoreListeners()
    const pinned = this.pinnedRecoveryTarget
    this.contextLost = false
    this.contextRecoveryCount += 1

    if (!pinned) {
      this.stage = "idle"
      this.emit()
      return this.snapshot()
    }

    const gen = this.openGeneration
    const signal = this.activeOpenAbort?.signal

    // Fast path: pinned CPU data (shared volume OR intact active slice in axial-bounded mode)
    // is still intact for the exact pinned revision — recover without re-opening or re-fetching.
    const targetZ =
      pinned.crosshairVoxel?.[2] ?? this.crosshairVoxel?.[2] ?? null
    const hasIntactCpuState =
      this.sharedVolumeData !== null ||
      (this.volumeBackingStage === "axial-bounded" &&
        targetZ !== null &&
        this.isAxialSliceAvailable(targetZ))
    const samePinnedVolume =
      this.volumeRef?.id === pinned.session.volume.id &&
      this.volumeRef?.revision === pinned.session.volume.revision &&
      hasIntactCpuState &&
      this.dimensionsXYZ !== null

    if (samePinnedVolume) {
      this.windowWidth = pinned.windowWidth
      this.windowLevel = pinned.windowLevel
      this.windowPresetId = pinned.windowPresetId
      this.layout = pinned.layout
      this.applyLayoutToDom()
      if (pinned.crosshairVoxel) {
        this.crosshairVoxel = [...pinned.crosshairVoxel]
      }
      for (const ov of pinned.segmentOverrides) {
        const seg = this.findSegment(ov.segmentId)
        if (seg) {
          seg.visible = ov.visible
          seg.opacity = ov.opacity
          seg.colorRgb = [...ov.colorRgb]
        }
      }
      this.selectedSegmentId = pinned.selectedSegmentId
      this.overlayRevision += 1

      this.interactive = true
      this.stage = pinned.wasMprReady ? "mpr-ready" : "first-frame-ready"

      const budgetSnap = this.evaluateResourceBudget()
      if (
        pinned.wasMprReady &&
        this.grid &&
        this.sharedVolumeData &&
        this.driverLimits.webgl2Available &&
        budgetSnap.renderStrategy === "shared-volume-mpr"
      ) {
        await this.setupCornerstoneSharedVolume(
          this.grid,
          this.sharedVolumeData,
          gen,
          signal,
        )
        this.applyWindowLevelToViewports()
      } else {
        this.renderMode = "canvas2d-fallback"
        for (const binding of this.planeBindings.values()) {
          binding.stageCanvas.style.display = "block"
        }
      }

      if (!this.disposed && gen === this.openGeneration) {
        this.syncCrosshairToViewports()
        this.budgetManager.syncPassiveUsage(this.measureResourceUsage())
        this.emit()
      }
      return this.snapshot()
    }

    // Full pinned-revision re-hydration fallback if CPU buffers were cleared
    await this.open(pinned.session.volume, {
      dataSource: pinned.session.dataSource,
      studySessionId: pinned.session.studySessionId,
      projectId: pinned.session.projectId,
      workspaceId: pinned.session.workspaceId,
      authSessionId: pinned.session.authSessionId,
      permissions: pinned.session.permissions,
      segmentation: pinned.segmentationRef,
      initialCrosshairVoxel: pinned.crosshairVoxel ?? undefined,
      hydrateMpr: pinned.wasMprReady,
      waitForMpr: pinned.wasMprReady,
      volumeBackingMode: pinned.volumeBackingMode,
      axialSliceCacheBudgetBytes: pinned.axialSliceCacheBudgetBytes,
    })

    if (this.disposed) {
      return this.snapshot()
    }

    this.windowWidth = pinned.windowWidth
    this.windowLevel = pinned.windowLevel
    this.windowPresetId = pinned.windowPresetId
    this.layout = pinned.layout
    this.applyLayoutToDom()
    if (this.segments.length > 0) {
      for (const ov of pinned.segmentOverrides) {
        const seg = this.findSegment(ov.segmentId)
        if (seg) {
          seg.visible = ov.visible
          seg.opacity = ov.opacity
          seg.colorRgb = [...ov.colorRgb]
        }
      }
      this.selectedSegmentId = pinned.selectedSegmentId
      this.overlayRevision += 1
    } else if (
      pinned.segmentationRef &&
      (pinned.segmentOverrides.length > 0 || pinned.selectedSegmentId !== null)
    ) {
      this.pendingRecoverySegmentOverrides = {
        openGeneration: this.openGeneration,
        overrides: pinned.segmentOverrides,
        selectedSegmentId: pinned.selectedSegmentId,
      }
    }
    this.applyWindowLevelToViewports()
    this.syncCrosshairToViewports()
    this.emit()
    return this.snapshot()
  }

  /**
   * Open a pinned volume (and optional pinned segmentation).
   *
   * Resolves as soon as Stage 1 (reliable validated axial first frame) is painted on screen
   * and `onFirstFrame` has fired strictly once, unless `options.waitForMpr === true`.
   * Stage 2 progressively hydrates the single shared volume and activates coronal & sagittal
   * when 3D geometry is verified.
   */
  async open(
    volume: ArtifactRef,
    options: OpenVolumeOptions = {},
  ): Promise<ViewerState> {
    if (this.disposed || this.hostSignal?.aborted) {
      throw createAbortError("ViewerController is disposed or aborted.")
    }
    if (options.signal?.aborted) {
      throw createAbortError("open() aborted before start.")
    }

    const dataSource = options.dataSource ?? this.defaultDataSource
    if (!dataSource) {
      throw new Error("No ViewerDataSource available.")
    }

    const gen = ++this.openGeneration
    this.clearPendingContextRestoreListeners()
    this.cancelInFlightOpen()
    this.releaseActiveVolumeResources()

    const session: StudySessionContext = {
      studySessionId:
        options.studySessionId ?? `study-session-${this.instanceId}-${gen}`,
      openGeneration: gen,
      volume: { id: volume.id, revision: volume.revision },
      volumeRefKey: `${volume.id}@${volume.revision}`,
      projectId: options.projectId ?? dataSource.projectId ?? null,
      workspaceId: options.workspaceId ?? dataSource.workspaceId ?? null,
      authSessionId: options.authSessionId ?? dataSource.authSessionId ?? null,
      permissions: [...(options.permissions ?? dataSource.permissions ?? [])],
      dataSource,
    }
    this.activeSession = session

    const openAbort = new AbortController()
    this.activeOpenAbort = openAbort

    const onCallerAbort = () => openAbort.abort()
    const onLifecycleAbort = () => openAbort.abort()
    options.signal?.addEventListener("abort", onCallerAbort, { once: true })
    this.lifecycleAbort.signal.addEventListener("abort", onLifecycleAbort, {
      once: true,
    })

    const cleanupSignals = () => {
      options.signal?.removeEventListener("abort", onCallerAbort)
      this.lifecycleAbort.signal.removeEventListener("abort", onLifecycleAbort)
    }

    this.openStartTimestamp = nowMs()
    this.stage = "loading-first-frame"
    this.interactive = false
    this.contextLost = false
    this.volumeRef = { id: volume.id, revision: volume.revision }
    this.volumeName = null
    this.volumeModality = null
    this.volumeIntensityUnit = null
    this.segmentationRef = options.segmentation
      ? { id: options.segmentation.id, revision: options.segmentation.revision }
      : null
    this.segmentationApprovedHead = null
    this.segmentationReferenceLabel = null
    this.geometryCapability = null
    this.missingGeometryFields = []
    this.frameQuality = "verified-lossless"
    this.frameQualityReason = null
    this.loadedSourceFrameQuality = "verified-lossless"
    this.loadedSourceFrameQualityReason = null
    this.sourceFrameQuality = "verified-lossless"
    this.sourceFrameQualityReason = null
    this.spatialMappingStale = false
    this.spatialMappingStaleReason = null
    this.missingSliceIndices.clear()
    this.firstFrameEmittedForOpen = false
    this.firstFrameCount = 0
    this.firstFrameMs = null
    this.mprReadyMs = null
    this.lastError = null
    const backingMode: VolumeBackingMode =
      options.volumeBackingMode ?? this.defaultVolumeBackingMode
    const axialBudgetBytes = normalizePositiveBudgetBytes(
      options.axialSliceCacheBudgetBytes,
      this.defaultAxialSliceCacheBudgetBytes,
    )
    this.activeVolumeBackingMode = backingMode
    this.activeAxialSliceCacheBudgetBytes = axialBudgetBytes
    this.volumeBackingStage = "unloaded"
    this.reusedCachedSlicesOnPromotion = 0
    this.hydratedSliceCount = 0
    this.reusedSliceCount = 0
    this.scheduler.reset({ clearCache: true })
    this.scheduler.setCacheEnabled(true)
    this.scheduler.setByteBudget(
      this.budgetManager.getLimits().imageCacheBudgetBytes,
    )
    this.budgetManager.resetForRelease()
    this.distanceTool.resetInteractionModeToCrosshair()
    this.resetMprReadyPromise()

    for (const binding of this.planeBindings.values()) {
      binding.zoom = 1
      binding.pan = [0, 0]
      binding.baseParallelScale = null
      binding.stageCanvas.style.display = "block"
    }

    this.emit()

    try {
      // Stage 1a: Fetch & validate volume metadata and geometry capability
      const volDesc = await this.trackSessionCall(
        session,
        "metadata",
        `getVolumeMetadata(${session.volumeRefKey})`,
        () =>
          dataSource.getVolumeMetadata(volume, {
            signal: openAbort.signal,
          }),
      )
      if (this.isStaleOrAborted(gen, openAbort.signal)) {
        cleanupSignals()
        throw createAbortError("open() aborted while loading metadata.")
      }

      const is2DOnly =
        volDesc.geometryCapability === "2d-only" ||
        volDesc.grid === null ||
        volDesc.grid === undefined

      let validGrid: RegularGrid | null = null
      let nx: number
      let ny: number
      let nz: number
      let dtype: RegularGrid["dtype"]
      let missingGeom: string[] = []

      if (is2DOnly) {
        if (volDesc.twoDDescriptor) {
          nx = volDesc.twoDDescriptor.width
          ny = volDesc.twoDDescriptor.height
          nz = volDesc.twoDDescriptor.frameCount
          dtype = volDesc.twoDDescriptor.dtype ?? "int16"
          missingGeom = [
            ...(volDesc.twoDDescriptor.missingGeometryFields ?? [
              "voxelToWorld",
              "pixelSpacing",
              "dicomFrameOfReferenceUID",
            ]),
          ]
        } else if (volDesc.grid && Array.isArray(volDesc.grid.dimensionsXYZ)) {
          ;[nx, ny, nz] = volDesc.grid.dimensionsXYZ
          dtype = volDesc.grid.dtype ?? "int16"
          missingGeom = [
            "voxelToWorld",
            "pixelSpacing",
            "dicomFrameOfReferenceUID",
          ]
        } else {
          throw new Error(
            "2D-only volume descriptor must provide twoDDescriptor dimensions.",
          )
        }
        if (nx <= 0 || ny <= 0 || nz <= 0) {
          throw new Error(`Invalid 2D frame dimensions [${nx}, ${ny}, ${nz}].`)
        }
      } else {
        validGrid = validateRegularGrid(volDesc.grid)
        ;[nx, ny, nz] = validGrid.dimensionsXYZ
        dtype = validGrid.dtype
        if (nx <= 0 || ny <= 0 || nz <= 0) {
          throw new Error(`Invalid volume dimensions [${nx}, ${ny}, ${nz}].`)
        }
      }

      const defaultSlope = volDesc.defaultRescaleSlope ?? 1
      const defaultIntercept = volDesc.defaultRescaleIntercept ?? 0
      const rescaleList: SliceRescaleEntry[] = Array.from(
        { length: nz },
        (_, z) => {
          const entry =
            volDesc.sliceRescale?.find((s) => s.zIndex === z) ??
            volDesc.sliceRescale?.[z]
          return {
            rescaleSlope: entry?.slope ?? defaultSlope,
            rescaleIntercept: entry?.intercept ?? defaultIntercept,
          }
        },
      )

      const baseVoxel = options.initialCrosshairVoxel ??
        volDesc.initialCrosshairVoxel ?? [
          Math.floor(nx / 2),
          Math.floor(ny / 2),
          volDesc.initialSliceIndex ?? Math.floor(nz / 2),
        ]
      const initX = clampInt(baseVoxel[0], 0, nx - 1)
      const initY = clampInt(baseVoxel[1], 0, ny - 1)
      const initZ = clampInt(
        options.initialSliceIndex ?? baseVoxel[2],
        0,
        nz - 1,
      )

      const useBoundedStage1 =
        is2DOnly || backingMode === "bounded-lazy-mpr"
      const shouldHydrate = is2DOnly
        ? false
        : backingMode === "bounded-lazy-mpr"
          ? options.waitForMpr === true ||
            options.hydrateMpr === true ||
            (options.hydrateMpr !== false &&
              this.layout !== "axial" &&
              this.autoHydrateMpr)
          : (options.hydrateMpr ?? this.autoHydrateMpr)

      if (useBoundedStage1) {
        this.scheduler.setCacheEnabled(true)
        this.scheduler.setByteBudget(
          Math.min(
            axialBudgetBytes,
            this.budgetManager.getLimits().imageCacheBudgetBytes,
          ),
        )
      } else {
        this.scheduler.setCacheEnabled(false)
        this.scheduler.clearCache()
      }

      // Stage 1b: Fetch ONLY the requested initial axial slice (validate before caching)
      const firstSlice = await this.scheduler.requestTargetSlice(
        initZ,
        async (sig) => {
          const raw = await this.trackSessionCall(
            session,
            "first-frame",
            `firstFrame z=${initZ} (${session.volumeRefKey})`,
            () => dataSource.readAxialSlice(volume, initZ, { signal: sig }),
          )
          return validateAxialSlice(raw, initZ, nx, ny, dtype)
        },
        openAbort.signal,
      )

      if (this.isStaleOrAborted(gen, openAbort.signal)) {
        cleanupSignals()
        throw createAbortError("open() aborted while loading first slice.")
      }

      this.geometryCapability = is2DOnly ? "2d-only" : "3d-regular-grid"
      this.missingGeometryFields = missingGeom
      this.grid = validGrid
      this.dimensionsXYZ = [nx, ny, nz]
      this.volumeDtype = dtype
      this.volumeName = volDesc.name ?? `${volume.id}@${volume.revision}`
      const { modality: resolvedModality, intensityUnit: resolvedIntensityUnit } =
        resolveModalityAndIntensityUnit(volDesc.modality, volDesc.intensityUnit)
      this.volumeModality = resolvedModality
      this.volumeIntensityUnit = resolvedIntensityUnit
      if (!this.hasExplicitInitialWindow) {
        if (
          volDesc.displayWindow &&
          Number.isFinite(volDesc.displayWindow.recommendedWindowWidth) &&
          volDesc.displayWindow.recommendedWindowWidth > 0 &&
          Number.isFinite(volDesc.displayWindow.recommendedWindowLevel)
        ) {
          this.windowWidth = volDesc.displayWindow.recommendedWindowWidth
          this.windowLevel = volDesc.displayWindow.recommendedWindowLevel
          this.windowPresetId =
            volDesc.displayWindow.source === "cal_minmax"
              ? "nifti-cal"
              : "robust-auto"
        } else {
          this.windowWidth = this.defaultWindowWidth
          this.windowLevel = this.defaultWindowLevel
          this.windowPresetId = "soft-tissue"
        }
      }
      this.sliceRescale = rescaleList
      if (useBoundedStage1) {
        // Stage 1 (axial-bounded): defer full-volume allocation; scheduler owns bounded LRU slice cache
        this.sharedVolumeData = null
        this.hydratedSlices = null
        this.volumeBackingStage = "axial-bounded"
      } else {
        // Eager shared-volume mode: allocate ONE single shared volume TypedArray (zero scheduler duplication)
        this.sharedVolumeData = allocateVolumeBuffer(dtype, nx * ny * nz)
        this.hydratedSlices = new Uint8Array(nz)
        this.volumeBackingStage = "shared-volume"
      }
      this.orientationLabels = validGrid
        ? computeOrientationLabelsFromGrid(validGrid)
        : {
            axial: { ...TWO_D_ORIENTATION_LABELS },
            coronal: { ...TWO_D_ORIENTATION_LABELS },
            sagittal: { ...TWO_D_ORIENTATION_LABELS },
          }
      this.crosshairVoxel = [initX, initY, initZ]

      // Apply volume-level and slice-level frame quality metadata
      if (volDesc.missingSliceIndices && volDesc.missingSliceIndices.length > 0) {
        for (const mz of volDesc.missingSliceIndices) {
          this.missingSliceIndices.add(mz)
        }
        const reason =
          volDesc.qualityReason ??
          `Incomplete series: missing slice indices [${volDesc.missingSliceIndices.join(", ")}].`
        this.loadedSourceFrameQuality = "incomplete-frames"
        this.loadedSourceFrameQualityReason = reason
        this.sourceFrameQuality = "incomplete-frames"
        this.sourceFrameQualityReason = reason
      } else if (
        volDesc.frameQuality &&
        volDesc.frameQuality !== "verified-lossless"
      ) {
        const reason =
          volDesc.qualityReason ??
          `Volume frame quality is "${volDesc.frameQuality}" — quantitative operations disabled.`
        if (volDesc.frameQuality === "stale-mapping") {
          this.spatialMappingStale = true
          this.spatialMappingStaleReason = reason
        } else {
          this.loadedSourceFrameQuality = volDesc.frameQuality
          this.loadedSourceFrameQualityReason = reason
          this.sourceFrameQuality = volDesc.frameQuality
          this.sourceFrameQualityReason = reason
        }
      }
      this.applySliceQuality(firstSlice)
      this.syncEffectiveFrameQuality()

      this.recordAxialSlice(firstSlice)
      this.scheduler.markDisplayed(initZ)

      // Stage 1c: Paint real validated pixels on the axial viewport BEFORE firing onFirstFrame
      const paintedOk = this.paintStagePlane("axial")
      if (!paintedOk) {
        throw new Error(
          `Failed to paint validated first axial slice z=${initZ}.`,
        )
      }
      this.renderPlaneOverlay("axial")
      this.renderPlaneOverlay("coronal")
      this.renderPlaneOverlay("sagittal")

      if (this.isStaleOrAborted(gen, openAbort.signal)) {
        cleanupSignals()
        throw createAbortError("open() aborted before first-frame commit.")
      }

      // Stage 1d: Mark interactive and emit onFirstFrame STRICTLY ONCE
      const elapsedFirstFrameMs = roundMs(nowMs() - this.openStartTimestamp)
      this.interactive = true
      this.stage = "first-frame-ready"
      this.firstFrameMs = elapsedFirstFrameMs
      this.renderMode = "canvas2d-fallback"
      this.evaluateResourceBudget()
      this.capturePinnedRecoverySnapshot()

      const worldLPS = validGrid
        ? voxelToWorldLPS(validGrid, [initX, initY, initZ])
        : null
      if (!this.firstFrameEmittedForOpen) {
        this.firstFrameEmittedForOpen = true
        this.firstFrameCount = 1
        const event: FirstFrameEvent = {
          ...this.attributionForSession(session),
          volume: { id: volume.id, revision: volume.revision },
          sliceIndex: initZ,
          orientation: "axial",
          worldLPS,
          voxelXYZ: [initX, initY, initZ],
          firstFrameMs: elapsedFirstFrameMs,
          interactive: true,
          orientationLabels: { ...this.orientationLabels.axial },
          byteLength: firstSlice.byteLength,
          geometryCapability: this.geometryCapability,
          frameQuality: this.frameQuality,
        }
        this.onFirstFrameCb?.(event)
      }

      this.emitProgress(session, this.getLoadedSliceCount(), nz)
      this.emit()

      // Kick off Stage 2 hydration ONLY when 3D geometry is verified
      const segRef = options.segmentation ?? null
      if (is2DOnly) {
        cleanupSignals()
        if (options.waitForMpr) {
          throw new ViewerCapabilityError(
            "MISSING_3D_GEOMETRY",
            "measure-3d",
            "Cannot hydrate 3-plane MPR on a 2D-only image source without 3D geometry.",
          )
        }
      } else if (shouldHydrate) {
        void this.runStage2Hydration(
          session,
          openAbort.signal,
          segRef,
          Boolean(options.allowPartialFrames),
        ).finally(cleanupSignals)
        if (options.waitForMpr) {
          await this.whenMprReady()
        }
      } else {
        if (segRef) {
          void this.loadSegmentationMetadataAndSlice(
            session,
            segRef,
            initZ,
            openAbort.signal,
          ).finally(cleanupSignals)
        } else {
          cleanupSignals()
        }
      }

      return this.snapshot()
    } catch (err) {
      cleanupSignals()
      if (isAbortLikeError(err) || this.isStaleOrAborted(gen, openAbort.signal)) {
        if (gen === this.openGeneration) {
          this.rejectCurrentMprReady(err)
        }
        throw err
      }
      const message =
        err instanceof Error ? err.message : "Failed to open volume."
      if (gen === this.openGeneration) {
        const code =
          err instanceof ViewerCapabilityError ? err.code : "VIEWER_OPEN_FAILED"
        this.emitError(code, message, session)
        this.rejectCurrentMprReady(err)
      }
      throw err
    }
  }

  private rejectCurrentMprReady(reason: unknown): void {
    const rejectFn = this.rejectMprReady
    this.resolveMprReady = null
    this.rejectMprReady = null
    rejectFn?.(reason)
  }

  private resolveCurrentMprReady(event: MprReadyEvent): void {
    const resolveFn = this.resolveMprReady
    this.resolveMprReady = null
    this.rejectMprReady = null
    resolveFn?.(event)
  }

  private handleBackgroundSliceError(err: unknown): void {
    if (isAbortLikeError(err) || this.disposed) return
    const message =
      err instanceof Error ? err.message : "Failed to load requested slice."
    this.onErrorCb?.({
      ...this.getCurrentAttribution(),
      code: "SLICE_LOAD_FAILED",
      message,
      stage: this.stage,
    })
  }

  private resetMprReadyPromise(): void {
    this.mprReadyPromise = new Promise<MprReadyEvent>((resolve, reject) => {
      this.resolveMprReady = resolve
      this.rejectMprReady = reject
    })
    this.mprReadyPromise.catch(() => {})
  }

  whenMprReady(): Promise<MprReadyEvent> {
    if (!this.mprReadyPromise) {
      return Promise.reject(new Error("No volume open."))
    }
    return this.mprReadyPromise
  }

  async hydrateMpr(): Promise<MprReadyEvent> {
    if (this.disposed) {
      throw createAbortError("ViewerController disposed.")
    }
    if (this.geometryCapability === "2d-only") {
      throw new ViewerCapabilityError(
        "MISSING_3D_GEOMETRY",
        "measure-3d",
        "3-plane MPR is disabled for 2D-only sources lacking 3D patient geometry.",
      )
    }
    if (this.stage === "mpr-ready" && this.mprReadyPromise) {
      return this.mprReadyPromise
    }
    if (
      !this.activeSession ||
      !this.volumeRef ||
      !this.grid ||
      !this.activeOpenAbort
    ) {
      throw new Error("Call open() before hydrateMpr().")
    }
    if (this.stage === "hydrating-mpr" && this.mprReadyPromise) {
      return this.mprReadyPromise
    }
    if (!this.resolveMprReady) {
      this.resetMprReadyPromise()
    }
    void this.runStage2Hydration(
      this.activeSession,
      this.activeOpenAbort.signal,
      this.segmentationRef,
      false,
    )
    return this.whenMprReady()
  }

  private getEffectiveSchedulerByteBudget(): number {
    const budgetLimit = this.budgetManager.getLimits().imageCacheBudgetBytes
    if (this.volumeBackingStage === "axial-bounded") {
      return Math.min(this.activeAxialSliceCacheBudgetBytes, budgetLimit)
    }
    return budgetLimit
  }

  private getLoadedSliceCount(): number {
    if (this.disposed) return 0
    if (this.hydratedSlices) return this.hydratedSliceCount
    return this.scheduler.getMetrics().cachedSliceCount
  }

  private isAxialSliceAvailable(z: number): boolean {
    if (!this.dimensionsXYZ) return false
    const [, , nz] = this.dimensionsXYZ
    if (z < 0 || z >= nz) return false
    if (this.sharedVolumeData && this.hydratedSlices) {
      return this.hydratedSlices[z] === 1
    }
    return this.scheduler.hasCachedSlice(z)
  }

  private getAxialSliceBuffer(z: number): {
    readonly data: TypedVolumeArray
    readonly baseOffset: number
  } | null {
    if (!this.dimensionsXYZ) return null
    const [nx, ny, nz] = this.dimensionsXYZ
    if (z < 0 || z >= nz) return null
    if (this.sharedVolumeData && this.hydratedSlices) {
      if (this.hydratedSlices[z] !== 1) return null
      return { data: this.sharedVolumeData, baseOffset: z * nx * ny }
    }
    const cached = this.scheduler.getCachedSlice(z)
    if (!cached) return null
    return { data: cached.rawValues, baseOffset: 0 }
  }

  private readRawVoxelValue(vx: number, vy: number, vz: number): number | null {
    if (!this.dimensionsXYZ) return null
    const [nx, ny, nz] = this.dimensionsXYZ
    if (vx < 0 || vx >= nx || vy < 0 || vy >= ny || vz < 0 || vz >= nz) {
      return null
    }
    if (this.sharedVolumeData && this.hydratedSlices) {
      if (this.hydratedSlices[vz] !== 1) return null
      const offset = this.grid
        ? flatOffsetZYX(this.grid, [vx, vy, vz])
        : vx + nx * (vy + ny * vz)
      return this.sharedVolumeData[offset] ?? null
    }
    const cached = this.scheduler.peekCachedSlice(vz)
    if (!cached) return null
    return cached.rawValues[vx + nx * vy] ?? null
  }

  private recordAxialSlice(slice: ViewerAxialSliceData): void {
    this.sliceRescale[slice.sliceIndex] = {
      rescaleSlope: slice.rescaleSlope,
      rescaleIntercept: slice.rescaleIntercept,
    }
    if (this.sharedVolumeData && this.hydratedSlices) {
      this.commitAxialSliceIntoSharedVolume(slice)
    }
  }

  /**
   * Promote from Stage 1 (`axial-bounded`) to Stage 2 (`shared-volume`):
   * allocates ONE shared volume buffer, seeds all currently cached axial slices
   * from `this.scheduler`, and immediately clears + disables scheduler slice caching
   * so zero 2x CPU memory duplication can occur.
   */
  private promoteBoundedToSharedVolume(): number {
    if (!this.grid || !this.dimensionsXYZ) return 0
    if (this.sharedVolumeData && this.hydratedSlices) {
      this.scheduler.setCacheEnabled(false)
      this.scheduler.clearCache()
      return 0
    }

    const [nx, ny, nz] = this.dimensionsXYZ
    this.sharedVolumeData = allocateVolumeBuffer(this.grid.dtype, nx * ny * nz)
    this.hydratedSlices = new Uint8Array(nz)
    this.hydratedSliceCount = 0
    this.volumeBackingStage = "shared-volume"

    let promotedReused = 0
    for (const [, slice] of this.scheduler.getCachedEntries()) {
      if (slice.sliceIndex >= 0 && slice.sliceIndex < nz) {
        this.commitAxialSliceIntoSharedVolume(slice)
        promotedReused += 1
      }
    }

    const activeZ = this.crosshairVoxel?.[2] ?? null
    this.scheduler.cancelBackgroundRequests()
    this.scheduler.clearCache()
    this.scheduler.setCacheEnabled(false)
    if (activeZ !== null) {
      this.scheduler.markDisplayed(activeZ)
    }

    this.promotedFromBoundedCount += 1
    this.reusedCachedSlicesOnPromotion = promotedReused
    return promotedReused
  }

  private async runStage2Hydration(
    session: StudySessionContext,
    signal: AbortSignal,
    segRef: ArtifactRef | null,
    allowPartialFrames: boolean,
  ): Promise<void> {
    const gen = session.openGeneration
    if (
      this.isStaleOrAborted(gen, signal) ||
      !this.volumeRef ||
      !this.grid ||
      !this.dimensionsXYZ
    ) {
      return
    }

    if (!this.sharedVolumeData || !this.hydratedSlices) {
      this.promoteBoundedToSharedVolume()
    } else {
      // Unconditional guarantee: sharedVolumeData owns slices, never duplicate inside scheduler
      this.scheduler.setCacheEnabled(false)
      this.scheduler.clearCache()
    }
    if (!this.sharedVolumeData || !this.hydratedSlices) {
      return
    }

    const dataSource = session.dataSource
    const volumeRef = session.volume
    const grid = this.grid
    const [nx, ny, nz] = grid.dimensionsXYZ

    this.lastError = null
    this.stage = "hydrating-mpr"
    this.emit()

    try {
      const segPromise: Promise<{ readonly err: unknown } | null> = segRef
        ? this.loadSegmentation3D(session, segRef, signal).then(
            () => null,
            (err) => ({ err }),
          )
        : Promise.resolve(null)

      const missingSlices: number[] = []
      let reusedCount = 0
      for (let z = 0; z < nz; z += 1) {
        if (this.hydratedSlices[z] === 1) {
          reusedCount += 1
        } else {
          missingSlices.push(z)
        }
      }
      this.reusedSliceCount = reusedCount

      if (dataSource.readAxialSliceBatch && missingSlices.length > 0 && !allowPartialFrames) {
        const chunks: number[][] = []
        let currentChunk: number[] = []
        for (const z of missingSlices) {
          if (
            currentChunk.length > 0 &&
            (z !== currentChunk[currentChunk.length - 1] + 1 ||
              currentChunk.length >= BATCH_SLICE_CHUNK_SIZE)
          ) {
            chunks.push(currentChunk)
            currentChunk = []
          }
          currentChunk.push(z)
        }
        if (currentChunk.length > 0) chunks.push(currentChunk)

        for (const chunk of chunks) {
          if (this.isStaleOrAborted(gen, signal)) return

          const stillMissing = chunk.filter(
            (z) => this.hydratedSlices && this.hydratedSlices[z] === 0,
          )
          if (stillMissing.length === 0) {
            this.reusedSliceCount += chunk.length
            continue
          }

          const batchSlices = await this.trackSessionCall(
            session,
            "batch-slices",
            `readAxialSliceBatch(${stillMissing[0]}..${stillMissing[stillMissing.length - 1]})`,
            () =>
              dataSource.readAxialSliceBatch!(volumeRef, stillMissing, {
                signal,
              }),
          )
          if (this.isStaleOrAborted(gen, signal)) return

          for (let i = 0; i < stillMissing.length; i += 1) {
            const expectedZ = stillMissing[i]
            const slice = validateAxialSlice(
              batchSlices[i],
              expectedZ,
              nx,
              ny,
              grid.dtype,
            )
            this.applySliceQuality(slice)
            this.commitAxialSliceIntoSharedVolume(slice)
          }
          this.emitProgress(session, this.hydratedSliceCount, nz)
        }
      } else if (missingSlices.length > 0) {
        for (
          let offset = 0;
          offset < missingSlices.length;
          offset += MAX_CONCURRENT_SLICE_FETCHES
        ) {
          if (this.isStaleOrAborted(gen, signal)) return
          const batch = missingSlices.slice(
            offset,
            offset + MAX_CONCURRENT_SLICE_FETCHES,
          )
          await Promise.all(
            batch.map(async (z) => {
              if (this.hydratedSlices?.[z] === 1) {
                this.reusedSliceCount += 1
                return
              }
              try {
                const rawSlice = await this.scheduler.requestBackgroundSlice(
                  z,
                  (sig) =>
                    this.trackSessionCall(
                      session,
                      "slice",
                      `readAxialSlice(z=${z})`,
                      () =>
                        dataSource.readAxialSlice(volumeRef, z, {
                          signal: sig,
                        }),
                    ),
                  signal,
                )
                if (this.isStaleOrAborted(gen, signal)) return
                const validSlice = validateAxialSlice(
                  rawSlice,
                  z,
                  nx,
                  ny,
                  grid.dtype,
                )
                this.applySliceQuality(validSlice)
                this.commitAxialSliceIntoSharedVolume(validSlice)
              } catch (err) {
                if (isAbortLikeError(err) && !signal.aborted && !this.disposed) {
                  if (this.hydratedSlices?.[z] === 0 && gen === this.openGeneration) {
                    const retrySlice =
                      await this.scheduler.requestBackgroundSlice(
                        z,
                        (sig) =>
                          this.trackSessionCall(
                            session,
                            "slice",
                            `retryAxialSlice(z=${z})`,
                            () =>
                              dataSource.readAxialSlice(volumeRef, z, {
                                signal: sig,
                              }),
                          ),
                        signal,
                      )
                    if (this.isStaleOrAborted(gen, signal)) return
                    const validRetry = validateAxialSlice(
                      retrySlice,
                      z,
                      nx,
                      ny,
                      grid.dtype,
                    )
                    this.applySliceQuality(validRetry)
                    this.commitAxialSliceIntoSharedVolume(validRetry)
                  }
                  return
                }
                if (allowPartialFrames && !isAbortLikeError(err)) {
                  this.recordMissingSlice(z)
                  return
                }
                throw err
              }
            }),
          )
          if (!this.isStaleOrAborted(gen, signal)) {
            this.emitProgress(session, this.hydratedSliceCount, nz)
          }
        }
      }

      // Ensure every non-missing slice is present
      for (let z = 0; z < nz; z += 1) {
        if (this.isStaleOrAborted(gen, signal)) return
        if (this.hydratedSlices[z] === 1 || this.missingSliceIndices.has(z)) {
          continue
        }
        try {
          const rawSlice = await this.scheduler.requestBackgroundSlice(
            z,
            (sig) =>
              this.trackSessionCall(
                session,
                "slice",
                `fillAxialSlice(z=${z})`,
                () => dataSource.readAxialSlice(volumeRef, z, { signal: sig }),
              ),
            signal,
          )
          if (this.isStaleOrAborted(gen, signal)) return
          const validSlice = validateAxialSlice(rawSlice, z, nx, ny, grid.dtype)
          this.applySliceQuality(validSlice)
          this.commitAxialSliceIntoSharedVolume(validSlice)
        } catch (err) {
          if (allowPartialFrames && !isAbortLikeError(err)) {
            this.recordMissingSlice(z)
            continue
          }
          throw err
        }
      }

      const segOutcome = await segPromise
      if (this.isStaleOrAborted(gen, signal)) return
      if (segOutcome) {
        throw segOutcome.err
      }

      // Evaluate CPU/GPU watermarks before uploading 3D texture
      const budgetSnap = this.evaluateResourceBudget()
      const useWebglSharedVolume =
        this.driverLimits.webgl2Available &&
        !this.contextLost &&
        budgetSnap.renderStrategy === "shared-volume-mpr"

      if (useWebglSharedVolume) {
        await this.setupCornerstoneSharedVolume(
          grid,
          this.sharedVolumeData,
          gen,
          signal,
        )
      } else {
        if (this.isStaleOrAborted(gen, signal)) return
        this.renderMode = "canvas2d-fallback"
      }

      if (this.isStaleOrAborted(gen, signal)) {
        if (gen === this.openGeneration) {
          this.releaseCornerstoneResources()
        }
        return
      }

      this.stage = "mpr-ready"
      this.mprReadyMs = roundMs(nowMs() - this.openStartTimestamp)
      this.budgetManager.syncPassiveUsage(this.measureResourceUsage())
      this.capturePinnedRecoverySnapshot()

      this.applyWindowLevelToViewports()
      this.syncCrosshairToViewports()

      const telemetry = this.getTelemetrySnapshot()
      const mprEvent: MprReadyEvent = {
        ...this.attributionForSession(session),
        volume: { id: volumeRef.id, revision: volumeRef.revision },
        mprReadyMs: this.mprReadyMs,
        firstFrameMs: this.firstFrameMs,
        sliceCount: nz,
        reusedSliceCount: this.reusedSliceCount,
        cachedVolumeCount: telemetry.cachedVolumeCount,
        cornerstoneCachedVolumeCount: telemetry.cornerstoneCachedVolumeCount,
        renderMode:
          this.renderMode === "cornerstone-webgl2"
            ? "cornerstone-webgl2"
            : "canvas2d-fallback",
        renderStrategy: telemetry.renderStrategy,
        activePlanes: [...MPR_PLANES],
        frameQuality: this.frameQuality,
      }

      this.emitProgress(session, this.hydratedSliceCount, nz)
      this.onMprReadyCb?.(mprEvent)
      this.resolveCurrentMprReady(mprEvent)
      this.emit()
    } catch (err) {
      if (isAbortLikeError(err) || this.isStaleOrAborted(gen, signal)) {
        if (gen === this.openGeneration) {
          this.rejectCurrentMprReady(err)
        }
        return
      }
      const message =
        err instanceof Error ? err.message : "Failed to hydrate 3-plane MPR."
      if (gen === this.openGeneration) {
        this.emitError("MPR_HYDRATION_FAILED", message, session)
        this.rejectCurrentMprReady(err)
      }
    }
  }

  private recordMissingSlice(z: number): void {
    this.missingSliceIndices.add(z)
    const reason = `Incomplete series: missing slice(s) [${[...this.missingSliceIndices].sort((a, b) => a - b).join(", ")}].`
    this.loadedSourceFrameQuality = "incomplete-frames"
    this.loadedSourceFrameQualityReason = reason
    this.sourceFrameQuality = "incomplete-frames"
    this.sourceFrameQualityReason = reason
    this.syncEffectiveFrameQuality()
  }

  private applySliceQuality(slice: ViewerAxialSliceData): void {
    if (slice.frameQuality && slice.frameQuality !== "verified-lossless") {
      const reason =
        slice.qualityReason ??
        `Slice z=${slice.sliceIndex} frame quality is "${slice.frameQuality}" — quantitative operations disabled.`
      if (slice.frameQuality === "stale-mapping") {
        this.spatialMappingStale = true
        this.spatialMappingStaleReason = reason
      } else {
        this.loadedSourceFrameQuality = slice.frameQuality
        this.loadedSourceFrameQualityReason = reason
        this.sourceFrameQuality = slice.frameQuality
        this.sourceFrameQualityReason = reason
      }
      this.syncEffectiveFrameQuality()
    }
  }

  private async loadSegmentationMetadataAndSlice(
    session: StudySessionContext,
    segRef: ArtifactRef,
    zSlice: number,
    signal: AbortSignal,
  ): Promise<void> {
    const gen = session.openGeneration
    const dataSource = session.dataSource
    if (!dataSource.getSegmentationMetadata) return
    try {
      const segDesc = await this.trackSessionCall(
        session,
        "segmentation",
        `getSegmentationMetadata(${segRef.id}@${segRef.revision})`,
        () => dataSource.getSegmentationMetadata!(segRef, { signal }),
      )
      if (this.isStaleOrAborted(gen, signal)) return

      this.initSegmentsFromDescriptor(segDesc)
      if (dataSource.readSegmentMaskSlice) {
        await Promise.all(
          this.segments.map(async (seg) => {
            const sliceMask = await this.trackSessionCall(
              session,
              "segmentation",
              `readSegmentMaskSlice(${seg.segmentId}, z=${zSlice})`,
              () =>
                dataSource.readSegmentMaskSlice!(segRef, seg.segmentId, zSlice, {
                  signal,
                }),
            )
            if (this.isStaleOrAborted(gen, signal) || seg.volumeMask) return
            seg.axialSliceMasks.set(zSlice, sliceMask.maskU8)
          }),
        )
      }
      if (this.isStaleOrAborted(gen, signal)) return
      this.overlayRevision += 1
      this.evaluateResourceBudget()
      this.capturePinnedRecoverySnapshot()
      this.renderAllPlanes()
      this.emit()
    } catch (err) {
      if (isAbortLikeError(err) || this.isStaleOrAborted(gen, signal)) {
        return
      }
      if (gen === this.openGeneration && !this.disposed) {
        const message =
          err instanceof Error
            ? err.message
            : "Failed to load segmentation slice."
        this.lastError = {
          ...this.attributionForSession(session),
          code: "SEGMENTATION_LOAD_FAILED",
          message,
          stage: this.stage,
        }
        this.onErrorCb?.(this.lastError)
        this.emit()
      }
    }
  }

  private async loadSegmentation3D(
    session: StudySessionContext,
    segRef: ArtifactRef,
    signal: AbortSignal,
  ): Promise<void> {
    const gen = session.openGeneration
    const dataSource = session.dataSource
    if (!dataSource.getSegmentationMetadata) return
    const segDesc = await this.trackSessionCall(
      session,
      "segmentation",
      `getSegmentationMetadata(${segRef.id}@${segRef.revision})`,
      () => dataSource.getSegmentationMetadata!(segRef, { signal }),
    )
    if (this.isStaleOrAborted(gen, signal)) return

    this.initSegmentsFromDescriptor(segDesc)

    if (dataSource.readSegmentMaskVolume) {
      // Load visible segments first with bounded concurrency so 100+ object stress studies
      // hydrate cleanly without flooding Core/worker connections.
      const ordered = [...this.segments].sort(
        (a, b) => Number(b.visible) - Number(a.visible),
      )
      for (let i = 0; i < ordered.length; i += MAX_CONCURRENT_MASK_LOADS) {
        if (this.isStaleOrAborted(gen, signal)) return
        const batch = ordered.slice(i, i + MAX_CONCURRENT_MASK_LOADS)
        await Promise.all(
          batch.map(async (seg) => {
            const volMask = await this.trackSessionCall(
              session,
              "segmentation",
              `readSegmentMaskVolume(${seg.segmentId})`,
              () =>
                dataSource.readSegmentMaskVolume!(segRef, seg.segmentId, {
                  signal,
                }),
            )
            if (this.isStaleOrAborted(gen, signal)) return
            seg.volumeMask = volMask
            seg.axialSliceMasks.clear()
          }),
        )
      }
      this.overlayRevision += 1
    } else if (dataSource.readSegmentMaskSlice && this.crosshairVoxel) {
      const z = this.crosshairVoxel[2]
      const ordered = [...this.segments].sort(
        (a, b) => Number(b.visible) - Number(a.visible),
      )
      for (let i = 0; i < ordered.length; i += MAX_CONCURRENT_MASK_LOADS) {
        if (this.isStaleOrAborted(gen, signal)) return
        const batch = ordered.slice(i, i + MAX_CONCURRENT_MASK_LOADS)
        await Promise.all(
          batch.map(async (seg) => {
            const sliceMask = await this.trackSessionCall(
              session,
              "segmentation",
              `readSegmentMaskSlice(${seg.segmentId}, z=${z})`,
              () =>
                dataSource.readSegmentMaskSlice!(segRef, seg.segmentId, z, {
                  signal,
                }),
            )
            if (this.isStaleOrAborted(gen, signal)) return
            seg.axialSliceMasks.set(z, sliceMask.maskU8)
          }),
        )
      }
      this.overlayRevision += 1
    }

    if (this.isStaleOrAborted(gen, signal)) return
    this.budgetManager.syncPassiveUsage(this.measureResourceUsage())
    this.capturePinnedRecoverySnapshot()
    this.renderAllPlanes()
    this.emit()
  }

  private initSegmentsFromDescriptor(segDesc: {
    readonly approvedHead: ArtifactRef | null
    readonly referenceLabel?: string
    readonly segments: readonly ViewerSegmentDescriptor[]
  }): void {
    this.segmentationApprovedHead = segDesc.approvedHead
    this.segmentationReferenceLabel =
      segDesc.referenceLabel ??
      (segDesc.approvedHead ? "approved-segmentation" : "reference-segmentation")

    const prevById = new Map(this.segments.map((s) => [s.segmentId, s]))
    const pendingOverrides =
      this.pendingRecoverySegmentOverrides &&
      this.pendingRecoverySegmentOverrides.openGeneration === this.openGeneration
        ? this.pendingRecoverySegmentOverrides
        : null
    const overrideById = pendingOverrides
      ? new Map(pendingOverrides.overrides.map((o) => [o.segmentId, o]))
      : null
    if (pendingOverrides) {
      this.selectedSegmentId = pendingOverrides.selectedSegmentId
      this.pendingRecoverySegmentOverrides = null
    }

    this.segments = segDesc.segments.map((desc) => {
      const prev = prevById.get(desc.segmentId)
      const ov = overrideById?.get(desc.segmentId)
      const volumeMask = prev?.volumeMask ?? null
      return {
        segmentId: desc.segmentId,
        segmentNumber: desc.segmentNumber,
        label: desc.label,
        colorRgb: ov
          ? [...ov.colorRgb]
          : prev
            ? [...prev.colorRgb]
            : [...desc.colorRgb],
        visible: ov ? ov.visible : prev ? prev.visible : (desc.visible ?? true),
        opacity:
          ov?.opacity ??
          prev?.opacity ??
          desc.opacity ??
          (desc.segmentNumber === 1 ? 0.36 : 0.76),
        voxelCount: desc.voxelCount,
        volumeMm3: desc.volumeMm3,
        volumeMl: desc.volumeMl,
        bboxIjk: desc.bboxIjk ? [...desc.bboxIjk] : null,
        previewMeshBytes: desc.previewMeshBytes ?? null,
        volumeMask,
        axialSliceMasks: volumeMask
          ? new Map<number, Uint8Array>()
          : (prev?.axialSliceMasks ?? new Map()),
      }
    })
    this.overlayRevision += 1
  }

  private commitAxialSliceIntoSharedVolume(slice: ViewerAxialSliceData): void {
    this.applySliceQuality(slice)
    if (!this.dimensionsXYZ || !this.sharedVolumeData || !this.hydratedSlices) return
    const [nx, ny] = this.dimensionsXYZ
    const z = slice.sliceIndex
    const sliceOffset = z * nx * ny
    this.sharedVolumeData.set(slice.rawValues, sliceOffset)
    if (this.hydratedSlices[z] === 0) {
      this.hydratedSlices[z] = 1
      this.hydratedSliceCount += 1
    }
    this.sliceRescale[z] = {
      rescaleSlope: slice.rescaleSlope,
      rescaleIntercept: slice.rescaleIntercept,
    }
  }

  private async setupCornerstoneSharedVolume(
    grid: RegularGrid,
    scalarData: TypedVolumeArray,
    gen: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!isCornerstoneInitialized()) {
      await initCornerstone()
    }
    if (
      this.disposed ||
      this.contextLost ||
      gen !== this.openGeneration ||
      signal?.aborted ||
      this.lifecycleAbort.signal.aborted
    ) {
      return
    }

    // Same-volume RenderingEngine rebuild (Stage 1 -> Stage 2 MPR promotion or
    // budget recovery): preserve committed measurements across engine teardown.
    this.releaseCornerstoneResources({ preserveMeasurements: true })

    // Bootstrap @cornerstonejs/tools strictly BEFORE engine.setViewports(...) so
    // ELEMENT_ENABLED creates <svg class="svg-layer"> and binds mouse dispatchers!
    this.distanceTool.ensureBootstrapped()

    const geom = decomposeGridForCornerstone(grid)
    const volumeId = `ms-shared-volume-${this.instanceId}-${gen}-${Date.now()}`
    const rowCos: Vec3 = [
      geom.direction[0],
      geom.direction[1],
      geom.direction[2],
    ]
    const colCos: Vec3 = [
      geom.direction[3],
      geom.direction[4],
      geom.direction[5],
    ]
    const dtypeMeta = metadataForDtype(grid.dtype)

    const localVolume = volumeLoader.createLocalVolume(volumeId, {
      dimensions: geom.dimensions,
      spacing: geom.spacing,
      origin: geom.origin,
      direction: geom.direction,
      scalarData,
      metadata: {
        ...dtypeMeta,
        SamplesPerPixel: 1,
        PhotometricInterpretation: "MONOCHROME2",
        Modality: this.volumeModality ?? "CT",
        SeriesInstanceUID: volumeId,
        ImageOrientationPatient: [
          rowCos[0],
          rowCos[1],
          rowCos[2],
          colCos[0],
          colCos[1],
          colCos[2],
        ],
        PixelSpacing: [geom.spacing[1], geom.spacing[0]],
        FrameOfReferenceUID:
          grid.spatial.kind === "patient"
            ? (grid.spatial.dicomFrameOfReferenceUID ?? grid.spatial.frameId)
            : grid.spatial.frameId,
        Columns: geom.dimensions[0],
        Rows: geom.dimensions[1],
        voiLut: [],
        VOILUTFunction: Enums.VOILUTFunctionType.LINEAR,
      },
    })

    const localImageIds = [...(localVolume.imageIds ?? [])]
    const engine = new RenderingEngine(`${this.renderingEngineId}-${gen}-${Date.now()}`)

    this.activeVolumeId = volumeId
    this.activeVolumeImageIds = localImageIds
    this.renderingEngine = engine

    const viewportInputs: Types.PublicViewportInput[] = MPR_PLANES.map(
      (plane) => {
        const binding = this.planeBindings.get(plane)!
        return {
          viewportId: binding.viewportId,
          type: Enums.ViewportType.ORTHOGRAPHIC,
          element: binding.csEl,
          defaultOptions: {
            orientation: getOrientationAxis(plane),
            background: [0.025, 0.035, 0.05] as Types.Point3,
          },
        }
      },
    )
    engine.setViewports(viewportInputs)

    const viewportIds = viewportInputs.map((v) => v.viewportId)
    await setVolumesForViewports(engine, [{ volumeId }], viewportIds)

    if (
      this.disposed ||
      this.contextLost ||
      gen !== this.openGeneration ||
      signal?.aborted ||
      this.lifecycleAbort.signal.aborted
    ) {
      if (this.renderingEngine === engine) {
        this.releaseCornerstoneResources()
      } else {
        try {
          engine.destroy()
        } catch {
          // Ignore best-effort stale engine cleanup
        }
        try {
          if (cache.getVolumeLoadObject(volumeId)) {
            cache.removeVolumeLoadObject(volumeId)
          }
        } catch {
          // Already evicted
        }
        for (const imageId of localImageIds) {
          try {
            if (cache.isLoaded(imageId)) {
              cache.removeImageLoadObject(imageId, { force: true })
            }
          } catch {
            // Already evicted
          }
        }
      }
      return
    }

    this.renderMode = "cornerstone-webgl2"
    this.attachWebglContextListeners()
    this.distanceTool.attachCornerstoneViewports(engine.id, viewportIds)
    engine.resize(true, false)

    const worldLPS = this.crosshairVoxel
      ? voxelToWorldLPS(grid, this.crosshairVoxel)
      : geom.origin
    for (const plane of MPR_PLANES) {
      const binding = this.planeBindings.get(plane)!
      binding.stageCanvas.style.display = "none"
      const vp = engine.getViewport(binding.viewportId) as
        | Types.IVolumeViewport
        | undefined
      if (vp) {
        vp.jumpToWorld(worldLPS)
        const cam = vp.getCamera()
        binding.baseParallelScale =
          typeof cam.parallelScale === "number" && cam.parallelScale > 0
            ? cam.parallelScale
            : null
      }
    }
    engine.renderViewports(viewportIds)
  }

  // --- Public View & Interaction Controls (all strictly non-mutating) ---

  setInteractionMode(mode: ViewerInteractionMode): void {
    if (this.disposed) return
    if (mode === "length") {
      // Fail-closed on 2d-only / non-quantitative views so left-click crosshair navigation stays alive.
      this.assertQuantitativeActionAllowed("measure-3d")
    }
    this.distanceTool.setInteractionMode(mode)
  }

  getInteractionMode(): ViewerInteractionMode {
    return this.distanceTool.getInteractionMode()
  }

  cancelActiveDistancePick(): void {
    if (this.disposed) return
    this.distanceTool.cancelPendingPick()
  }

  hydrateCoreDistanceMeasurements(
    measurements: readonly CoreDistanceMeasurementInput[],
  ): readonly ViewerDistanceMeasurementRecord[] {
    if (this.disposed) {
      throw new ViewerCapabilityError(
        "VIEWER_NOT_READY",
        "measure-3d",
        "Viewer has been disposed.",
      )
    }
    return this.distanceTool.hydrateCoreMeasurements(measurements)
  }

  setWindowLevel(width: number, level: number): void
  setWindowLevel(viewportId: string, width: number, level: number): void
  setWindowLevel(
    arg1: number | string,
    arg2: number,
    arg3?: number,
  ): void {
    if (this.disposed) return
    const width = typeof arg1 === "string" ? arg2 : arg1
    const level = typeof arg1 === "string" ? (arg3 ?? 40) : arg2
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(level)) return
    this.windowWidth = width
    this.windowLevel = level
    this.windowPresetId = "custom"
    this.capturePinnedRecoverySnapshot()
    this.applyWindowLevelToViewports()
    this.renderAllPlanes()
    this.emit()
  }

  setWindowPreset(presetId: string): void {
    if (this.disposed) return
    const preset = DEFAULT_WINDOW_LEVEL_PRESETS.find((p) => p.id === presetId)
    if (!preset) return
    this.windowWidth = preset.width
    this.windowLevel = preset.level
    this.windowPresetId = preset.id
    this.capturePinnedRecoverySnapshot()
    this.applyWindowLevelToViewports()
    this.renderAllPlanes()
    this.emit()
  }

  setZoom(factor: number, plane?: MprPlane): void {
    if (this.disposed || !Number.isFinite(factor)) return
    const clamped = clampFloat(factor, MIN_ZOOM, MAX_ZOOM)
    const targets = plane ? [plane] : MPR_PLANES
    for (const p of targets) {
      const binding = this.planeBindings.get(p)
      if (binding) binding.zoom = clamped
    }
    this.syncCrosshairToViewports()
    this.emit()
  }

  setPan(dx: number, dy: number, plane?: MprPlane): void {
    if (this.disposed || !Number.isFinite(dx) || !Number.isFinite(dy)) return
    const targets = plane ? [plane] : MPR_PLANES
    for (const p of targets) {
      const binding = this.planeBindings.get(p)
      if (binding) binding.pan = [dx, dy]
    }
    this.syncCrosshairToViewports()
    this.emit()
  }

  resetView(plane?: MprPlane): void {
    if (this.disposed) return
    const targets = plane ? [plane] : MPR_PLANES
    for (const p of targets) {
      const binding = this.planeBindings.get(p)
      if (binding) {
        binding.zoom = 1
        binding.pan = [0, 0]
      }
    }
    this.syncCrosshairToViewports()
    this.emit()
  }

  setCrosshairVoxel(voxelXYZ: readonly [number, number, number]): void {
    if (this.disposed || !this.dimensionsXYZ) return
    const [nx, ny, nz] = this.dimensionsXYZ
    const next: [number, number, number] = [
      clampInt(voxelXYZ[0], 0, nx - 1),
      clampInt(voxelXYZ[1], 0, ny - 1),
      clampInt(voxelXYZ[2], 0, nz - 1),
    ]
    const nextZ = next[2]
    this.crosshairVoxel = next
    this.capturePinnedRecoverySnapshot()

    if (!this.isAxialSliceAvailable(nextZ)) {
      void this.setSlice("axial", nextZ).catch((err) => {
        this.handleBackgroundSliceError(err)
      })
      return
    }

    if (!this.sharedVolumeData) {
      const cached = this.scheduler.getCachedSlice(nextZ)
      if (cached) {
        this.applySliceQuality(cached)
        this.recordAxialSlice(cached)
      }
    }
    this.scheduler.cancelSupersededUserRequests(nextZ)
    this.syncCrosshairToViewports()
    this.emit()
  }

  setCrosshair(worldLPS: Vec3): void {
    if (this.disposed || !this.grid) return
    const continuous = worldLPSToVoxel(this.grid, worldLPS)
    this.setCrosshairVoxel([
      Math.round(continuous[0]),
      Math.round(continuous[1]),
      Math.round(continuous[2]),
    ])
  }

  focus(target: ArtifactRef | Vec3): void {
    if (this.disposed || !this.dimensionsXYZ) return
    if (Array.isArray(target)) {
      if (this.grid) {
        this.setCrosshair(target as Vec3)
      }
      return
    }
    const [nx, ny, nz] = this.dimensionsXYZ
    this.setCrosshairVoxel([
      Math.floor(nx / 2),
      Math.floor(ny / 2),
      Math.floor(nz / 2),
    ])
  }

  async setSlice(plane: MprPlane, index: number): Promise<void> {
    if (
      this.disposed ||
      !this.dimensionsXYZ ||
      !this.crosshairVoxel ||
      !this.volumeRef ||
      !this.activeSession
    ) {
      return
    }
    const [nx, ny, nz] = this.dimensionsXYZ
    const [vx, vy, vz] = this.crosshairVoxel

    if (plane === "coronal") {
      if (this.geometryCapability === "2d-only") return
      this.setCrosshairVoxel([vx, clampInt(index, 0, ny - 1), vz])
      return
    }
    if (plane === "sagittal") {
      if (this.geometryCapability === "2d-only") return
      this.setCrosshairVoxel([clampInt(index, 0, nx - 1), vy, vz])
      return
    }

    const targetZ = clampInt(index, 0, nz - 1)
    const seq = ++this.sliceJumpSequence
    const session = this.activeSession
    const gen = session.openGeneration
    const volumeRef = session.volume
    const dataSource = session.dataSource

    if (this.hydratedSlices && this.hydratedSlices[targetZ] === 1) {
      this.crosshairVoxel = [vx, vy, targetZ]
      this.scheduler.cancelSupersededUserRequests(targetZ)
      this.capturePinnedRecoverySnapshot()
      this.syncCrosshairToViewports()
      this.emit()
      return
    }

    try {
      const cachedHit = !this.sharedVolumeData
        ? this.scheduler.consumeCachedTarget(targetZ)
        : undefined
      const validSlice =
        cachedHit ??
        (await this.scheduler.requestTargetSlice(
          targetZ,
          async (sig) => {
            const raw = await this.trackSessionCall(
              session,
              "slice",
              `setSlice(z=${targetZ})`,
              () =>
                dataSource.readAxialSlice(volumeRef, targetZ, { signal: sig }),
            )
            return validateAxialSlice(raw, targetZ, nx, ny, this.volumeDtype)
          },
          this.activeOpenAbort?.signal,
        ))
      if (
        this.disposed ||
        gen !== this.openGeneration ||
        seq !== this.sliceJumpSequence
      ) {
        return
      }
      this.applySliceQuality(validSlice)
      this.recordAxialSlice(validSlice)

      let loadedNewMasks = false
      if (this.segmentationRef && dataSource.readSegmentMaskSlice) {
        loadedNewMasks = await this.loadMissingAxialMaskSlices(
          session,
          this.segmentationRef,
          targetZ,
          gen,
        )
        if (
          this.disposed ||
          gen !== this.openGeneration ||
          seq !== this.sliceJumpSequence
        ) {
          return
        }
      }

      this.crosshairVoxel = [
        this.crosshairVoxel[0],
        this.crosshairVoxel[1],
        targetZ,
      ]
      this.scheduler.markDisplayed(targetZ)
      this.capturePinnedRecoverySnapshot()
      if (!cachedHit || loadedNewMasks) {
        this.evaluateResourceBudget()
      }
      this.syncCrosshairToViewports()
      this.emit()

      if (
        this.stage === "first-frame-ready" &&
        this.prefetchRadius > 0 &&
        !this.visibilityPaused &&
        !this.budgetManager.isPrefetchPaused()
      ) {
        this.prefetchAdjacentSlices(session, targetZ, nz)
      }
    } catch (err) {
      if (isAbortLikeError(err) || this.disposed) {
        return
      }
      throw err
    }
  }

  private async loadMissingAxialMaskSlices(
    session: StudySessionContext,
    segRef: ArtifactRef,
    targetZ: number,
    gen: number,
  ): Promise<boolean> {
    const readMaskSlice = session.dataSource.readSegmentMaskSlice
    if (!readMaskSlice) return false
    let loadedAny = false
    await Promise.all(
      this.segments.map(async (seg) => {
        if (seg.volumeMask || seg.axialSliceMasks.has(targetZ)) return
        try {
          const maskSlice = await this.trackSessionCall(
            session,
            "segmentation",
            `readSegmentMaskSlice(${seg.segmentId}, z=${targetZ})`,
            () =>
              readMaskSlice(segRef, seg.segmentId, targetZ, {
                signal: this.activeOpenAbort?.signal,
              }),
          )
          if (gen === this.openGeneration && !this.disposed && !seg.volumeMask) {
            seg.axialSliceMasks.set(targetZ, maskSlice.maskU8)
            this.overlayRevision += 1
            loadedAny = true
          }
        } catch {
          // Non-fatal if mask slice read is aborted by a newer jump
        }
      }),
    )
    return loadedAny
  }

  private prefetchAdjacentSlices(
    session: StudySessionContext,
    centerZ: number,
    nz: number,
  ): void {
    if (this.visibilityPaused || this.budgetManager.isPrefetchPaused()) return
    const gen = session.openGeneration
    const signal = this.activeOpenAbort?.signal
    const dims = this.dimensionsXYZ
    if (!dims) return
    const [nx, ny] = dims
    for (let d = 1; d <= this.prefetchRadius; d += 1) {
      for (const candidate of [centerZ + d, centerZ - d]) {
        if (candidate < 0 || candidate >= nz) continue
        if (this.isAxialSliceAvailable(candidate)) continue
        void this.scheduler
          .requestBackgroundSlice(
            candidate,
            async (sig) => {
              const raw = await this.trackSessionCall(
                session,
                "slice",
                `prefetch(z=${candidate})`,
                () =>
                  session.dataSource.readAxialSlice(session.volume, candidate, {
                    signal: sig,
                  }),
              )
              return validateAxialSlice(raw, candidate, nx, ny, this.volumeDtype)
            },
            signal,
          )
          .then((valid) => {
            if (
              this.disposed ||
              gen !== this.openGeneration ||
              !this.dimensionsXYZ
            ) {
              return
            }
            const prevQuality = this.frameQuality
            this.applySliceQuality(valid)
            this.recordAxialSlice(valid)
            this.evaluateResourceBudget()
            if (this.frameQuality !== prevQuality) {
              this.renderOverlays()
              this.emit()
            }
          })
          .catch(() => {})
      }
    }
  }

  stepSlice(plane: MprPlane, delta: number): Promise<void> {
    if (this.disposed || !this.crosshairVoxel) return Promise.resolve()
    const [vx, vy, vz] = this.crosshairVoxel
    if (plane === "axial") return this.setSlice("axial", vz + delta)
    if (plane === "coronal") return this.setSlice("coronal", vy + delta)
    return this.setSlice("sagittal", vx + delta)
  }

  // --- Independent Overlapping Mask Controls ---

  private findSegment(segmentId: string): InternalSegment | undefined {
    return this.segments.find(
      (s) => s.segmentId === segmentId || String(s.segmentNumber) === segmentId,
    )
  }

  setSegmentVisibility(segmentId: string, visible: boolean): void {
    if (this.disposed) return
    const seg = this.findSegment(segmentId)
    if (!seg || seg.visible === visible) return
    seg.visible = visible
    this.overlayRevision += 1
    this.capturePinnedRecoverySnapshot()
    this.budgetManager.syncPassiveUsage(this.measureResourceUsage())
    this.renderOverlays()
    this.emit()
  }

  setSegmentColor(
    segmentId: string,
    rgb: readonly [number, number, number],
  ): void {
    if (this.disposed) return
    const seg = this.findSegment(segmentId)
    if (!seg) return
    seg.colorRgb = [
      clampInt(rgb[0], 0, 255),
      clampInt(rgb[1], 0, 255),
      clampInt(rgb[2], 0, 255),
    ]
    this.overlayRevision += 1
    this.capturePinnedRecoverySnapshot()
    this.renderOverlays()
    this.emit()
  }

  setSegmentOpacity(segmentId: string, opacity: number): void {
    if (this.disposed || !Number.isFinite(opacity)) return
    const seg = this.findSegment(segmentId)
    if (!seg) return
    seg.opacity = clampFloat(opacity, 0, 1)
    this.overlayRevision += 1
    this.capturePinnedRecoverySnapshot()
    this.renderOverlays()
    this.emit()
  }

  setSelectedSegment(segmentId: string | null): void {
    if (this.disposed) return
    if (segmentId === null) {
      if (this.selectedSegmentId === null) return
      this.selectedSegmentId = null
      this.overlayRevision += 1
      this.capturePinnedRecoverySnapshot()
      this.renderOverlays()
      this.emit()
      return
    }
    const seg = this.findSegment(segmentId)
    if (!seg) return
    if (this.selectedSegmentId === seg.segmentId) return
    this.selectedSegmentId = seg.segmentId
    this.overlayRevision += 1
    this.capturePinnedRecoverySnapshot()
    this.renderOverlays()
    this.emit()
  }

  // --- Rendering & Synchronization ---

  private applyWindowLevelToViewports(): void {
    if (
      this.visibilityPaused ||
      this.contextLost ||
      !this.renderingEngine ||
      !this.grid ||
      !this.crosshairVoxel
    ) {
      if (this.visibilityPaused) this.renderDirtyWhileHidden = true
      return
    }
    const z = this.crosshairVoxel[2]
    const rescale = this.sliceRescale[z] ?? {
      rescaleSlope: 1,
      rescaleIntercept: 0,
    }
    const lowerCal = this.windowLevel - this.windowWidth / 2
    const upperCal = this.windowLevel + this.windowWidth / 2
    const rawA = (lowerCal - rescale.rescaleIntercept) / rescale.rescaleSlope
    const rawB = (upperCal - rescale.rescaleIntercept) / rescale.rescaleSlope
    const lowerRaw = Math.min(rawA, rawB)
    const upperRaw = Math.max(rawA, rawB)

    const viewportIds: string[] = []
    for (const plane of MPR_PLANES) {
      const binding = this.planeBindings.get(plane)!
      const vp = this.renderingEngine.getViewport(
        binding.viewportId,
      ) as Types.IVolumeViewport | undefined
      if (!vp) continue
      vp.setProperties({
        voiRange: { lower: lowerRaw, upper: upperRaw },
      })
      viewportIds.push(binding.viewportId)
    }
    if (viewportIds.length > 0) {
      this.renderingEngine.renderViewports(viewportIds)
    }
  }

  private syncCrosshairToViewports(): void {
    if (this.visibilityPaused) {
      this.renderDirtyWhileHidden = true
      return
    }
    if (this.contextLost || !this.dimensionsXYZ || !this.crosshairVoxel) return

    if (
      this.grid &&
      this.renderingEngine &&
      this.renderMode === "cornerstone-webgl2"
    ) {
      const worldLPS = voxelToWorldLPS(this.grid, this.crosshairVoxel)
      const viewportIds: string[] = []
      for (const plane of MPR_PLANES) {
        const binding = this.planeBindings.get(plane)!
        const vp = this.renderingEngine.getViewport(
          binding.viewportId,
        ) as Types.IVolumeViewport | undefined
        if (!vp) continue
        this.syncCornerstonePlaneCamera(binding, vp, worldLPS)
        viewportIds.push(binding.viewportId)
      }
      if (viewportIds.length > 0) {
        this.renderingEngine.renderViewports(viewportIds)
      }
      if (!this.orientationLabelsSyncedForVolume) {
        this.updateOrientationLabelsFromCornerstone()
        this.orientationLabelsSyncedForVolume = true
      }
    }

    this.renderAllPlanes()
  }

  private syncCornerstonePlaneCamera(
    binding: PlaneBinding,
    vp: Types.IVolumeViewport,
    worldLPS: Vec3,
  ): void {
    vp.jumpToWorld(worldLPS)
    const cam = vp.getCamera()
    const baseScale =
      binding.baseParallelScale ??
      (typeof cam.parallelScale === "number" && cam.parallelScale > 0
        ? cam.parallelScale
        : null)
    if (baseScale !== null) {
      binding.baseParallelScale = baseScale
      vp.setCamera({
        ...cam,
        parallelScale: baseScale / binding.zoom,
      })
    }

    const [panX, panY] = binding.pan
    if (panX !== 0 || panY !== 0) {
      const w = binding.csEl.clientWidth || 256
      const h = binding.csEl.clientHeight || 256
      const wCenter = vp.canvasToWorld([w / 2, h / 2])
      const wShifted = vp.canvasToWorld([w / 2 - panX, h / 2 - panY])
      const dx = wShifted[0] - wCenter[0]
      const dy = wShifted[1] - wCenter[1]
      const dz = wShifted[2] - wCenter[2]
      if (Number.isFinite(dx) && Number.isFinite(dy) && Number.isFinite(dz)) {
        const cam2 = vp.getCamera()
        if (cam2.focalPoint && cam2.position) {
          vp.setCamera({
            ...cam2,
            focalPoint: [
              cam2.focalPoint[0] + dx,
              cam2.focalPoint[1] + dy,
              cam2.focalPoint[2] + dz,
            ],
            position: [
              cam2.position[0] + dx,
              cam2.position[1] + dy,
              cam2.position[2] + dz,
            ],
          })
        }
      }
    }
  }

  private updateOrientationLabelsFromCornerstone(): void {
    if (!this.renderingEngine) return
    for (const plane of MPR_PLANES) {
      const binding = this.planeBindings.get(plane)!
      const vp = this.renderingEngine.getViewport(
        binding.viewportId,
      ) as Types.IVolumeViewport | undefined
      if (!vp) continue
      const w = binding.csEl.clientWidth || 256
      const h = binding.csEl.clientHeight || 256
      const topW = vp.canvasToWorld([w * 0.5, 0])
      const botW = vp.canvasToWorld([w * 0.5, h])
      const leftW = vp.canvasToWorld([0, h * 0.5])
      const rightW = vp.canvasToWorld([w, h * 0.5])

      const upVec: Vec3 = [
        topW[0] - botW[0],
        topW[1] - botW[1],
        topW[2] - botW[2],
      ]
      const rightVec: Vec3 = [
        rightW[0] - leftW[0],
        rightW[1] - leftW[1],
        rightW[2] - leftW[2],
      ]
      this.orientationLabels[plane] = {
        top: lpsDirectionToAnatomicalLabel(upVec),
        bottom: lpsDirectionToAnatomicalLabel([
          -upVec[0],
          -upVec[1],
          -upVec[2],
        ]),
        right: lpsDirectionToAnatomicalLabel(rightVec),
        left: lpsDirectionToAnatomicalLabel([
          -rightVec[0],
          -rightVec[1],
          -rightVec[2],
        ]),
      }
    }
  }

  private renderAllPlanes(): void {
    if (this.disposed) return
    if (this.visibilityPaused) {
      this.renderDirtyWhileHidden = true
      return
    }
    if (!this.contextLost && this.renderMode !== "cornerstone-webgl2") {
      for (const plane of MPR_PLANES) {
        if (this.isPlaneActive(plane) || plane === "axial") {
          this.paintStagePlane(plane)
        }
      }
    }
    this.renderOverlays()
  }

  /**
   * Paint real full-resolution windowed pixels for a plane onto its 2D stage canvas
   * (used for Stage 1 immediate axial first frame, 2D-only mode, Canvas2D fallback,
   * and Step-4 `local-fullres-reslice` degraded rendering).
   */
  private paintStagePlane(plane: MprPlane): boolean {
    if (!this.dimensionsXYZ || !this.crosshairVoxel) {
      return false
    }
    const binding = this.planeBindings.get(plane)
    if (!binding) return false

    const [nx, ny, nz] = this.dimensionsXYZ
    const [vx, vy, vz] = this.crosshairVoxel

    const axialBuf = plane === "axial" ? this.getAxialSliceBuffer(vz) : null
    if (plane === "axial" && !axialBuf) {
      return false
    }
    if (plane !== "axial") {
      if (!this.sharedVolumeData) return false
      if (this.geometryCapability === "2d-only") return false
      if (this.hydratedSliceCount + this.missingSliceIndices.size < nz) {
        return false
      }
    }

    const sliceW = plane === "sagittal" ? ny : nx
    const sliceH = plane === "axial" ? ny : nz
    const rgbaLen = sliceW * sliceH * 4

    const canvas = binding.stageCanvas
    canvas.style.display = "block"
    const dispW = Math.max(sliceW, Math.round(binding.hostEl.clientWidth || sliceW))
    const dispH = Math.max(sliceH, Math.round(binding.hostEl.clientHeight || sliceH))
    if (canvas.width !== dispW || canvas.height !== dispH) {
      canvas.width = dispW
      canvas.height = dispH
    }
    const ctx = canvas.getContext("2d")
    if (ctx && typeof document !== "undefined") {
      if (
        !binding.stageOffCanvas ||
        binding.stageOffCanvas.width !== sliceW ||
        binding.stageOffCanvas.height !== sliceH
      ) {
        const off = binding.stageOffCanvas ?? document.createElement("canvas")
        off.width = sliceW
        off.height = sliceH
        binding.stageOffCanvas = off
        binding.stageOffCtx = off.getContext("2d")
        binding.stageImgData = binding.stageOffCtx
          ? binding.stageOffCtx.createImageData(sliceW, sliceH)
          : null
      }
    }

    // Reuse stageImgData.data directly when Canvas2D is available, or reuse a single
    // scratch Uint8ClampedArray in headless/happy-dom environments (zero per-frame allocs).
    let rgba: Uint8ClampedArray
    if (
      binding.stageImgData &&
      binding.stageImgData.width === sliceW &&
      binding.stageImgData.height === sliceH
    ) {
      rgba = binding.stageImgData.data
      binding.stageScratchRgba = null
    } else {
      if (!binding.stageScratchRgba || binding.stageScratchRgba.length !== rgbaLen) {
        binding.stageScratchRgba = new Uint8ClampedArray(rgbaLen)
      }
      rgba = binding.stageScratchRgba
    }

    const lowHu = this.windowLevel - this.windowWidth / 2
    const invSpan = 1 / Math.max(1e-6, this.windowWidth)

    if (plane === "axial" && axialBuf) {
      const rescale = this.sliceRescale[vz] ?? {
        rescaleSlope: 1,
        rescaleIntercept: 0,
      }
      const data = axialBuf.data
      const zBase = axialBuf.baseOffset
      for (let y = 0; y < ny; y += 1) {
        const rowBase = zBase + y * nx
        const pxRow = y * nx
        for (let x = 0; x < nx; x += 1) {
          const hu =
            data[rowBase + x] * rescale.rescaleSlope + rescale.rescaleIntercept
          const g = Math.round(
            clampFloat((hu - lowHu) * invSpan, 0, 1) * 255,
          )
          const p = (pxRow + x) * 4
          rgba[p] = g
          rgba[p + 1] = g
          rgba[p + 2] = g
          rgba[p + 3] = 255
        }
      }
    } else if (plane === "coronal") {
      const data = this.sharedVolumeData!
      for (let v = 0; v < nz; v += 1) {
        const z = nz - 1 - v
        const rescale = this.sliceRescale[z] ?? {
          rescaleSlope: 1,
          rescaleIntercept: 0,
        }
        const rowBase = (z * ny + vy) * nx
        const pxRow = v * nx
        for (let x = 0; x < nx; x += 1) {
          const hu =
            data[rowBase + x] * rescale.rescaleSlope + rescale.rescaleIntercept
          const g = Math.round(
            clampFloat((hu - lowHu) * invSpan, 0, 1) * 255,
          )
          const p = (pxRow + x) * 4
          rgba[p] = g
          rgba[p + 1] = g
          rgba[p + 2] = g
          rgba[p + 3] = 255
        }
      }
    } else {
      const data = this.sharedVolumeData!
      for (let v = 0; v < nz; v += 1) {
        const z = nz - 1 - v
        const rescale = this.sliceRescale[z] ?? {
          rescaleSlope: 1,
          rescaleIntercept: 0,
        }
        const zBase = z * ny * nx
        const pxRow = v * ny
        for (let y = 0; y < ny; y += 1) {
          const hu =
            data[zBase + y * nx + vx] * rescale.rescaleSlope +
            rescale.rescaleIntercept
          const g = Math.round(
            clampFloat((hu - lowHu) * invSpan, 0, 1) * 255,
          )
          const p = (pxRow + y) * 4
          rgba[p] = g
          rgba[p + 1] = g
          rgba[p + 2] = g
          rgba[p + 3] = 255
        }
      }
    }

    const prevRendered = this.lastRenderedStageRgba[plane]
    if (
      !prevRendered ||
      prevRendered.width !== sliceW ||
      prevRendered.height !== sliceH ||
      prevRendered.rgba !== rgba
    ) {
      this.lastRenderedStageRgba[plane] = { width: sliceW, height: sliceH, rgba }
    }

    if (ctx && typeof document !== "undefined") {
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.fillStyle = "#06090f"
      ctx.fillRect(0, 0, dispW, dispH)

      const offCtx = binding.stageOffCtx
      const imgData = binding.stageImgData
      if (offCtx && imgData && binding.stageOffCanvas) {
        offCtx.putImageData(imgData, 0, 0)
        ctx.save()
        ctx.imageSmoothingEnabled = false
        ctx.translate(
          dispW / 2 + binding.pan[0],
          dispH / 2 + binding.pan[1],
        )
        ctx.scale(binding.zoom, binding.zoom)
        ctx.drawImage(binding.stageOffCanvas, -dispW / 2, -dispH / 2, dispW, dispH)
        ctx.restore()
      }
    }
    return true
  }

  private renderOverlays(): void {
    for (const plane of MPR_PLANES) {
      this.renderPlaneOverlay(plane)
    }
  }

  private renderPlaneOverlay(plane: MprPlane): void {
    const binding = this.planeBindings.get(plane)
    if (!binding) return

    const width = Math.max(128, Math.round(binding.hostEl.clientWidth || 320))
    const height = Math.max(128, Math.round(binding.hostEl.clientHeight || 320))

    if (
      binding.overlayCanvas.width !== width ||
      binding.overlayCanvas.height !== height
    ) {
      binding.overlayCanvas.width = width
      binding.overlayCanvas.height = height
    }

    const ctx = binding.overlayCanvas.getContext("2d")
    if (!ctx) return
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, width, height)

    if (this.disposed) return

    if (this.contextLost) {
      ctx.fillStyle = "rgba(40, 10, 14, 0.88)"
      ctx.fillRect(0, 0, width, height)
      ctx.fillStyle = "#ff9ba3"
      ctx.font = "bold 12px ui-monospace, SFMono-Regular, Menlo, monospace"
      ctx.textAlign = "center"
      ctx.fillText(
        "WEBGL CONTEXT LOST — Recovering from pinned revision...",
        width / 2,
        height / 2,
      )
      return
    }

    if (!this.dimensionsXYZ || !this.crosshairVoxel) return

    const [nx, ny, nz] = this.dimensionsXYZ
    const [vx, vy, vz] = this.crosshairVoxel
    const active = this.isPlaneActive(plane)
    const labels = this.orientationLabels[plane]

    if (!active) {
      ctx.fillStyle =
        this.geometryCapability === "2d-only"
          ? "#ffb86c"
          : "rgba(150, 174, 200, 0.85)"
      ctx.font = "12px ui-monospace, SFMono-Regular, Menlo, monospace"
      ctx.textAlign = "center"
      const inactiveLabel =
        this.geometryCapability === "2d-only"
          ? `${plane.toUpperCase()} · 2D Only — 3D Quantitative Disabled`
          : this.volumeBackingStage === "axial-bounded" &&
              this.stage !== "hydrating-mpr"
            ? `${plane.toUpperCase()} · MPR paused (axial-bounded)`
            : `${plane.toUpperCase()} · Hydrating shared volume (${this.hydratedSliceCount}/${nz})...`
      ctx.fillText(inactiveLabel, width / 2, height / 2)
      return
    }

    const sliceW = plane === "sagittal" ? ny : nx
    const sliceH = plane === "axial" ? ny : nz

    let p00: [number, number]
    let p10: [number, number]
    let p01: [number, number]
    let crosshairCanvas: [number, number]

    if (
      this.grid &&
      this.renderingEngine &&
      this.renderMode === "cornerstone-webgl2"
    ) {
      const worldLPS = voxelToWorldLPS(this.grid, this.crosshairVoxel)
      const vp = this.renderingEngine.getViewport(
        binding.viewportId,
      ) as Types.IVolumeViewport | undefined
      if (!vp) return
      let c00V: Vec3
      let c10V: Vec3
      let c01V: Vec3
      if (plane === "axial") {
        c00V = [-0.5, -0.5, vz]
        c10V = [nx - 0.5, -0.5, vz]
        c01V = [-0.5, ny - 0.5, vz]
      } else if (plane === "coronal") {
        c00V = [-0.5, vy, nz - 0.5]
        c10V = [nx - 0.5, vy, nz - 0.5]
        c01V = [-0.5, vy, -0.5]
      } else {
        c00V = [vx, -0.5, nz - 0.5]
        c10V = [vx, ny - 0.5, nz - 0.5]
        c01V = [vx, -0.5, -0.5]
      }
      p00 = vp.worldToCanvas(voxelToWorldLPS(this.grid, c00V))
      p10 = vp.worldToCanvas(voxelToWorldLPS(this.grid, c10V))
      p01 = vp.worldToCanvas(voxelToWorldLPS(this.grid, c01V))
      crosshairCanvas = vp.worldToCanvas(worldLPS)
    } else {
      const mapPt = (nxNorm: number, nyNorm: number): [number, number] => [
        width / 2 + binding.pan[0] + (nxNorm - 0.5) * width * binding.zoom,
        height / 2 + binding.pan[1] + (nyNorm - 0.5) * height * binding.zoom,
      ]
      p00 = mapPt(0, 0)
      p10 = mapPt(1, 0)
      p01 = mapPt(0, 1)
      const u = plane === "sagittal" ? vy : vx
      const v = plane === "axial" ? vy : nz - 1 - vz
      crosshairCanvas = mapPt((u + 0.5) / sliceW, (v + 0.5) / sliceH)
    }

    // Draw independent overlapping segment masks
    const visibleSegments = this.segments
      .filter((s) => s.visible && s.opacity > 0.01)
      .sort((a, b) => {
        if (a.segmentId === this.selectedSegmentId) return 1
        if (b.segmentId === this.selectedSegmentId) return -1
        return a.segmentNumber - b.segmentNumber
      })

    if (visibleSegments.length > 0 && typeof document !== "undefined") {
      const planeSliceIdx =
        plane === "axial" ? vz : plane === "coronal" ? vy : vx
      const maskCacheKey = `${this.overlayRevision}:${plane}:${planeSliceIdx}:${sliceW}x${sliceH}`

      if (
        !binding.maskCanvas ||
        binding.maskCanvas.width !== sliceW ||
        binding.maskCanvas.height !== sliceH
      ) {
        const maskCanvas = binding.maskCanvas ?? document.createElement("canvas")
        maskCanvas.width = sliceW
        maskCanvas.height = sliceH
        binding.maskCanvas = maskCanvas
        binding.maskCtx = maskCanvas.getContext("2d")
        binding.maskImgData = binding.maskCtx
          ? binding.maskCtx.createImageData(sliceW, sliceH)
          : null
        binding.maskRgba32 = binding.maskImgData
          ? new Uint32Array(
              binding.maskImgData.data.buffer,
              binding.maskImgData.data.byteOffset,
              sliceW * sliceH,
            )
          : null
        binding.maskCacheKey = null
      }

      const mCtx = binding.maskCtx
      const imgData = binding.maskImgData
      const rgba32 = binding.maskRgba32
      if (mCtx && imgData && rgba32) {
        if (binding.maskCacheKey !== maskCacheKey) {
          rgba32.fill(0)
          const rgba = imgData.data

          for (const seg of visibleSegments) {
            const [r, g, b] = seg.colorRgb
            const a = clampFloat(seg.opacity, 0, 1)
            const isSelected = seg.segmentId === this.selectedSegmentId
            const vm = seg.volumeMask

            if (vm) {
              const [ox, oy, oz] = vm.originIjk
              const [dx, dy, dz] = vm.dimensionsXYZ
              if (dx <= 0 || dy <= 0 || dz <= 0) continue
              const maskData = vm.maskData
              const strideZ = dx * dy

              if (plane === "axial") {
                if (vz < oz || vz >= oz + dz) continue
                const zOff = (vz - oz) * strideZ
                const yStart = Math.max(0, oy)
                const yEnd = Math.min(ny, oy + dy)
                const xStart = Math.max(0, ox)
                const xEnd = Math.min(nx, ox + dx)
                for (let y = yStart; y < yEnd; y += 1) {
                  const ly = y - oy
                  const mRow = zOff + ly * dx
                  const pxRow = y * nx
                  for (let x = xStart; x < xEnd; x += 1) {
                    const lx = x - ox
                    if (maskData[mRow + lx] > 0) {
                      const isEdge =
                        isSelected &&
                        (lx === 0 ||
                          lx === dx - 1 ||
                          ly === 0 ||
                          ly === dy - 1 ||
                          maskData[mRow + lx - 1] === 0 ||
                          maskData[mRow + lx + 1] === 0 ||
                          maskData[mRow - dx + lx] === 0 ||
                          maskData[mRow + dx + lx] === 0)
                      if (isEdge) {
                        blendRgbaPixel(rgba, pxRow + x, 255, 255, 255, 0.95)
                      } else {
                        blendRgbaPixel(rgba, pxRow + x, r, g, b, a)
                      }
                    }
                  }
                }
              } else if (plane === "coronal") {
                if (vy < oy || vy >= oy + dy) continue
                const yOff = (vy - oy) * dx
                const zStart = Math.max(0, oz)
                const zEnd = Math.min(nz, oz + dz)
                const xStart = Math.max(0, ox)
                const xEnd = Math.min(nx, ox + dx)
                for (let z = zStart; z < zEnd; z += 1) {
                  const lz = z - oz
                  const mRow = lz * strideZ + yOff
                  const pxRow = (nz - 1 - z) * nx
                  for (let x = xStart; x < xEnd; x += 1) {
                    const lx = x - ox
                    if (maskData[mRow + lx] > 0) {
                      const isEdge =
                        isSelected &&
                        (lx === 0 ||
                          lx === dx - 1 ||
                          lz === 0 ||
                          lz === dz - 1 ||
                          maskData[mRow + lx - 1] === 0 ||
                          maskData[mRow + lx + 1] === 0 ||
                          maskData[mRow - strideZ + lx] === 0 ||
                          maskData[mRow + strideZ + lx] === 0)
                      if (isEdge) {
                        blendRgbaPixel(rgba, pxRow + x, 255, 255, 255, 0.95)
                      } else {
                        blendRgbaPixel(rgba, pxRow + x, r, g, b, a)
                      }
                    }
                  }
                }
              } else {
                if (vx < ox || vx >= ox + dx) continue
                const lx = vx - ox
                const zStart = Math.max(0, oz)
                const zEnd = Math.min(nz, oz + dz)
                const yStart = Math.max(0, oy)
                const yEnd = Math.min(ny, oy + dy)
                for (let z = zStart; z < zEnd; z += 1) {
                  const lz = z - oz
                  const zOff = lz * strideZ + lx
                  const pxRow = (nz - 1 - z) * ny
                  for (let y = yStart; y < yEnd; y += 1) {
                    const ly = y - oy
                    const idx = zOff + ly * dx
                    if (maskData[idx] > 0) {
                      const isEdge =
                        isSelected &&
                        (ly === 0 ||
                          ly === dy - 1 ||
                          lz === 0 ||
                          lz === dz - 1 ||
                          maskData[idx - dx] === 0 ||
                          maskData[idx + dx] === 0 ||
                          maskData[idx - strideZ] === 0 ||
                          maskData[idx + strideZ] === 0)
                      if (isEdge) {
                        blendRgbaPixel(rgba, pxRow + y, 255, 255, 255, 0.95)
                      } else {
                        blendRgbaPixel(rgba, pxRow + y, r, g, b, a)
                      }
                    }
                  }
                }
              }
            } else if (seg.axialSliceMasks.size > 0) {
              if (plane === "axial") {
                const sliceMask = seg.axialSliceMasks.get(vz)
                if (!sliceMask) continue
                for (let y = 0; y < ny; y += 1) {
                  const pxRow = y * nx
                  for (let x = 0; x < nx; x += 1) {
                    if (sliceMask[pxRow + x] > 0) {
                      const isEdge =
                        isSelected &&
                        (x === 0 ||
                          x === nx - 1 ||
                          y === 0 ||
                          y === ny - 1 ||
                          sliceMask[pxRow + x - 1] === 0 ||
                          sliceMask[pxRow + x + 1] === 0 ||
                          sliceMask[pxRow - nx + x] === 0 ||
                          sliceMask[pxRow + nx + x] === 0)
                      if (isEdge) {
                        blendRgbaPixel(rgba, pxRow + x, 255, 255, 255, 0.95)
                      } else {
                        blendRgbaPixel(rgba, pxRow + x, r, g, b, a)
                      }
                    }
                  }
                }
              } else if (plane === "coronal") {
                for (const [z, sliceMask] of seg.axialSliceMasks.entries()) {
                  if (z < 0 || z >= nz) continue
                  const sRow = vy * nx
                  const pxRow = (nz - 1 - z) * nx
                  for (let x = 0; x < nx; x += 1) {
                    if (sliceMask[sRow + x] > 0) {
                      const isEdge =
                        isSelected &&
                        (!sampleSegmentAtVoxel(seg, nx, x - 1, vy, z) ||
                          !sampleSegmentAtVoxel(seg, nx, x + 1, vy, z) ||
                          !sampleSegmentAtVoxel(seg, nx, x, vy, z - 1) ||
                          !sampleSegmentAtVoxel(seg, nx, x, vy, z + 1))
                      if (isEdge) {
                        blendRgbaPixel(rgba, pxRow + x, 255, 255, 255, 0.95)
                      } else {
                        blendRgbaPixel(rgba, pxRow + x, r, g, b, a)
                      }
                    }
                  }
                }
              } else {
                for (const [z, sliceMask] of seg.axialSliceMasks.entries()) {
                  if (z < 0 || z >= nz) continue
                  const pxRow = (nz - 1 - z) * ny
                  for (let y = 0; y < ny; y += 1) {
                    if (sliceMask[y * nx + vx] > 0) {
                      const isEdge =
                        isSelected &&
                        (!sampleSegmentAtVoxel(seg, nx, vx, y - 1, z) ||
                          !sampleSegmentAtVoxel(seg, nx, vx, y + 1, z) ||
                          !sampleSegmentAtVoxel(seg, nx, vx, y, z - 1) ||
                          !sampleSegmentAtVoxel(seg, nx, vx, y, z + 1))
                      if (isEdge) {
                        blendRgbaPixel(rgba, pxRow + y, 255, 255, 255, 0.95)
                      } else {
                        blendRgbaPixel(rgba, pxRow + y, r, g, b, a)
                      }
                    }
                  }
                }
              }
            }
          }

          mCtx.putImageData(imgData, 0, 0)
          binding.maskCacheKey = maskCacheKey
        }

        ctx.save()
        ctx.imageSmoothingEnabled = false
        ctx.setTransform(
          (p10[0] - p00[0]) / sliceW,
          (p10[1] - p00[1]) / sliceW,
          (p01[0] - p00[0]) / sliceH,
          (p01[1] - p00[1]) / sliceH,
          p00[0],
          p00[1],
        )
        ctx.drawImage(binding.maskCanvas, 0, 0)
        ctx.restore()
      }
    }

    // Draw linked crosshair
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    const [cx, cy] = crosshairCanvas
    ctx.strokeStyle = "rgba(89, 250, 188, 0.88)"
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(cx, 0)
    ctx.lineTo(cx, Math.max(0, cy - 8))
    ctx.moveTo(cx, Math.min(height, cy + 8))
    ctx.lineTo(cx, height)
    ctx.moveTo(0, cy)
    ctx.lineTo(Math.max(0, cx - 8), cy)
    ctx.moveTo(Math.min(width, cx + 8), cy)
    ctx.lineTo(width, cy)
    ctx.stroke()

    // Draw Preview & Core-committed distance measurements on overlayCanvas in Canvas2D fallback mode
    if (this.grid && this.renderMode !== "cornerstone-webgl2") {
      const worldToOverlayPx = (worldPt: Vec3): [number, number] => {
        const vox = worldLPSToVoxel(this.grid!, worldPt)
        const u = plane === "sagittal" ? vox[1] : vox[0]
        const v = plane === "axial" ? vox[1] : nz - 1 - vox[2]
        return [
          width / 2 + binding.pan[0] + ((u + 0.5) / sliceW - 0.5) * width * binding.zoom,
          height / 2 + binding.pan[1] + ((v + 0.5) / sliceH - 0.5) * height * binding.zoom,
        ]
      }
      for (const meas of this.distanceTool.getMeasurements()) {
        const [ax, ay] = worldToOverlayPx(meas.pointALps)
        const [bx, by] = worldToOverlayPx(meas.pointBLps)
        const isCommitted = meas.status === "committed"
        ctx.save()
        ctx.strokeStyle = isCommitted ? "#34d399" : "#f59e0b"
        ctx.fillStyle = isCommitted ? "#34d399" : "#f59e0b"
        ctx.lineWidth = 2
        ctx.setLineDash(isCommitted ? [] : [6, 4])
        ctx.beginPath()
        ctx.moveTo(ax, ay)
        ctx.lineTo(bx, by)
        ctx.stroke()
        ctx.setLineDash([])
        for (const [px, py] of [
          [ax, ay],
          [bx, by],
        ] as const) {
          ctx.beginPath()
          ctx.arc(px, py, 3.5, 0, Math.PI * 2)
          ctx.fill()
        }
        const tag =
          isCommitted && meas.measurementRef
            ? `Core [${meas.measurementRef.id}@${meas.measurementRef.revision}]`
            : "Preview"
        ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace"
        ctx.textAlign = "left"
        ctx.fillText(
          `${tag} ${meas.distanceMm.toFixed(2)} ${meas.unit}`,
          (ax + bx) / 2 + 6,
          (ay + by) / 2 - 6,
        )
        ctx.restore()
      }
      const pendingA = this.distanceTool.getPendingFallbackStartLPS()
      if (pendingA) {
        const [ax, ay] = worldToOverlayPx(pendingA)
        ctx.save()
        ctx.fillStyle = "#f59e0b"
        ctx.beginPath()
        ctx.arc(ax, ay, 4, 0, Math.PI * 2)
        ctx.fill()
        ctx.restore()
      }
    }

    // Orientation markers
    ctx.fillStyle = "#ffe596"
    ctx.font = "bold 12px ui-monospace, SFMono-Regular, Menlo, monospace"
    ctx.textAlign = "center"
    ctx.fillText(labels.top, width / 2, 16)
    ctx.fillText(labels.bottom, width / 2, height - 8)
    ctx.textAlign = "left"
    ctx.fillText(labels.left, 8, height / 2 + 4)
    ctx.textAlign = "right"
    ctx.fillText(labels.right, width - 8, height / 2 + 4)

    // Plane header, slice index, and interactive badge
    ctx.textAlign = "left"
    ctx.fillStyle = "rgba(220, 236, 248, 0.94)"
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace"
    const sliceText =
      plane === "axial"
        ? `AXIAL Z=${vz}/${nz - 1}`
        : plane === "coronal"
          ? `CORONAL Y=${vy}/${ny - 1}`
          : `SAGITTAL X=${vx}/${nx - 1}`
    ctx.fillText(sliceText, 10, 16)

    ctx.textAlign = "right"
    ctx.fillStyle = this.interactive ? "#79e6b2" : "#9cb0c8"
    ctx.fillText(
      `${this.interactive ? "INTERACTIVE" : "LOADING"} ${binding.zoom.toFixed(2)}x`,
      width - 10,
      16,
    )

    // Explicit bottom status badges for 2D-only, degraded frame quality, or local-fullres-reslice
    let badgeY = height - 26
    const strategy = this.budgetManager.getRenderStrategy()
    if (this.geometryCapability === "2d-only") {
      ctx.textAlign = "left"
      ctx.fillStyle = "#ffb86c"
      ctx.fillText("2D Only — 3D Quantitative Disabled", 10, badgeY)
      badgeY -= 14
    } else if (strategy === "local-fullres-reslice") {
      ctx.textAlign = "left"
      ctx.fillStyle = "#ffd166"
      const unitLabel = this.volumeIntensityUnit ?? "intensity"
      ctx.fillText(
        `DEGRADED L${this.budgetManager.getDegradationLevel()}: local-fullres-reslice (exact LPS/${unitLabel})`,
        10,
        badgeY,
      )
      badgeY -= 14
    }
    if (this.frameQuality !== "verified-lossless") {
      ctx.textAlign = "left"
      ctx.fillStyle = "#ff9ba3"
      ctx.fillText(frameQualityLabel(this.frameQuality), 10, badgeY)
    }
  }

  resize(): void {
    if (this.disposed || this.visibilityPaused) return
    if (this.renderingEngine && this.renderMode === "cornerstone-webgl2") {
      this.renderingEngine.resize(true, false)
    }
    this.renderAllPlanes()
  }

  // --- Inspection & Verification Probes ---

  getCanvasPixelRgba(
    plane: MprPlane,
    x: number,
    y: number,
  ): [number, number, number, number] | null {
    const rendered = this.lastRenderedStageRgba[plane]
    if (!rendered) return null
    if (x < 0 || x >= rendered.width || y < 0 || y >= rendered.height) {
      return null
    }
    const p = (y * rendered.width + x) * 4
    return [
      rendered.rgba[p],
      rendered.rgba[p + 1],
      rendered.rgba[p + 2],
      rendered.rgba[p + 3],
    ]
  }

  probePlaneLandmarks(): Record<MprPlane, PlaneLandmarkProbe> {
    const renderStrategy = this.budgetManager.getRenderStrategy()
    const buildEmpty = (plane: MprPlane): PlaneLandmarkProbe => ({
      plane,
      active: false,
      sliceIndex: 0,
      sliceCount: 0,
      voxelXYZ: null,
      worldLPS: null,
      rawValue: null,
      calibratedValue: null,
      intensityUnit: this.volumeIntensityUnit,
      hu: null,
      hitSegmentIds: [],
      orientationLabels: { ...this.orientationLabels[plane] },
      canvasPoint: null,
      worldFromCanvasLPS: null,
      roundtripErrorMm: null,
      renderStrategy,
    })

    const out: Record<MprPlane, PlaneLandmarkProbe> = {
      axial: buildEmpty("axial"),
      coronal: buildEmpty("coronal"),
      sagittal: buildEmpty("sagittal"),
    }
    if (!this.dimensionsXYZ || !this.crosshairVoxel) {
      return out
    }

    const [nx, ny, nz] = this.dimensionsXYZ
    const [vx, vy, vz] = this.crosshairVoxel
    const worldLPS = this.grid
      ? voxelToWorldLPS(this.grid, [vx, vy, vz])
      : null
    const rawValue = this.readRawVoxelValue(vx, vy, vz)
    const rescale = this.sliceRescale[vz] ?? {
      rescaleSlope: 1,
      rescaleIntercept: 0,
    }
    const calibratedValue =
      rawValue !== null
        ? normalizeZero(rawValue * rescale.rescaleSlope + rescale.rescaleIntercept)
        : null
    const hu = this.volumeIntensityUnit === "HU" ? calibratedValue : null

    const hitSegmentIds = this.segments
      .filter((s) => sampleSegmentAtVoxel(s, nx, vx, vy, vz))
      .map((s) => s.segmentId)

    for (const plane of MPR_PLANES) {
      const binding = this.planeBindings.get(plane)!
      const active = this.isPlaneActive(plane)
      const sliceIndex = plane === "axial" ? vz : plane === "coronal" ? vy : vx
      const sliceCount = plane === "axial" ? nz : plane === "coronal" ? ny : nx

      let canvasPoint: [number, number] | null = null
      let worldFromCanvasLPS: Vec3 | null = null
      let roundtripErrorMm: number | null = null

      if (active) {
        if (
          worldLPS &&
          this.renderingEngine &&
          this.renderMode === "cornerstone-webgl2"
        ) {
          const vp = this.renderingEngine.getViewport(
            binding.viewportId,
          ) as Types.IVolumeViewport | undefined
          if (vp) {
            const cPt = vp.worldToCanvas(worldLPS)
            const rt = vp.canvasToWorld(cPt)
            canvasPoint = [cPt[0], cPt[1]]
            worldFromCanvasLPS = [rt[0], rt[1], rt[2]]
            roundtripErrorMm = Math.hypot(
              rt[0] - worldLPS[0],
              rt[1] - worldLPS[1],
              rt[2] - worldLPS[2],
            )
          }
        } else {
          const [w, h] = this.getCanvasLogicalSize(binding)
          const sliceW = plane === "sagittal" ? ny : nx
          const sliceH = plane === "axial" ? ny : nz
          const u = plane === "sagittal" ? vy : vx
          const v = plane === "axial" ? vy : nz - 1 - vz
          canvasPoint = [
            widthPoint(w, binding.pan[0], binding.zoom, (u + 0.5) / sliceW),
            widthPoint(h, binding.pan[1], binding.zoom, (v + 0.5) / sliceH),
          ]
          if (worldLPS) {
            const rt = this.canvasPointToWorldLPS(
              binding,
              canvasPoint[0],
              canvasPoint[1],
            )
            worldFromCanvasLPS = rt ? [rt[0], rt[1], rt[2]] : null
            roundtripErrorMm = rt
              ? Math.hypot(
                  rt[0] - worldLPS[0],
                  rt[1] - worldLPS[1],
                  rt[2] - worldLPS[2],
                )
              : null
          }
        }
      }

      out[plane] = {
        plane,
        active,
        sliceIndex,
        sliceCount,
        voxelXYZ: [vx, vy, vz],
        worldLPS: worldLPS ? [...worldLPS] : null,
        rawValue,
        calibratedValue,
        intensityUnit: this.volumeIntensityUnit,
        hu,
        hitSegmentIds: [...hitSegmentIds],
        orientationLabels: { ...this.orientationLabels[plane] },
        canvasPoint,
        worldFromCanvasLPS,
        roundtripErrorMm,
        renderStrategy,
      }
    }

    return out
  }

  getDataIntegrityDigest(): VolumeDataIntegritySummary {
    return {
      ctLength: this.sharedVolumeData?.length ?? 0,
      ctSampleChecksum: this.sharedVolumeData
        ? computeChecksumForArray(this.sharedVolumeData)
        : 0,
      segments: this.segments.map((s) => ({
        segmentId: s.segmentId,
        segmentNumber: s.segmentNumber,
        label: s.label,
        voxelCount: s.voxelCount,
        volumeMm3: s.volumeMm3,
        maskChecksum: s.volumeMask
          ? computeChecksumForArray(s.volumeMask.maskData)
          : 0,
      })),
    }
  }

  private countActiveListeners(): number {
    if (this.disposed) {
      // Report live Cornerstone tool listeners honestly even post-dispose so leaks fail assertions.
      return this.distanceTool.getActiveListenerCount()
    }
    let count = this.listeners.size
    if (this.documentVisibilityListenerAttached) count += 1
    if (this.hostAbortListenerAttached) count += 1
    for (const binding of this.planeBindings.values()) {
      if (!binding.listenerAbort.signal.aborted) count += 1
    }
    count += this.attachedWebglCanvases.length + this.pendingContextRestoreCount
    count += this.distanceTool.getActiveListenerCount()
    return count
  }

  getTelemetrySnapshot(): ViewerTelemetry {
    const csVolumes = cache.getVolumes()
    const csCacheBytes = cache.getCacheSize()
    let csGpuBytes = 0
    try {
      csGpuBytes = getGpuMemoryTotal()
    } catch {
      csGpuBytes = 0
    }

    const sharedVolumeCount =
      !this.disposed && this.sharedVolumeData !== null ? 1 : 0
    const cornerstoneCachedVolumeCount = csVolumes.length
    const cachedVolumeCount =
      this.renderMode === "cornerstone-webgl2"
        ? cornerstoneCachedVolumeCount
        : sharedVolumeCount

    const sharedVolumeBytes =
      !this.disposed && this.sharedVolumeData
        ? this.sharedVolumeData.byteLength
        : 0
    const maskBufferBytes = this.computeMaskBufferBytes()
    const stagingArrayBytes = this.computeStagingArrayBytes()

    const budgetSnap = this.disposed
      ? this.budgetManager.snapshot()
      : this.budgetManager.syncPassiveUsage(this.measureResourceUsage())

    const activeViewportCount =
      this.disposed || this.contextLost
        ? 0
        : this.stage === "mpr-ready" && this.geometryCapability !== "2d-only"
          ? this.layout === "axial"
            ? 1
            : 3
          : this.interactive
            ? 1
            : 0

    return {
      renderMode: this.renderMode,
      renderStrategy: budgetSnap.renderStrategy,
      volumeBackingMode: this.activeVolumeBackingMode,
      volumeBackingStage: this.disposed ? "unloaded" : this.volumeBackingStage,
      cachedVolumeCount,
      cornerstoneCachedVolumeCount,
      sharedVolumeCount,
      cornerstoneCacheBytes: csCacheBytes,
      cornerstoneGpuMemoryBytes: csGpuBytes,
      imageCacheBytes: budgetSnap.imageCacheBytes,
      extraArrayBytes: budgetSnap.extraArrayBytes,
      gpuTextureBytes: budgetSnap.gpuTextureBytes,
      previewMeshBytes: budgetSnap.previewMeshBytes,
      previewMeshLod: budgetSnap.previewMeshLod,
      sharedVolumeBytes,
      maskBufferBytes,
      stagingArrayBytes,
      totalCpuBufferBytes: budgetSnap.imageCacheBytes + budgetSnap.extraArrayBytes,
      promotedFromBoundedCount: this.promotedFromBoundedCount,
      reusedCachedSlicesOnPromotion: this.disposed
        ? 0
        : this.reusedCachedSlicesOnPromotion,
      pinnedResourceCount: budgetSnap.pinnedResourceCount,
      unpinnedResourceCount: budgetSnap.unpinnedResourceCount,
      evictedUnpinnedCount: budgetSnap.evictedUnpinnedCount,
      degradationLevel: budgetSnap.degradationLevel,
      degradationReasons: budgetSnap.degradationReasons,
      prefetchPaused: budgetSnap.prefetchPaused,
      budgetLimits: budgetSnap.budgetLimits,
      cpuTotalBytes: budgetSnap.cpuTotalBytes,
      cpuUtilizationRatio: budgetSnap.cpuUtilizationRatio,
      gpuUtilizationRatio: budgetSnap.gpuUtilizationRatio,
      activeViewportCount,
      activeListenerCount: this.countActiveListeners(),
      activeToolAnnotationCount: this.distanceTool.getActiveAnnotationCount(),
      activeToolGroupCount: this.distanceTool.getActiveToolGroupCount(),
      contextLossCount: this.contextLossCount,
      contextRecoveryCount: this.contextRecoveryCount,
      hydratedSliceCount: this.getLoadedSliceCount(),
      totalSliceCount: this.dimensionsXYZ?.[2] ?? 0,
      reusedSliceCount: this.reusedSliceCount,
      jsHeapUsedBytes: readJsHeapUsedBytes(),
      driverLimits: { ...this.driverLimits },
      fetchMetrics: this.scheduler.getMetrics(),
    }
  }

  snapshot(): ViewerState {
    let crosshair: ViewerCrosshairState | null = null
    if (this.dimensionsXYZ && this.crosshairVoxel) {
      const [nx] = this.dimensionsXYZ
      const [vx, vy, vz] = this.crosshairVoxel
      const worldLPS = this.grid
        ? voxelToWorldLPS(this.grid, [vx, vy, vz])
        : null
      const rawValue = this.readRawVoxelValue(vx, vy, vz)
      const rescale = this.sliceRescale[vz] ?? {
        rescaleSlope: 1,
        rescaleIntercept: 0,
      }
      const calibratedValue =
        rawValue !== null
          ? normalizeZero(
              rawValue * rescale.rescaleSlope + rescale.rescaleIntercept,
            )
          : null
      const hu = this.volumeIntensityUnit === "HU" ? calibratedValue : null

      const hitSegments = this.segments
        .filter((seg) => sampleSegmentAtVoxel(seg, nx, vx, vy, vz))
        .map((seg) => ({
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
        }))

      crosshair = {
        voxelXYZ: [vx, vy, vz],
        worldLPS,
        rawValue,
        calibratedValue,
        intensityUnit: this.volumeIntensityUnit,
        hu,
        rescaleSlope: rescale.rescaleSlope,
        rescaleIntercept: rescale.rescaleIntercept,
        hitSegments,
      }
    }

    const [nx, ny, nz] = this.dimensionsXYZ ?? [0, 0, 0]
    const [vx, vy, vz] = this.crosshairVoxel ?? [0, 0, 0]

    const makePlaneStatus = (plane: MprPlane): PlaneSliceStatus => {
      const binding = this.planeBindings.get(plane)
      return {
        plane,
        active: this.isPlaneActive(plane),
        sliceIndex: plane === "axial" ? vz : plane === "coronal" ? vy : vx,
        sliceCount: plane === "axial" ? nz : plane === "coronal" ? ny : nx,
        orientationLabels: { ...this.orientationLabels[plane] },
        transform: {
          zoom: binding?.zoom ?? 1,
          pan: binding ? [binding.pan[0], binding.pan[1]] : [0, 0],
        },
      }
    }

    const segments: ViewerSegmentState[] = this.segments.map((seg) => ({
      segmentId: seg.segmentId,
      segmentNumber: seg.segmentNumber,
      label: seg.label,
      visible: seg.visible,
      opacity: seg.opacity,
      colorRgb: [...seg.colorRgb],
      selected: seg.segmentId === this.selectedSegmentId,
      voxelCount: seg.voxelCount,
      volumeMm3: seg.volumeMm3,
      volumeMl: seg.volumeMl,
      hitAtCrosshair:
        this.dimensionsXYZ && this.crosshairVoxel
          ? sampleSegmentAtVoxel(
              seg,
              this.dimensionsXYZ[0],
              this.crosshairVoxel[0],
              this.crosshairVoxel[1],
              this.crosshairVoxel[2],
            )
          : false,
      maskLoaded3D: seg.volumeMask !== null,
    }))

    return {
      stage: this.stage,
      layout: this.layout,
      interactionMode: this.distanceTool.getInteractionMode(),
      distanceMeasurements: this.distanceTool.getMeasurements(),
      interactive: this.interactive,
      mounted: !this.disposed,
      disposed: this.disposed,
      visibilityPaused: this.visibilityPaused,
      contextLost: this.contextLost,
      studySessionId: this.activeSession?.studySessionId ?? null,
      openGeneration: this.openGeneration,
      projectId: this.activeSession?.projectId ?? null,
      workspaceId: this.activeSession?.workspaceId ?? null,
      authSessionId: this.activeSession?.authSessionId ?? null,
      activeStudyPermissions: this.activeSession
        ? [...this.activeSession.permissions]
        : [],
      isolatedLateEventCount: this.isolatedLateEventCount,
      isolatedLateEvents: [...this.isolatedLateEvents],
      geometryCapability: this.geometryCapability,
      missingGeometryFields: [...this.missingGeometryFields],
      frameQuality: this.frameQuality,
      frameQualityReason: this.frameQualityReason,
      capabilities: this.computeCapabilities(),
      volumeRef: this.volumeRef ? { ...this.volumeRef } : null,
      volumeName: this.volumeName,
      modality: this.volumeModality,
      intensityUnit: this.volumeIntensityUnit,
      segmentationRef: this.segmentationRef ? { ...this.segmentationRef } : null,
      segmentationApprovedHead: this.segmentationApprovedHead
        ? { ...this.segmentationApprovedHead }
        : null,
      segmentationReferenceLabel: this.segmentationReferenceLabel,
      grid: this.grid,
      firstFrameCount: this.firstFrameCount,
      firstFrameMs: this.firstFrameMs,
      mprReadyMs: this.mprReadyMs,
      windowLevel: {
        presetId: this.windowPresetId,
        width: this.windowWidth,
        level: this.windowLevel,
      },
      crosshair,
      planes: {
        axial: makePlaneStatus("axial"),
        coronal: makePlaneStatus("coronal"),
        sagittal: makePlaneStatus("sagittal"),
      },
      segments,
      selectedSegmentId: this.selectedSegmentId,
      lastError: this.lastError ? { ...this.lastError } : null,
      telemetry: this.getTelemetrySnapshot(),
    }
  }

  // --- Resource Cleanup & Teardown ---

  private isStaleOrAborted(gen: number, signal: AbortSignal): boolean {
    return (
      this.disposed ||
      gen !== this.openGeneration ||
      signal.aborted ||
      this.lifecycleAbort.signal.aborted
    )
  }

  private cancelInFlightOpen(
    reason = "Volume open cancelled or superseded.",
  ): void {
    if (this.activeOpenAbort) {
      this.activeOpenAbort.abort()
      this.activeOpenAbort = null
    }
    this.scheduler.cancelAll()
    this.rejectCurrentMprReady(createAbortError(reason))
  }

  private releaseCornerstoneResources(options?: {
    readonly preserveMeasurements?: boolean
    readonly keepFallbackAnnotations?: boolean
  }): void {
    this.orientationLabelsSyncedForVolume = false
    this.detachWebglContextListeners()
    // Strict 5-step @cornerstonejs/tools teardown MUST execute BEFORE renderingEngine.destroy()
    if (options?.preserveMeasurements) {
      this.distanceTool.detachEngineForRebuild({
        keepFallbackAnnotations: options.keepFallbackAnnotations,
      })
    } else {
      this.distanceTool.teardown()
    }
    if (this.renderingEngine) {
      try {
        this.renderingEngine.destroy()
      } catch {
        // Best-effort cleanup during teardown
      }
      this.renderingEngine = null
    }
    if (this.activeVolumeId) {
      try {
        if (cache.getVolumeLoadObject(this.activeVolumeId)) {
          cache.removeVolumeLoadObject(this.activeVolumeId)
        }
      } catch {
        // Already evicted
      }
      this.activeVolumeId = null
    }
    for (const imageId of this.activeVolumeImageIds) {
      try {
        if (cache.isLoaded(imageId)) {
          cache.removeImageLoadObject(imageId, { force: true })
        }
      } catch {
        // Already evicted
      }
    }
    this.activeVolumeImageIds = []
  }

  private releasePlanePool(binding: PlaneBinding): void {
    if (binding.maskCanvas) {
      binding.maskCanvas.width = 0
      binding.maskCanvas.height = 0
      binding.maskCanvas = null
    }
    binding.maskCtx = null
    binding.maskImgData = null
    binding.maskRgba32 = null
    binding.maskCacheKey = null
    if (binding.stageOffCanvas) {
      binding.stageOffCanvas.width = 0
      binding.stageOffCanvas.height = 0
      binding.stageOffCanvas = null
    }
    binding.stageOffCtx = null
    binding.stageImgData = null
    binding.stageScratchRgba = null
  }

  private clearCanvasSurface(canvas: HTMLCanvasElement): void {
    if (canvas.width <= 0 || canvas.height <= 0) return
    try {
      const ctx = canvas.getContext("2d")
      ctx?.clearRect(0, 0, canvas.width, canvas.height)
    } catch {
      // Ignore in headless environments without a 2D canvas context
    }
  }

  private releaseActiveVolumeResources(): void {
    this.releaseCornerstoneResources()
    this.grid = null
    this.dimensionsXYZ = null
    this.sharedVolumeData = null
    this.hydratedSlices = null
    this.hydratedSliceCount = 0
    this.reusedSliceCount = 0
    this.volumeBackingStage = "unloaded"
    this.reusedCachedSlicesOnPromotion = 0
    this.sliceRescale = []
    this.segments = []
    this.selectedSegmentId = null
    this.pendingRecoverySegmentOverrides = null
    this.overlayRevision += 1
    this.orientationLabelsSyncedForVolume = false
    this.crosshairVoxel = null
    this.renderMode = "empty"
    this.lastRenderedStageRgba.axial = null
    this.lastRenderedStageRgba.coronal = null
    this.lastRenderedStageRgba.sagittal = null
    for (const binding of this.planeBindings.values()) {
      this.releasePlanePool(binding)
      this.clearCanvasSurface(binding.stageCanvas)
      this.clearCanvasSurface(binding.overlayCanvas)
    }
  }

  /**
   * Immediately closes the active study, aborts in-flight slice fetches/hydration,
   * clears slice caches & Cornerstone resources, and blanks viewport canvases while
   * keeping the controller mounted for a subsequent `open(...)`.
   */
  close(reason = "Viewer closed."): void {
    if (this.disposed) return
    this.openGeneration += 1
    this.clearPendingContextRestoreListeners()
    this.cancelInFlightOpen(reason)
    this.scheduler.reset({ clearCache: true })
    this.releaseActiveVolumeResources()
    this.budgetManager.resetForRelease()
    this.distanceTool.resetInteractionModeToCrosshair()
    this.activeSession = null
    this.volumeRef = null
    this.volumeName = null
    this.volumeModality = null
    this.volumeIntensityUnit = null
    this.segmentationRef = null
    this.segmentationApprovedHead = null
    this.segmentationReferenceLabel = null
    this.geometryCapability = null
    this.missingGeometryFields = []
    this.frameQuality = "verified-lossless"
    this.frameQualityReason = null
    this.loadedSourceFrameQuality = "verified-lossless"
    this.loadedSourceFrameQualityReason = null
    this.sourceFrameQuality = "verified-lossless"
    this.sourceFrameQualityReason = null
    this.spatialMappingStale = false
    this.spatialMappingStaleReason = null
    this.missingSliceIndices.clear()
    this.interactive = false
    this.contextLost = false
    this.stage = "idle"
    this.firstFrameEmittedForOpen = false
    this.firstFrameCount = 0
    this.firstFrameMs = null
    this.mprReadyMs = null
    this.lastError = null
    this.pinnedRecoveryTarget = null
    this.orientationLabels = {
      axial: { top: "", bottom: "", left: "", right: "" },
      coronal: { top: "", bottom: "", left: "", right: "" },
      sagittal: { top: "", bottom: "", left: "", right: "" },
    }
    this.emit()
  }

  destroy(): void {
    this.dispose()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.interactive = false
    this.contextLost = false
    this.visibilityPaused = false
    this.stage = "disposed"

    this.hostSignal?.removeEventListener("abort", this.onHostAbort)
    this.hostAbortListenerAttached = false
    this.documentVisibilityListenerAttached = false
    this.clearPendingContextRestoreListeners()
    this.cancelInFlightOpen("ViewerController disposed.")
    this.lifecycleAbort.abort()
    this.scheduler.dispose()
    this.releaseActiveVolumeResources()
    this.budgetManager.resetForRelease()
    this.activeSession = null
    this.defaultDataSource = null
    this.pinnedRecoveryTarget = null

    for (const binding of this.planeBindings.values()) {
      binding.listenerAbort.abort()
      binding.stageCanvas.width = 0
      binding.stageCanvas.height = 0
      binding.overlayCanvas.width = 0
      binding.overlayCanvas.height = 0
      binding.hostEl.replaceChildren()
    }
    this.container.replaceChildren()

    this.emit()
    this.listeners.clear()
  }
}

function widthPoint(
  size: number,
  pan: number,
  zoom: number,
  norm: number,
): number {
  return size / 2 + pan + (norm - 0.5) * size * zoom
}

export function mountViewer(options: MountViewerOptions): ViewerController {
  return new ViewerController(options)
}
