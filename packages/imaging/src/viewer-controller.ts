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
import { SliceFetchScheduler, isAbortLikeError } from "./slice-scheduler.js"
import {
  DEFAULT_WINDOW_LEVEL_PRESETS,
  type MprPlane,
  type PlaneOrientationLabels,
  type SliceRescaleEntry,
  type WebGL2DriverLimits,
} from "./types.js"
import type {
  FirstFrameEvent,
  MountViewerOptions,
  MprReadyEvent,
  OpenVolumeOptions,
  PlaneLandmarkProbe,
  PlaneSliceStatus,
  ViewerAxialSliceData,
  ViewerCrosshairState,
  ViewerDataSource,
  ViewerErrorEvent,
  ViewerLayout,
  ViewerLifecycleStage,
  ViewerMaskVolumeData,
  ViewerSegmentDescriptor,
  ViewerSegmentState,
  ViewerState,
  ViewerTelemetry,
  ViewerViewportAttachConfig,
  VolumeDataIntegritySummary,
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

const MIN_ZOOM = 0.25
const MAX_ZOOM = 16
const BATCH_SLICE_CHUNK_SIZE = 16
const MAX_CONCURRENT_SLICE_FETCHES = 4

type TypedVolumeArray = Int16Array | Uint16Array | Uint8Array | Float32Array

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
  const invA = 1 - alpha
  const prevA = rgba[p + 3] / 255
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
  grid: RegularGrid,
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
  const nx = grid.dimensionsXYZ[0]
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

/**
 * Pure-vanilla, zero-React embeddable medical image viewer controller.
 *
 * Lifecycle:
 *   1. Stage 1 (Reliable First Frame): Fetches ONLY the requested initial axial slice through
 *      the host-injected `ViewerDataSource`, validates geometry/bytes/pixels, paints real pixels
 *      on screen, marks `interactive = true`, and fires `onFirstFrame` strictly ONCE.
 *   2. Stage 2 (Progressive Shared-Volume 3-Plane MPR): Hydrates the single shared volume
 *      (reusing already-fetched slices without duplication), opens linked Axial/Coronal/Sagittal
 *      views on that exact same Cornerstone3D volume (`cornerstoneCachedVolumeCount === 1`), and
 *      fires `onMprReady` with independent `mprReadyMs` timing.
 */
export class ViewerController {
  private readonly instanceId: number
  private readonly renderingEngineId: string
  private readonly container: HTMLElement
  private readonly dataSource: ViewerDataSource
  private readonly hostSignal?: AbortSignal
  private readonly autoHydrateMpr: boolean
  private readonly prefetchRadius: number
  private readonly onFirstFrameCb?: (event: FirstFrameEvent) => void
  private readonly onMprReadyCb?: (event: MprReadyEvent) => void
  private readonly onErrorCb?: (error: ViewerErrorEvent) => void

  private readonly lifecycleAbort = new AbortController()
  private readonly scheduler = new SliceFetchScheduler<ViewerAxialSliceData>()
  private readonly listeners = new Set<(state: ViewerState) => void>()
  private readonly driverLimits: WebGL2DriverLimits
  private readonly rootEl: HTMLDivElement
  private readonly planeBindings = new Map<MprPlane, PlaneBinding>()

  private renderingEngine: RenderingEngine | null = null
  private activeVolumeId: string | null = null
  private activeVolumeImageIds: string[] = []
  private renderMode: "cornerstone-webgl2" | "canvas2d-fallback" | "empty" =
    "empty"

  private stage: ViewerLifecycleStage = "idle"
  private layout: ViewerLayout
  private interactive = false
  private disposed = false

  private openGeneration = 0
  private activeOpenAbort: AbortController | null = null
  private sliceJumpSequence = 0

  private volumeRef: ArtifactRef | null = null
  private volumeName: string | null = null
  private segmentationRef: ArtifactRef | null = null
  private segmentationApprovedHead: ArtifactRef | null = null
  private segmentationReferenceLabel: string | null = null
  private grid: RegularGrid | null = null
  private sharedVolumeData: TypedVolumeArray | null = null
  private hydratedSlices: Uint8Array | null = null
  private hydratedSliceCount = 0
  private reusedSliceCount = 0
  private sliceRescale: SliceRescaleEntry[] = []

  private segments: InternalSegment[] = []
  private selectedSegmentId: string | null = null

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
    this.dispose()
  }

  constructor(options: MountViewerOptions) {
    this.instanceId = nextViewerInstanceId++
    this.renderingEngineId = `ms-viewer-engine-${this.instanceId}`
    this.container = options.container
    this.dataSource = options.dataSource
    this.hostSignal = options.signal
    this.layout = options.layout ?? "mpr-3plane"
    this.autoHydrateMpr = options.autoHydrateMpr ?? true
    this.prefetchRadius = Math.max(0, options.prefetchRadius ?? 2)
    this.windowWidth = options.windowWidth ?? 400
    this.windowLevel = options.windowLevel ?? 40
    this.onFirstFrameCb = options.onFirstFrame
    this.onMprReadyCb = options.onMprReady
    this.onErrorCb = options.onError
    if (options.onStateChange) {
      this.listeners.add(options.onStateChange)
    }

    this.driverLimits = probeWebGL2DriverLimits()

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
      this.lifecycleAbort.abort()
      this.scheduler.dispose()
      this.container.replaceChildren()
      return
    }

    this.container.replaceChildren(this.rootEl)
    this.hostSignal?.addEventListener("abort", this.onHostAbort, { once: true })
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
    }
    this.bindPlanePointerEvents(binding)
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
        if (this.disposed || !this.grid || !this.interactive) return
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

        const rect = binding.hostEl.getBoundingClientRect()
        const cx = ev.clientX - rect.left
        const cy = ev.clientY - rect.top
        const world = this.canvasPointToWorldLPS(binding, cx, cy)
        if (world) {
          this.setCrosshair(world)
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
          this.setWindowLevel(
            Math.max(1, Math.round(startWidth + dx * 2)),
            Math.round(startLevel + dy),
          )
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
        if (this.disposed || !this.grid || !this.interactive) return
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

    const rect = binding.hostEl.getBoundingClientRect()
    const w = rect.width || binding.stageCanvas.width || 256
    const h = rect.height || binding.stageCanvas.height || 256
    const [nx, ny, nz] = this.grid.dimensionsXYZ
    const [vx, vy, vz] = this.crosshairVoxel
    const sliceW = binding.plane === "sagittal" ? ny : nx
    const sliceH = binding.plane === "axial" ? ny : nz

    // Invert zoom & pan around viewport center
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
    if (!this.grid || !this.crosshairVoxel) return false
    if (plane === "axial") return this.interactive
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
    }
    const nextBinding = this.createPlaneBinding(config.plane, config.element)
    if (existing) {
      nextBinding.zoom = existing.zoom
      nextBinding.pan = [...existing.pan]
    }
    this.planeBindings.set(config.plane, nextBinding)

    if (
      this.stage === "mpr-ready" &&
      this.grid &&
      this.sharedVolumeData &&
      this.driverLimits.webgl2Available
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
    this.emit()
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

  private emitError(code: string, message: string): void {
    const errEvent: ViewerErrorEvent = {
      code,
      message,
      stage: this.stage,
    }
    this.lastError = errEvent
    this.stage = "error"
    this.onErrorCb?.(errEvent)
    this.emit()
  }

  /**
   * Open a pinned volume (and optional pinned segmentation).
   *
   * Resolves as soon as Stage 1 (reliable validated axial first frame) is painted on screen
   * and `onFirstFrame` has fired strictly once, unless `options.waitForMpr === true`.
   * Stage 2 progressively hydrates the single shared volume and activates coronal & sagittal.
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

    const gen = ++this.openGeneration
    this.cancelInFlightOpen()
    this.releaseActiveVolumeResources()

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
    this.volumeRef = { id: volume.id, revision: volume.revision }
    this.volumeName = null
    this.segmentationRef = options.segmentation
      ? { id: options.segmentation.id, revision: options.segmentation.revision }
      : null
    this.segmentationApprovedHead = null
    this.segmentationReferenceLabel = null
    this.firstFrameEmittedForOpen = false
    this.firstFrameCount = 0
    this.firstFrameMs = null
    this.mprReadyMs = null
    this.lastError = null
    this.hydratedSliceCount = 0
    this.reusedSliceCount = 0
    this.scheduler.reset({ clearCache: true })
    this.resetMprReadyPromise()

    for (const binding of this.planeBindings.values()) {
      binding.zoom = 1
      binding.pan = [0, 0]
      binding.baseParallelScale = null
      binding.stageCanvas.style.display = "block"
    }

    this.emit()

    try {
      // Stage 1a: Fetch & validate volume metadata and RegularGrid
      const volDesc = await this.dataSource.getVolumeMetadata(volume, {
        signal: openAbort.signal,
      })
      if (this.isStaleOrAborted(gen, openAbort.signal)) {
        cleanupSignals()
        throw createAbortError("open() cancelled while loading metadata.")
      }

      const validGrid = validateRegularGrid(volDesc.grid)
      const [nx, ny, nz] = validGrid.dimensionsXYZ
      if (nx <= 0 || ny <= 0 || nz <= 0) {
        throw new Error(`Invalid volume dimensions [${nx}, ${ny}, ${nz}].`)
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

      // Stage 1b: Fetch ONLY the requested initial axial slice
      const firstSliceRaw = await this.scheduler.requestTargetSlice(
        initZ,
        (sig) => this.dataSource.readAxialSlice(volume, initZ, { signal: sig }),
        openAbort.signal,
      )

      if (this.isStaleOrAborted(gen, openAbort.signal)) {
        cleanupSignals()
        throw createAbortError("open() cancelled while loading first slice.")
      }

      const firstSlice = validateAxialSlice(
        firstSliceRaw,
        initZ,
        nx,
        ny,
        validGrid.dtype,
      )

      // Allocate ONE single shared volume TypedArray buffer (zero duplicate copies)
      const sharedBuf = allocateVolumeBuffer(validGrid.dtype, nx * ny * nz)
      const hydrated = new Uint8Array(nz)

      this.grid = validGrid
      this.volumeName = volDesc.name ?? `${volume.id}@${volume.revision}`
      this.sharedVolumeData = sharedBuf
      this.hydratedSlices = hydrated
      this.sliceRescale = rescaleList
      this.orientationLabels = computeOrientationLabelsFromGrid(validGrid)
      this.crosshairVoxel = [initX, initY, initZ]

      this.commitAxialSliceIntoSharedVolume(firstSlice)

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
        throw createAbortError("open() cancelled before first-frame commit.")
      }

      // Stage 1d: Mark interactive and emit onFirstFrame STRICTLY ONCE
      const elapsedFirstFrameMs = roundMs(nowMs() - this.openStartTimestamp)
      this.scheduler.markDisplayed(initZ)
      this.interactive = true
      this.stage = "first-frame-ready"
      this.firstFrameMs = elapsedFirstFrameMs
      this.renderMode = "canvas2d-fallback"

      const worldLPS = voxelToWorldLPS(validGrid, [initX, initY, initZ])
      if (!this.firstFrameEmittedForOpen) {
        this.firstFrameEmittedForOpen = true
        this.firstFrameCount = 1
        const event: FirstFrameEvent = {
          volume: { id: volume.id, revision: volume.revision },
          sliceIndex: initZ,
          orientation: "axial",
          worldLPS,
          voxelXYZ: [initX, initY, initZ],
          firstFrameMs: elapsedFirstFrameMs,
          interactive: true,
          orientationLabels: { ...this.orientationLabels.axial },
          byteLength: firstSlice.byteLength,
        }
        this.onFirstFrameCb?.(event)
      }

      this.emit()

      // Kick off segmentation metadata + initial slice masks asynchronously (never blocks first frame)
      const segRef = options.segmentation ?? null
      const shouldHydrate = options.hydrateMpr ?? this.autoHydrateMpr
      if (shouldHydrate) {
        void this.runStage2Hydration(gen, openAbort.signal, segRef).finally(
          cleanupSignals,
        )
        if (options.waitForMpr) {
          await this.whenMprReady()
        }
      } else {
        if (segRef) {
          void this.loadSegmentationMetadataAndSlice(
            gen,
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
        this.emitError("VIEWER_OPEN_FAILED", message)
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
    if (this.stage === "mpr-ready" && this.mprReadyPromise) {
      return this.mprReadyPromise
    }
    if (!this.volumeRef || !this.grid || !this.activeOpenAbort) {
      throw new Error("Call open() before hydrateMpr().")
    }
    if (this.stage === "hydrating-mpr" && this.mprReadyPromise) {
      return this.mprReadyPromise
    }
    void this.runStage2Hydration(
      this.openGeneration,
      this.activeOpenAbort.signal,
      this.segmentationRef,
    )
    return this.whenMprReady()
  }

  private async runStage2Hydration(
    gen: number,
    signal: AbortSignal,
    segRef: ArtifactRef | null,
  ): Promise<void> {
    if (
      this.isStaleOrAborted(gen, signal) ||
      !this.volumeRef ||
      !this.grid ||
      !this.sharedVolumeData ||
      !this.hydratedSlices
    ) {
      return
    }

    const volumeRef = this.volumeRef
    const grid = this.grid
    const [nx, ny, nz] = grid.dimensionsXYZ

    this.stage = "hydrating-mpr"
    this.emit()

    try {
      // Load segmentation metadata + 3D cropped masks in parallel with CT slice hydration.
      // Attach rejection capture immediately so early CT hydration aborts/errors never leave
      // an unhandled rejection on segPromise.
      const segPromise: Promise<{ readonly err: unknown } | null> = segRef
        ? this.loadSegmentation3D(gen, segRef, signal).then(
            () => null,
            (err) => ({ err }),
          )
        : Promise.resolve(null)

      // Identify missing slices, reusing already-fetched slices (including first frame & any user jumps)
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

      if (this.dataSource.readAxialSliceBatch && missingSlices.length > 0) {
        // Group contiguous missing ranges into bounded chunks for fast HTTP 206 Range streaming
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

          // Filter out slices the user may have already fetched while hydrating
          const stillMissing = chunk.filter(
            (z) => this.hydratedSlices && this.hydratedSlices[z] === 0,
          )
          if (stillMissing.length === 0) {
            this.reusedSliceCount += chunk.length
            continue
          }

          const batchSlices = await this.dataSource.readAxialSliceBatch(
            volumeRef,
            stillMissing,
            { signal },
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
            this.scheduler.seedCachedSlice(expectedZ, slice)
            this.commitAxialSliceIntoSharedVolume(slice)
          }
        }
      } else if (missingSlices.length > 0) {
        // Fallback progressive slice-by-slice hydration via SliceFetchScheduler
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
                    this.dataSource.readAxialSlice(volumeRef, z, {
                      signal: sig,
                    }),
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
                this.commitAxialSliceIntoSharedVolume(validSlice)
              } catch (err) {
                if (isAbortLikeError(err) && !signal.aborted && !this.disposed) {
                  // Background slice was temporarily cancelled by a user rapid-jump; retry once after jump
                  if (this.hydratedSlices?.[z] === 0) {
                    const retrySlice =
                      await this.scheduler.requestBackgroundSlice(
                        z,
                        (sig) =>
                          this.dataSource.readAxialSlice(volumeRef, z, {
                            signal: sig,
                          }),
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
                    this.commitAxialSliceIntoSharedVolume(validRetry)
                  }
                  return
                }
                throw err
              }
            }),
          )
        }
      }

      // Ensure every slice is now present (pick up any slice skipped during a concurrent jump)
      for (let z = 0; z < nz; z += 1) {
        if (this.isStaleOrAborted(gen, signal)) return
        if (this.hydratedSlices[z] === 1) continue
        const rawSlice = await this.scheduler.requestBackgroundSlice(
          z,
          (sig) => this.dataSource.readAxialSlice(volumeRef, z, { signal: sig }),
          signal,
        )
        if (this.isStaleOrAborted(gen, signal)) return
        const validSlice = validateAxialSlice(rawSlice, z, nx, ny, grid.dtype)
        this.commitAxialSliceIntoSharedVolume(validSlice)
      }

      const segOutcome = await segPromise
      if (this.isStaleOrAborted(gen, signal)) return
      if (segOutcome) {
        throw segOutcome.err
      }

      // Activate single shared Cornerstone3D volume across Axial + Coronal + Sagittal when WebGL2 is available
      if (this.driverLimits.webgl2Available) {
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

      this.applyWindowLevelToViewports()
      this.syncCrosshairToViewports()

      const telemetry = this.getTelemetrySnapshot()
      const mprEvent: MprReadyEvent = {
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
        activePlanes: [...MPR_PLANES],
      }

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
        this.emitError("MPR_HYDRATION_FAILED", message)
        this.rejectCurrentMprReady(err)
      }
    }
  }

  private async loadSegmentationMetadataAndSlice(
    gen: number,
    segRef: ArtifactRef,
    zSlice: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.dataSource.getSegmentationMetadata) return
    try {
      const segDesc = await this.dataSource.getSegmentationMetadata(segRef, {
        signal,
      })
      if (this.isStaleOrAborted(gen, signal)) return

      this.initSegmentsFromDescriptor(segDesc)
      if (this.dataSource.readSegmentMaskSlice) {
        await Promise.all(
          this.segments.map(async (seg) => {
            const sliceMask = await this.dataSource.readSegmentMaskSlice!(
              segRef,
              seg.segmentId,
              zSlice,
              { signal },
            )
            if (this.isStaleOrAborted(gen, signal)) return
            seg.axialSliceMasks.set(zSlice, sliceMask.maskU8)
          }),
        )
      }
      if (this.isStaleOrAborted(gen, signal)) return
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
    gen: number,
    segRef: ArtifactRef,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.dataSource.getSegmentationMetadata) return
    const segDesc = await this.dataSource.getSegmentationMetadata(segRef, {
      signal,
    })
    if (this.isStaleOrAborted(gen, signal)) return

    this.initSegmentsFromDescriptor(segDesc)

    if (this.dataSource.readSegmentMaskVolume) {
      await Promise.all(
        this.segments.map(async (seg) => {
          const volMask = await this.dataSource.readSegmentMaskVolume!(
            segRef,
            seg.segmentId,
            { signal },
          )
          if (this.isStaleOrAborted(gen, signal)) return
          seg.volumeMask = volMask
        }),
      )
    } else if (this.dataSource.readSegmentMaskSlice && this.crosshairVoxel) {
      const z = this.crosshairVoxel[2]
      await Promise.all(
        this.segments.map(async (seg) => {
          const sliceMask = await this.dataSource.readSegmentMaskSlice!(
            segRef,
            seg.segmentId,
            z,
            { signal },
          )
          if (this.isStaleOrAborted(gen, signal)) return
          seg.axialSliceMasks.set(z, sliceMask.maskU8)
        }),
      )
    }

    if (this.isStaleOrAborted(gen, signal)) return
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

    // Preserve any existing user visibility/color/opacity overrides if re-initializing
    const prevById = new Map(this.segments.map((s) => [s.segmentId, s]))
    this.segments = segDesc.segments.map((desc) => {
      const prev = prevById.get(desc.segmentId)
      return {
        segmentId: desc.segmentId,
        segmentNumber: desc.segmentNumber,
        label: desc.label,
        colorRgb: prev ? [...prev.colorRgb] : [...desc.colorRgb],
        visible: prev ? prev.visible : (desc.visible ?? true),
        opacity:
          prev?.opacity ??
          desc.opacity ??
          (desc.segmentNumber === 1 ? 0.36 : 0.76),
        voxelCount: desc.voxelCount,
        volumeMm3: desc.volumeMm3,
        volumeMl: desc.volumeMl,
        bboxIjk: desc.bboxIjk ? [...desc.bboxIjk] : null,
        volumeMask: prev?.volumeMask ?? null,
        axialSliceMasks: prev?.axialSliceMasks ?? new Map(),
      }
    })
  }

  private commitAxialSliceIntoSharedVolume(slice: ViewerAxialSliceData): void {
    if (!this.grid || !this.sharedVolumeData || !this.hydratedSlices) return
    const [nx, ny] = this.grid.dimensionsXYZ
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
      gen !== this.openGeneration ||
      signal?.aborted ||
      this.lifecycleAbort.signal.aborted
    ) {
      return
    }

    this.releaseCornerstoneResources()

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

    // Single shared IImageVolume directly wrapping scalarData (zero full-volume copies)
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
        Modality: "CT",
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
    const engine = new RenderingEngine(`${this.renderingEngineId}-${gen}`)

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
      gen !== this.openGeneration ||
      signal?.aborted ||
      this.lifecycleAbort.signal.aborted
    ) {
      // Tear down ONLY resources created by this stale generation without touching newer generations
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
    engine.resize(true, false)

    // Capture baseline parallelScale for each plane and hide staging canvases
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
    if (this.disposed || !this.grid) return
    const [nx, ny, nz] = this.grid.dimensionsXYZ
    const next: [number, number, number] = [
      clampInt(voxelXYZ[0], 0, nx - 1),
      clampInt(voxelXYZ[1], 0, ny - 1),
      clampInt(voxelXYZ[2], 0, nz - 1),
    ]
    const nextZ = next[2]
    this.crosshairVoxel = next

    // If axial slice is not yet hydrated, fetch it through SliceFetchScheduler
    if (this.hydratedSlices && this.hydratedSlices[nextZ] === 0) {
      void this.setSlice("axial", nextZ).catch((err) => {
        this.handleBackgroundSliceError(err)
      })
      return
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
    if (this.disposed || !this.grid) return
    if (Array.isArray(target)) {
      this.setCrosshair(target as Vec3)
      return
    }
    const [nx, ny, nz] = this.grid.dimensionsXYZ
    this.setCrosshairVoxel([
      Math.floor(nx / 2),
      Math.floor(ny / 2),
      Math.floor(nz / 2),
    ])
  }

  async setSlice(plane: MprPlane, index: number): Promise<void> {
    if (this.disposed || !this.grid || !this.crosshairVoxel || !this.volumeRef) {
      return
    }
    const [nx, ny, nz] = this.grid.dimensionsXYZ
    const [vx, vy, vz] = this.crosshairVoxel

    if (plane === "coronal") {
      this.setCrosshairVoxel([vx, clampInt(index, 0, ny - 1), vz])
      return
    }
    if (plane === "sagittal") {
      this.setCrosshairVoxel([clampInt(index, 0, nx - 1), vy, vz])
      return
    }

    // Axial slice jump: coalesce rapid jumps & cancel stale reads via SliceFetchScheduler
    const targetZ = clampInt(index, 0, nz - 1)
    const seq = ++this.sliceJumpSequence
    const gen = this.openGeneration
    const volumeRef = this.volumeRef

    if (this.hydratedSlices && this.hydratedSlices[targetZ] === 1) {
      this.crosshairVoxel = [vx, vy, targetZ]
      this.scheduler.cancelSupersededUserRequests(targetZ)
      this.syncCrosshairToViewports()
      this.emit()
      return
    }

    try {
      const rawSlice = await this.scheduler.requestTargetSlice(
        targetZ,
        (sig) => this.dataSource.readAxialSlice(volumeRef, targetZ, { signal: sig }),
        this.activeOpenAbort?.signal,
      )
      if (
        this.disposed ||
        gen !== this.openGeneration ||
        seq !== this.sliceJumpSequence
      ) {
        return
      }
      const validSlice = validateAxialSlice(
        rawSlice,
        targetZ,
        nx,
        ny,
        this.grid.dtype,
      )
      this.commitAxialSliceIntoSharedVolume(validSlice)

      // Also fetch axial slice masks if 3D masks are not loaded yet
      if (this.segmentationRef && this.dataSource.readSegmentMaskSlice) {
        const segRef = this.segmentationRef
        await Promise.all(
          this.segments.map(async (seg) => {
            if (seg.volumeMask || seg.axialSliceMasks.has(targetZ)) return
            try {
              const maskSlice = await this.dataSource.readSegmentMaskSlice!(
                segRef,
                seg.segmentId,
                targetZ,
                { signal: this.activeOpenAbort?.signal },
              )
              if (gen === this.openGeneration && !this.disposed) {
                seg.axialSliceMasks.set(targetZ, maskSlice.maskU8)
              }
            } catch {
              // Non-fatal if mask slice read is aborted by a newer jump
            }
          }),
        )
      }

      if (
        this.disposed ||
        gen !== this.openGeneration ||
        seq !== this.sliceJumpSequence
      ) {
        return
      }

      this.crosshairVoxel = [
        this.crosshairVoxel[0],
        this.crosshairVoxel[1],
        targetZ,
      ]
      this.scheduler.markDisplayed(targetZ)
      this.syncCrosshairToViewports()
      this.emit()

      // Opportunistically prefetch adjacent slices if not yet hydrated
      if (this.stage === "first-frame-ready" && this.prefetchRadius > 0) {
        this.prefetchAdjacentSlices(gen, volumeRef, targetZ, nz)
      }
    } catch (err) {
      if (isAbortLikeError(err) || this.disposed) {
        return
      }
      throw err
    }
  }

  private prefetchAdjacentSlices(
    gen: number,
    volumeRef: ArtifactRef,
    centerZ: number,
    nz: number,
  ): void {
    const signal = this.activeOpenAbort?.signal
    for (let d = 1; d <= this.prefetchRadius; d += 1) {
      for (const candidate of [centerZ + d, centerZ - d]) {
        if (candidate < 0 || candidate >= nz) continue
        if (this.hydratedSlices?.[candidate] === 1) continue
        void this.scheduler
          .requestBackgroundSlice(
            candidate,
            (sig) =>
              this.dataSource.readAxialSlice(volumeRef, candidate, {
                signal: sig,
              }),
            signal,
          )
          .then((rawSlice) => {
            if (this.disposed || gen !== this.openGeneration || !this.grid) return
            const [nx, ny] = this.grid.dimensionsXYZ
            const valid = validateAxialSlice(
              rawSlice,
              candidate,
              nx,
              ny,
              this.grid.dtype,
            )
            this.commitAxialSliceIntoSharedVolume(valid)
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
    this.renderOverlays()
    this.emit()
  }

  setSegmentOpacity(segmentId: string, opacity: number): void {
    if (this.disposed || !Number.isFinite(opacity)) return
    const seg = this.findSegment(segmentId)
    if (!seg) return
    seg.opacity = clampFloat(opacity, 0, 1)
    this.renderOverlays()
    this.emit()
  }

  setSelectedSegment(segmentId: string | null): void {
    if (this.disposed) return
    if (segmentId === null) {
      if (this.selectedSegmentId === null) return
      this.selectedSegmentId = null
      this.renderOverlays()
      this.emit()
      return
    }
    const seg = this.findSegment(segmentId)
    if (!seg) return
    if (this.selectedSegmentId === seg.segmentId) return
    this.selectedSegmentId = seg.segmentId
    this.renderOverlays()
    this.emit()
  }

  // --- Rendering & Synchronization ---

  private applyWindowLevelToViewports(): void {
    if (!this.renderingEngine || !this.grid || !this.crosshairVoxel) return
    const z = this.crosshairVoxel[2]
    const rescale = this.sliceRescale[z] ?? {
      rescaleSlope: 1,
      rescaleIntercept: 0,
    }
    const lowerHu = this.windowLevel - this.windowWidth / 2
    const upperHu = this.windowLevel + this.windowWidth / 2
    const lowerRaw = (lowerHu - rescale.rescaleIntercept) / rescale.rescaleSlope
    const upperRaw = (upperHu - rescale.rescaleIntercept) / rescale.rescaleSlope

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
    if (!this.grid || !this.crosshairVoxel) return
    const worldLPS = voxelToWorldLPS(this.grid, this.crosshairVoxel)

    if (this.renderingEngine && this.renderMode === "cornerstone-webgl2") {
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
      this.updateOrientationLabelsFromCornerstone()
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
    if (this.renderMode !== "cornerstone-webgl2") {
      for (const plane of MPR_PLANES) {
        if (this.isPlaneActive(plane) || plane === "axial") {
          this.paintStagePlane(plane)
        }
      }
    }
    this.renderOverlays()
  }

  /**
   * Paint real windowed CT pixels for a plane onto its 2D stage canvas (used for Stage 1
   * immediate axial first frame and Canvas2D fallback when WebGL2 is unavailable).
   */
  private paintStagePlane(plane: MprPlane): boolean {
    if (!this.grid || !this.sharedVolumeData || !this.crosshairVoxel) {
      return false
    }
    const binding = this.planeBindings.get(plane)
    if (!binding) return false

    const [nx, ny, nz] = this.grid.dimensionsXYZ
    const [vx, vy, vz] = this.crosshairVoxel

    if (plane === "axial" && this.hydratedSlices?.[vz] !== 1) {
      return false
    }
    if (plane !== "axial" && this.hydratedSliceCount < nz) {
      return false
    }

    const sliceW = plane === "sagittal" ? ny : nx
    const sliceH = plane === "axial" ? ny : nz
    const rgba = new Uint8ClampedArray(sliceW * sliceH * 4)

    const lowHu = this.windowLevel - this.windowWidth / 2
    const invSpan = 1 / Math.max(1, this.windowWidth)
    const data = this.sharedVolumeData

    if (plane === "axial") {
      const rescale = this.sliceRescale[vz] ?? {
        rescaleSlope: 1,
        rescaleIntercept: 0,
      }
      const zBase = vz * ny * nx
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

    this.lastRenderedStageRgba[plane] = { width: sliceW, height: sliceH, rgba }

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
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.fillStyle = "#06090f"
      ctx.fillRect(0, 0, dispW, dispH)

      const off = document.createElement("canvas")
      off.width = sliceW
      off.height = sliceH
      const offCtx = off.getContext("2d")
      if (offCtx && typeof ImageData !== "undefined") {
        const imgData = new ImageData(
          new Uint8ClampedArray(rgba),
          sliceW,
          sliceH,
        )
        offCtx.putImageData(imgData, 0, 0)
        ctx.save()
        ctx.imageSmoothingEnabled = false
        ctx.translate(
          dispW / 2 + binding.pan[0],
          dispH / 2 + binding.pan[1],
        )
        ctx.scale(binding.zoom, binding.zoom)
        ctx.drawImage(off, -dispW / 2, -dispH / 2, dispW, dispH)
        ctx.restore()
      }
      off.width = 0
      off.height = 0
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

    if (this.disposed || !this.grid || !this.crosshairVoxel) return

    const [nx, ny, nz] = this.grid.dimensionsXYZ
    const [vx, vy, vz] = this.crosshairVoxel
    const active = this.isPlaneActive(plane)
    const labels = this.orientationLabels[plane]

    if (!active) {
      ctx.fillStyle = "rgba(150, 174, 200, 0.85)"
      ctx.font = "12px ui-monospace, SFMono-Regular, Menlo, monospace"
      ctx.textAlign = "center"
      ctx.fillText(
        `${plane.toUpperCase()} · Hydrating shared volume (${this.hydratedSliceCount}/${nz})...`,
        width / 2,
        height / 2,
      )
      return
    }

    const sliceW = plane === "sagittal" ? ny : nx
    const sliceH = plane === "axial" ? ny : nz
    const worldLPS = voxelToWorldLPS(this.grid, this.crosshairVoxel)

    let p00: [number, number]
    let p10: [number, number]
    let p01: [number, number]
    let crosshairCanvas: [number, number]

    if (this.renderingEngine && this.renderMode === "cornerstone-webgl2") {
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

    // Draw independent overlapping segment masks (selected segment drawn last with crisp border)
    const visibleSegments = this.segments
      .filter((s) => s.visible && s.opacity > 0.01)
      .sort((a, b) => {
        if (a.segmentId === this.selectedSegmentId) return 1
        if (b.segmentId === this.selectedSegmentId) return -1
        return a.segmentNumber - b.segmentNumber
      })

    if (visibleSegments.length > 0 && typeof document !== "undefined") {
      const maskCanvas = document.createElement("canvas")
      maskCanvas.width = sliceW
      maskCanvas.height = sliceH
      const mCtx = maskCanvas.getContext("2d")
      if (mCtx) {
        const imgData = mCtx.createImageData(sliceW, sliceH)
        const rgba = imgData.data

        for (const seg of visibleSegments) {
          const [r, g, b] = seg.colorRgb
          const a = clampFloat(seg.opacity, 0, 1)
          const isSelected = seg.segmentId === this.selectedSegmentId

          if (plane === "axial") {
            for (let y = 0; y < ny; y += 1) {
              const pxRow = y * nx
              for (let x = 0; x < nx; x += 1) {
                if (sampleSegmentAtVoxel(seg, this.grid, x, y, vz)) {
                  const isEdge =
                    isSelected &&
                    (!sampleSegmentAtVoxel(seg, this.grid, x - 1, y, vz) ||
                      !sampleSegmentAtVoxel(seg, this.grid, x + 1, y, vz) ||
                      !sampleSegmentAtVoxel(seg, this.grid, x, y - 1, vz) ||
                      !sampleSegmentAtVoxel(seg, this.grid, x, y + 1, vz))
                  if (isEdge) {
                    blendRgbaPixel(rgba, pxRow + x, 255, 255, 255, 0.95)
                  } else {
                    blendRgbaPixel(rgba, pxRow + x, r, g, b, a)
                  }
                }
              }
            }
          } else if (plane === "coronal") {
            for (let v = 0; v < nz; v += 1) {
              const z = nz - 1 - v
              const pxRow = v * nx
              for (let x = 0; x < nx; x += 1) {
                if (sampleSegmentAtVoxel(seg, this.grid, x, vy, z)) {
                  const isEdge =
                    isSelected &&
                    (!sampleSegmentAtVoxel(seg, this.grid, x - 1, vy, z) ||
                      !sampleSegmentAtVoxel(seg, this.grid, x + 1, vy, z) ||
                      !sampleSegmentAtVoxel(seg, this.grid, x, vy, z - 1) ||
                      !sampleSegmentAtVoxel(seg, this.grid, x, vy, z + 1))
                  if (isEdge) {
                    blendRgbaPixel(rgba, pxRow + x, 255, 255, 255, 0.95)
                  } else {
                    blendRgbaPixel(rgba, pxRow + x, r, g, b, a)
                  }
                }
              }
            }
          } else {
            for (let v = 0; v < nz; v += 1) {
              const z = nz - 1 - v
              const pxRow = v * ny
              for (let y = 0; y < ny; y += 1) {
                if (sampleSegmentAtVoxel(seg, this.grid, vx, y, z)) {
                  const isEdge =
                    isSelected &&
                    (!sampleSegmentAtVoxel(seg, this.grid, vx, y - 1, z) ||
                      !sampleSegmentAtVoxel(seg, this.grid, vx, y + 1, z) ||
                      !sampleSegmentAtVoxel(seg, this.grid, vx, y, z - 1) ||
                      !sampleSegmentAtVoxel(seg, this.grid, vx, y, z + 1))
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

        mCtx.putImageData(imgData, 0, 0)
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
        ctx.drawImage(maskCanvas, 0, 0)
        ctx.restore()
      }
      maskCanvas.width = 0
      maskCanvas.height = 0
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

    // Orientation markers (A/P/R/L/S/I)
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
  }

  resize(): void {
    if (this.disposed) return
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
    const buildEmpty = (plane: MprPlane): PlaneLandmarkProbe => ({
      plane,
      active: false,
      sliceIndex: 0,
      sliceCount: 0,
      voxelXYZ: null,
      worldLPS: null,
      rawValue: null,
      hu: null,
      hitSegmentIds: [],
      orientationLabels: { ...this.orientationLabels[plane] },
      canvasPoint: null,
      worldFromCanvasLPS: null,
      roundtripErrorMm: null,
    })

    const out: Record<MprPlane, PlaneLandmarkProbe> = {
      axial: buildEmpty("axial"),
      coronal: buildEmpty("coronal"),
      sagittal: buildEmpty("sagittal"),
    }
    if (!this.grid || !this.crosshairVoxel || !this.sharedVolumeData) {
      return out
    }

    const [nx, ny, nz] = this.grid.dimensionsXYZ
    const [vx, vy, vz] = this.crosshairVoxel
    const worldLPS = voxelToWorldLPS(this.grid, [vx, vy, vz])
    const offset = flatOffsetZYX(this.grid, [vx, vy, vz])
    const rawValue =
      this.hydratedSlices?.[vz] === 1 ? this.sharedVolumeData[offset] : null
    const rescale = this.sliceRescale[vz] ?? {
      rescaleSlope: 1,
      rescaleIntercept: 0,
    }
    const hu =
      rawValue !== null
        ? normalizeZero(rawValue * rescale.rescaleSlope + rescale.rescaleIntercept)
        : null

    const hitSegmentIds = this.segments
      .filter((s) => sampleSegmentAtVoxel(s, this.grid!, vx, vy, vz))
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
        if (this.renderingEngine && this.renderMode === "cornerstone-webgl2") {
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
          const w = Math.max(128, Math.round(binding.hostEl.clientWidth || 320))
          const h = Math.max(128, Math.round(binding.hostEl.clientHeight || 320))
          const sliceW = plane === "sagittal" ? ny : nx
          const sliceH = plane === "axial" ? ny : nz
          const u = plane === "sagittal" ? vy : vx
          const v = plane === "axial" ? vy : nz - 1 - vz
          canvasPoint = [
            widthPoint(w, binding.pan[0], binding.zoom, (u + 0.5) / sliceW),
            widthPoint(h, binding.pan[1], binding.zoom, (v + 0.5) / sliceH),
          ]
          worldFromCanvasLPS = [...worldLPS]
          roundtripErrorMm = 0
        }
      }

      out[plane] = {
        plane,
        active,
        sliceIndex,
        sliceCount,
        voxelXYZ: [vx, vy, vz],
        worldLPS: [...worldLPS],
        rawValue,
        hu,
        hitSegmentIds: [...hitSegmentIds],
        orientationLabels: { ...this.orientationLabels[plane] },
        canvasPoint,
        worldFromCanvasLPS,
        roundtripErrorMm,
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

    let maskBufferBytes = 0
    if (!this.disposed) {
      for (const seg of this.segments) {
        if (seg.volumeMask) {
          maskBufferBytes += seg.volumeMask.maskData.byteLength
        }
        for (const sl of seg.axialSliceMasks.values()) {
          maskBufferBytes += sl.byteLength
        }
      }
    }

    const activeViewportCount = this.disposed
      ? 0
      : this.stage === "mpr-ready"
        ? this.layout === "axial"
          ? 1
          : 3
        : this.interactive
          ? 1
          : 0

    return {
      renderMode: this.renderMode,
      cachedVolumeCount,
      cornerstoneCachedVolumeCount,
      sharedVolumeCount,
      cornerstoneCacheBytes: csCacheBytes,
      cornerstoneGpuMemoryBytes: csGpuBytes,
      sharedVolumeBytes:
        !this.disposed && this.sharedVolumeData
          ? this.sharedVolumeData.byteLength
          : 0,
      maskBufferBytes,
      activeViewportCount,
      hydratedSliceCount: this.hydratedSliceCount,
      totalSliceCount: this.grid?.dimensionsXYZ[2] ?? 0,
      reusedSliceCount: this.reusedSliceCount,
      jsHeapUsedBytes: readJsHeapUsedBytes(),
      driverLimits: { ...this.driverLimits },
      fetchMetrics: this.scheduler.getMetrics(),
    }
  }

  snapshot(): ViewerState {
    let crosshair: ViewerCrosshairState | null = null
    if (this.grid && this.crosshairVoxel && this.sharedVolumeData) {
      const [vx, vy, vz] = this.crosshairVoxel
      const worldLPS = voxelToWorldLPS(this.grid, [vx, vy, vz])
      const offset = flatOffsetZYX(this.grid, [vx, vy, vz])
      const isHydrated = this.hydratedSlices?.[vz] === 1
      const rawValue = isHydrated ? this.sharedVolumeData[offset] : null
      const rescale = this.sliceRescale[vz] ?? {
        rescaleSlope: 1,
        rescaleIntercept: 0,
      }
      const hu =
        rawValue !== null
          ? normalizeZero(
              rawValue * rescale.rescaleSlope + rescale.rescaleIntercept,
            )
          : null

      const hitSegments = this.segments
        .filter((seg) => sampleSegmentAtVoxel(seg, this.grid!, vx, vy, vz))
        .map((seg) => ({
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
        }))

      crosshair = {
        voxelXYZ: [vx, vy, vz],
        worldLPS,
        rawValue,
        hu,
        rescaleSlope: rescale.rescaleSlope,
        rescaleIntercept: rescale.rescaleIntercept,
        hitSegments,
      }
    }

    const [nx, ny, nz] = this.grid?.dimensionsXYZ ?? [0, 0, 0]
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
        this.grid && this.crosshairVoxel
          ? sampleSegmentAtVoxel(
              seg,
              this.grid,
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
      interactive: this.interactive,
      mounted: !this.disposed,
      disposed: this.disposed,
      volumeRef: this.volumeRef ? { ...this.volumeRef } : null,
      volumeName: this.volumeName,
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

  private releaseCornerstoneResources(): void {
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

  private releaseActiveVolumeResources(): void {
    this.releaseCornerstoneResources()
    this.grid = null
    this.sharedVolumeData = null
    this.hydratedSlices = null
    this.hydratedSliceCount = 0
    this.reusedSliceCount = 0
    this.sliceRescale = []
    this.segments = []
    this.selectedSegmentId = null
    this.crosshairVoxel = null
    this.renderMode = "empty"
    this.lastRenderedStageRgba.axial = null
    this.lastRenderedStageRgba.coronal = null
    this.lastRenderedStageRgba.sagittal = null
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.interactive = false
    this.stage = "disposed"

    this.hostSignal?.removeEventListener("abort", this.onHostAbort)
    this.cancelInFlightOpen("ViewerController disposed.")
    this.lifecycleAbort.abort()
    this.scheduler.dispose()
    this.releaseActiveVolumeResources()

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
