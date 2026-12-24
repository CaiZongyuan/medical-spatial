import {
  sanitizePublicMessage,
  type ArtifactRef,
  type RegularGrid,
  type Vec3,
} from "@medical-spatial/contracts"
import { validateRegularGrid } from "@medical-spatial/spatial"
import { computeEuclideanDistanceLPSMm } from "./distance-tool.js"
import { isAbortLikeError } from "./slice-scheduler.js"
import type { MprPlane, PlaneOrientationLabels } from "./types.js"
import {
  ViewerCapabilityError,
  ViewerController,
} from "./viewer-controller.js"
import {
  DEFAULT_AXIAL_SLICE_CACHE_BUDGET_BYTES,
  type CapabilityBlockReasonCode,
  type FirstFrameEvent,
  type FrameQuality,
  type GeometryCapability,
  type MprReadyEvent,
  type QuantitativeActionKind,
  type SliceFetchMetrics,
  type ViewerAxialSliceData,
  type ViewerCrosshairState,
  type ViewerDataSource,
  type ViewerErrorEvent,
  type ViewerInteractionMode,
  type ViewerLayout,
  type ViewerState,
  type ViewerTwoDDescriptor,
  type ViewerVolumeDescriptor,
  type VolumeBackingMode,
  type VolumeBackingStage,
} from "./viewer-types.js"

export type ClinMeshChestWindowPresetId = "lung" | "mediastinum" | "bone"

export interface ClinMeshChestWindowPreset {
  readonly id: ClinMeshChestWindowPresetId
  readonly label: string
  readonly labelEn: string
  readonly width: number
  readonly level: number
}

export const CLINMESH_CHEST_WINDOW_PRESETS: Readonly<
  Record<ClinMeshChestWindowPresetId, ClinMeshChestWindowPreset>
> = Object.freeze({
  lung: Object.freeze({
    id: "lung",
    label: "肺窗 (W1500 / L-600)",
    labelEn: "Lung (W:1500 L:-600)",
    width: 1500,
    level: -600,
  }),
  mediastinum: Object.freeze({
    id: "mediastinum",
    label: "纵隔窗 (W350 / L40)",
    labelEn: "Mediastinum (W:350 L:40)",
    width: 350,
    level: 40,
  }),
  bone: Object.freeze({
    id: "bone",
    label: "骨窗 (W2000 / L400)",
    labelEn: "Bone (W:2000 L:400)",
    width: 2000,
    level: 400,
  }),
})

export const CLINMESH_DEFAULT_WINDOW_PRESET_ID: ClinMeshChestWindowPresetId =
  "lung"

export const CLINMESH_TWO_D_ORIENTATION_LABELS: PlaneOrientationLabels =
  Object.freeze({
    top: "2D-T",
    bottom: "2D-B",
    left: "2D-L",
    right: "2D-R",
  })

const NEUTRAL_ORIENTATION_LABELS: PlaneOrientationLabels = Object.freeze({
  top: "",
  bottom: "",
  left: "",
  right: "",
})

export const CLINMESH_READONLY_PERMISSIONS: readonly string[] = Object.freeze([
  "workspace.read",
  "project.read",
  "artifact.read",
  "asset.read",
])

const MAX_EVENT_HISTORY = 100
const DEFAULT_QUALITY_REASON_FALLBACK =
  "Frame quality degraded — quantitative operations disabled."

export class ClinMeshReadOnlyError extends Error {
  readonly code = "READ_ONLY_MODE" as const
  readonly operation: string

  constructor(operation: string, message?: string) {
    const safeOp = sanitizePublicMessage(operation, "mutation")
    const fallback = `ClinMesh Tier-2 chest CT viewer is strictly read-only; mutating operation "${safeOp}" is blocked.`
    super(sanitizePublicMessage(message ?? fallback, fallback))
    this.name = "ClinMeshReadOnlyError"
    this.operation = safeOp
  }
}

export type ClinMeshAuthorizationEpoch = string | number

export type ClinMeshLateEventReason =
  | "stale-epoch"
  | "stale-encounter"
  | "revoked"
  | "disposed"

export interface ClinMeshIsolatedLateEvent {
  readonly encounterId: string
  readonly authorizationEpoch: ClinMeshAuthorizationEpoch
  readonly studyId: string
  readonly sliceIndex?: number
  readonly reason: ClinMeshLateEventReason
  readonly timestampIso: string
}

export interface ClinMeshFrameShownEvent {
  readonly encounterId: string
  readonly authorizationEpoch: ClinMeshAuthorizationEpoch
  readonly studyId: string
  readonly volumeRef: ArtifactRef
  readonly sliceIndex: number
  readonly geometryMode: GeometryCapability
  readonly orientationLabels: PlaneOrientationLabels
  readonly windowLevel: {
    readonly presetId: ClinMeshChestWindowPresetId | "custom"
    readonly width: number
    readonly level: number
  }
  readonly firstFrameMs: number
  readonly byteLength: number
  readonly calibrated: true
  readonly timestampIso: string
}

export interface ClinMeshPublicError {
  readonly code: string
  readonly message: string
  readonly encounterId: string | null
  readonly authorizationEpoch: ClinMeshAuthorizationEpoch | null
  readonly studyId: string | null
}

/**
 * Direct ClinMesh frame-stack input supporting both full 3D RegularGrid volumes
 * and 2D-only frame stacks lacking authoritative 3D geometry.
 */
export interface ClinMeshFrameStackInput {
  readonly studyId: string
  readonly name?: string
  readonly width: number
  readonly height: number
  readonly frameCount: number
  readonly dtype?: RegularGrid["dtype"]
  readonly grid?: RegularGrid | null
  readonly has3DGeometry?: boolean
  readonly missingGeometryFields?: readonly string[]
  readonly frameQuality?: FrameQuality
  readonly qualityReason?: string
  readonly defaultRescaleSlope?: number
  readonly defaultRescaleIntercept?: number
  readonly initialSliceIndex?: number
  readonly initialCrosshairVoxel?: readonly [number, number, number]
  readFrame(
    sliceIndex: number,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ViewerAxialSliceData>
}

export interface ClinMeshOpenEncounterParams {
  readonly encounterId: string
  readonly authorizationEpoch: ClinMeshAuthorizationEpoch
  readonly studyId: string
  readonly volumeRef?: ArtifactRef
  readonly dataSource?: ViewerDataSource
  readonly frameStack?: ClinMeshFrameStackInput
  /** Explicit override: `false` forces `2d-only` auto-degradation. */
  readonly has3DGeometry?: boolean
  /** Explicit override: `null` forces `2d-only` auto-degradation. */
  readonly grid?: RegularGrid | null
  readonly initialSliceIndex?: number
  readonly initialCrosshairVoxel?: readonly [number, number, number]
  readonly windowPreset?: ClinMeshChestWindowPresetId
  readonly windowLevel?: { readonly width: number; readonly level: number }
  readonly layout?: ViewerLayout
  readonly hydrateMpr?: boolean
  readonly waitForMpr?: boolean
  readonly axialSliceCacheBudgetBytes?: number
  readonly signal?: AbortSignal
}

export type ClinMeshAdapterStatus =
  | "idle"
  | "loading"
  | "ready"
  | "revoked"
  | "error"
  | "disposed"

export interface ClinMeshTier2ViewerOptions {
  readonly container: HTMLElement
  readonly dataSource?: ViewerDataSource
  readonly axialSliceCacheBudgetBytes?: number
  readonly prefetchRadius?: number
  readonly signal?: AbortSignal
  readonly onFrameShown?: (event: ClinMeshFrameShownEvent) => void
  readonly onIsolatedLateEvent?: (event: ClinMeshIsolatedLateEvent) => void
  readonly onStateChange?: (snapshot: ClinMeshTier2Snapshot) => void
  readonly onError?: (error: ClinMeshPublicError) => void
}

export interface ClinMeshTier2Telemetry {
  readonly volumeBackingMode: VolumeBackingMode
  readonly volumeBackingStage: VolumeBackingStage
  readonly activeViewportCount: number
  readonly activeListenerCount: number
  readonly activeToolAnnotationCount: number
  readonly activeToolGroupCount: number
  readonly cachedBytes: number
  readonly imageCacheBytes: number
  readonly sharedVolumeBytes: number
  readonly cornerstoneCacheBytes: number
  readonly gpuTextureBytes: number
  readonly cachedVolumeCount: number
  readonly cornerstoneCachedVolumeCount: number
  readonly totalCpuBufferBytes: number
  readonly hydratedSliceCount: number
  readonly totalSliceCount: number
  readonly fetchMetrics: SliceFetchMetrics
}

export interface ClinMeshTier2Capabilities {
  readonly canView2D: boolean
  readonly canViewMpr3D: boolean
  readonly canEdit: false
  readonly canMeasure3D: boolean
  readonly canObserveQuantitative: boolean
  readonly blockReasonCode:
    | CapabilityBlockReasonCode
    | "READ_ONLY_MODE"
    | null
  readonly blockReasonMessage: string | null
}

export interface ClinMeshTier2Snapshot {
  readonly readOnly: true
  readonly status: ClinMeshAdapterStatus
  readonly disposed: boolean
  readonly revoked: boolean
  readonly revocationReason: string | null
  readonly encounterId: string | null
  readonly authorizationEpoch: ClinMeshAuthorizationEpoch | null
  readonly studyId: string | null
  readonly volumeRef: ArtifactRef | null
  readonly volumeName: string | null
  readonly layout: ViewerLayout
  readonly activePlane: MprPlane
  readonly geometryMode: GeometryCapability | null
  readonly is2DOnly: boolean
  readonly missingGeometryFields: readonly string[]
  readonly orientationLabels: PlaneOrientationLabels
  readonly windowLevel: {
    readonly presetId: ClinMeshChestWindowPresetId | "custom"
    readonly width: number
    readonly level: number
  }
  readonly sliceIndex: number
  readonly sliceCount: number
  readonly crosshair: ViewerCrosshairState | null
  readonly frameShownCount: number
  readonly frameShownForActiveTuple: boolean
  readonly isolatedLateEventCount: number
  readonly isolatedLateEvents: readonly ClinMeshIsolatedLateEvent[]
  readonly capabilities: ClinMeshTier2Capabilities
  readonly lastError: ClinMeshPublicError | null
  readonly telemetry: ClinMeshTier2Telemetry
}

export interface ClinMeshQuantitativeActionResult<T = unknown> {
  readonly ok: boolean
  readonly value?: T
  readonly code?: CapabilityBlockReasonCode | "READ_ONLY_MODE"
  readonly message?: string
}

interface EncounterExecutionContext {
  readonly executionId: number
  readonly studySessionId: string
  readonly encounterId: string
  readonly authorizationEpoch: ClinMeshAuthorizationEpoch
  readonly studyId: string
  readonly volumeRef: ArtifactRef
  readonly abortController: AbortController
  active: boolean
  invalidationReason: ClinMeshLateEventReason | null
  frameShownEmitted: boolean
  errorReported: boolean
}

const DEFAULT_MISSING_3D_FIELDS = [
  "voxelToWorld",
  "pixelSpacing",
  "dicomFrameOfReferenceUID",
] as const

function createAbortError(message = "ClinMesh Tier-2 operation aborted."): Error {
  const err = new Error(message)
  err.name = "AbortError"
  return err
}

function sanitizeEpoch(
  epoch: ClinMeshAuthorizationEpoch,
): ClinMeshAuthorizationEpoch {
  return typeof epoch === "string"
    ? sanitizePublicMessage(epoch, "redacted-epoch")
    : epoch
}

function sanitizeSliceMetadata(
  slice: ViewerAxialSliceData,
): ViewerAxialSliceData {
  if (!slice.qualityReason) return slice
  const sanitized = sanitizePublicMessage(
    slice.qualityReason,
    DEFAULT_QUALITY_REASON_FALLBACK,
  )
  return sanitized === slice.qualityReason
    ? slice
    : { ...slice, qualityReason: sanitized }
}

function makeTupleKey(
  encounterId: string,
  authorizationEpoch: ClinMeshAuthorizationEpoch,
  studyId: string,
): string {
  return `${encounterId}\u0000${String(authorizationEpoch)}\u0000${studyId}`
}

function createLinkedAbort(
  ...signals: ReadonlyArray<AbortSignal | undefined>
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const controller = new AbortController()
  const cleanups: Array<() => void> = []
  for (const sig of signals) {
    if (!sig) continue
    if (sig.aborted) {
      controller.abort()
      break
    }
    const onAbort = () => controller.abort()
    sig.addEventListener("abort", onAbort, { once: true })
    cleanups.push(() => sig.removeEventListener("abort", onAbort))
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const fn of cleanups) fn()
    },
  }
}

function tryValidateRegularGrid(
  grid: RegularGrid | null | undefined,
): RegularGrid | null {
  if (!grid) return null
  try {
    return validateRegularGrid(grid)
  } catch {
    return null
  }
}

function deriveTwoDDescriptor(
  desc: ViewerVolumeDescriptor,
): ViewerTwoDDescriptor {
  if (desc.twoDDescriptor) {
    return {
      ...desc.twoDDescriptor,
      missingGeometryFields:
        desc.twoDDescriptor.missingGeometryFields ?? DEFAULT_MISSING_3D_FIELDS,
    }
  }
  const dims = desc.grid?.dimensionsXYZ
  if (
    Array.isArray(dims) &&
    dims.length === 3 &&
    dims[0] > 0 &&
    dims[1] > 0 &&
    dims[2] > 0
  ) {
    return {
      width: dims[0],
      height: dims[1],
      frameCount: dims[2],
      dtype: desc.grid?.dtype ?? "int16",
      missingGeometryFields: DEFAULT_MISSING_3D_FIELDS,
    }
  }
  throw new Error(
    "2D-only frame-stack descriptor requires valid width, height, and frameCount.",
  )
}

function matchChestWindowPreset(
  width: number,
  level: number,
): ClinMeshChestWindowPresetId | "custom" {
  for (const preset of Object.values(CLINMESH_CHEST_WINDOW_PRESETS)) {
    if (preset.width === width && preset.level === level) {
      return preset.id
    }
  }
  return "custom"
}

function resolveWindowLevelFromViewer(vState: ViewerState): {
  readonly presetId: ClinMeshChestWindowPresetId | "custom"
  readonly width: number
  readonly level: number
} {
  const { width, level } = vState.windowLevel
  return {
    presetId: matchChestWindowPreset(width, level),
    width,
    level,
  }
}

/**
 * Adapts a ClinMesh `frame-stack` (either full 3D `RegularGrid` or 2D-only)
 * into `@medical-spatial/imaging`'s pure `ViewerDataSource` contract.
 */
export function createClinMeshFrameStackDataSource(
  frameStack: ClinMeshFrameStackInput,
  options?: {
    readonly volumeRef?: ArtifactRef
    readonly has3DGeometry?: boolean
    readonly grid?: RegularGrid | null
  },
): ViewerDataSource {
  const safeStudyId = sanitizePublicMessage(frameStack.studyId, "study")
  const volumeRef: ArtifactRef = options?.volumeRef ?? {
    id: `clinmesh-stack-${safeStudyId}`,
    revision: 1,
  }
  const effectiveGrid =
    options?.has3DGeometry === false ||
    options?.grid === null ||
    frameStack.has3DGeometry === false
      ? null
      : tryValidateRegularGrid(options?.grid ?? frameStack.grid)
  const is2DOnly = effectiveGrid === null
  const fallbackName = is2DOnly
    ? `ClinMesh 2D Stack (${safeStudyId})`
    : `ClinMesh Chest CT (${safeStudyId})`

  return {
    id: `clinmesh-frame-stack:${safeStudyId}`,
    permissions: CLINMESH_READONLY_PERMISSIONS,
    async getVolumeMetadata(_vol, reqOpts) {
      if (reqOpts?.signal?.aborted) {
        throw createAbortError("Frame-stack metadata read aborted.")
      }
      const shared: Omit<ViewerVolumeDescriptor, "geometryCapability" | "grid"> = {
        volumeRef,
        name: sanitizePublicMessage(frameStack.name ?? "", fallbackName),
        ...(frameStack.frameQuality
          ? { frameQuality: frameStack.frameQuality }
          : {}),
        ...(frameStack.qualityReason
          ? {
              qualityReason: sanitizePublicMessage(
                frameStack.qualityReason,
                DEFAULT_QUALITY_REASON_FALLBACK,
              ),
            }
          : {}),
        defaultRescaleSlope: frameStack.defaultRescaleSlope ?? 1,
        defaultRescaleIntercept: frameStack.defaultRescaleIntercept ?? -1024,
        ...(frameStack.initialSliceIndex !== undefined
          ? { initialSliceIndex: frameStack.initialSliceIndex }
          : {}),
        ...(frameStack.initialCrosshairVoxel
          ? { initialCrosshairVoxel: frameStack.initialCrosshairVoxel }
          : {}),
      }

      if (is2DOnly) {
        return {
          ...shared,
          geometryCapability: "2d-only",
          grid: null,
          twoDDescriptor: {
            width: frameStack.width,
            height: frameStack.height,
            frameCount: frameStack.frameCount,
            dtype: frameStack.dtype ?? "int16",
            missingGeometryFields:
              frameStack.missingGeometryFields ?? DEFAULT_MISSING_3D_FIELDS,
          },
        }
      }

      return {
        ...shared,
        geometryCapability: "3d-regular-grid",
        grid: effectiveGrid,
      }
    },
    async readAxialSlice(_vol, sliceIndex, reqOpts) {
      const slice = await frameStack.readFrame(sliceIndex, {
        signal: reqOpts?.signal,
      })
      return sanitizeSliceMetadata(slice)
    },
  }
}

const IDLE_PLACEHOLDER_SOURCE: ViewerDataSource = {
  id: "clinmesh-tier2-idle",
  permissions: CLINMESH_READONLY_PERMISSIONS,
  async getVolumeMetadata() {
    throw new Error("No ClinMesh encounter data source has been opened yet.")
  },
  async readAxialSlice() {
    throw new Error("No ClinMesh encounter data source has been opened yet.")
  },
}

/**
 * ClinMesh Tier-2 Controlled Chest CT Read-Only Adapter.
 *
 * Wraps `ViewerController` with `volumeBackingMode: "bounded-lazy-mpr"` and enforces:
 * - Default Lung window `W1500 / L-600` + chest presets (`lung`, `mediastinum`, `bone`)
 * - Strict `readOnly: true` mutation refusal (`READ_ONLY_MODE`)
 * - Automatic `2d-only` degradation (`2D-T/B/L/R` labels, fail-closed `MISSING_3D_GEOMETRY`)
 * - Strict first-frame `onFrameShown` gating (once per `(encounterId, authorizationEpoch, studyId)`
 *   only after calibrated `verified-lossless` pixels have painted)
 * - Synchronous epoch/encounter abort + cache/canvas teardown + sanitized `isolatedLateEvents`
 * - Deterministic `dispose()` releasing all listeners, annotations, tool groups, and caches to 0
 */
export class ClinMeshChestCtAdapter {
  readonly readOnly = true as const

  private readonly viewer: ViewerController
  private readonly defaultDataSource: ViewerDataSource | null
  private readonly defaultAxialSliceCacheBudgetBytes: number
  private readonly onFrameShownCb?: (event: ClinMeshFrameShownEvent) => void
  private readonly onIsolatedLateEventCb?: (
    event: ClinMeshIsolatedLateEvent,
  ) => void
  private readonly onErrorCb?: (error: ClinMeshPublicError) => void
  private readonly listeners = new Set<(snapshot: ClinMeshTier2Snapshot) => void>()
  private readonly shownTupleKeys = new Set<string>()
  private readonly frameShownEvents: ClinMeshFrameShownEvent[] = []
  private readonly isolatedLateEvents: ClinMeshIsolatedLateEvent[] = []

  private viewerUnsub: (() => void) | null = null
  private executionCounter = 0
  private frameShownTotalCount = 0
  private isolatedLateEventTotalCount = 0
  private activeExec: EncounterExecutionContext | null = null
  private activePlane: MprPlane = "axial"
  private loading2DOnly = false
  private status: ClinMeshAdapterStatus = "idle"
  private disposed = false
  private revoked = false
  private revocationReason: string | null = null
  private lastError: ClinMeshPublicError | null = null

  constructor(options: ClinMeshTier2ViewerOptions) {
    this.defaultDataSource = options.dataSource ?? null
    this.defaultAxialSliceCacheBudgetBytes =
      options.axialSliceCacheBudgetBytes ??
      DEFAULT_AXIAL_SLICE_CACHE_BUDGET_BYTES
    this.onFrameShownCb = options.onFrameShown
    this.onIsolatedLateEventCb = options.onIsolatedLateEvent
    this.onErrorCb = options.onError
    if (options.onStateChange) {
      this.listeners.add(options.onStateChange)
    }

    this.viewer = new ViewerController({
      container: options.container,
      dataSource: options.dataSource ?? IDLE_PLACEHOLDER_SOURCE,
      layout: "axial",
      autoHydrateMpr: false,
      volumeBackingMode: "bounded-lazy-mpr",
      axialSliceCacheBudgetBytes: this.defaultAxialSliceCacheBudgetBytes,
      windowWidth: CLINMESH_CHEST_WINDOW_PRESETS.lung.width,
      windowLevel: CLINMESH_CHEST_WINDOW_PRESETS.lung.level,
      prefetchRadius: options.prefetchRadius ?? 1,
      signal: options.signal,
      onFirstFrame: (ev) => this.handleViewerFirstFrame(ev),
      onError: (ev) => this.handleViewerError(ev),
    })

    if (options.signal?.aborted) {
      this.disposed = true
      this.status = "disposed"
      this.listeners.clear()
      return
    }

    this.viewerUnsub = this.viewer.subscribe(() => {
      if (this.disposed) return
      if (this.viewer.snapshot().disposed) {
        this.dispose()
        return
      }
      this.emit()
    })
  }

  // --- Encounter & Epoch Lifecycle ---

  async openEncounter(
    params: ClinMeshOpenEncounterParams,
  ): Promise<ClinMeshTier2Snapshot> {
    if (this.disposed) {
      throw createAbortError("ClinMeshChestCtAdapter has been disposed.")
    }
    // Validate pre-aborted caller signal and data source BEFORE invalidating any active encounter
    if (params.signal?.aborted) {
      throw createAbortError("openEncounter aborted before start.")
    }
    const baseSource = params.frameStack
      ? createClinMeshFrameStackDataSource(params.frameStack, {
          volumeRef: params.volumeRef,
          has3DGeometry: params.has3DGeometry,
          grid: params.grid,
        })
      : (params.dataSource ?? this.defaultDataSource)

    if (!baseSource) {
      throw new Error("openEncounter requires a dataSource or frameStack.")
    }

    const encounterId = sanitizePublicMessage(params.encounterId, "encounter")
    const authorizationEpoch = sanitizeEpoch(params.authorizationEpoch)
    const studyId = sanitizePublicMessage(params.studyId, "study")

    // 1. Synchronously invalidate & abort superseded encounter/epoch before any async work
    if (this.activeExec) {
      const reason: ClinMeshLateEventReason =
        this.activeExec.encounterId !== encounterId
          ? "stale-encounter"
          : "stale-epoch"
      this.invalidateActiveExecution(reason)
    }
    this.viewer.close("Superseded by new ClinMesh encounter/epoch.")

    const volumeRef: ArtifactRef = params.volumeRef ?? {
      id: `clinmesh-${studyId}`,
      revision: 1,
    }
    const execId = ++this.executionCounter
    const exec: EncounterExecutionContext = {
      executionId: execId,
      studySessionId: `clinmesh-${execId}-${encounterId}-${String(authorizationEpoch)}`,
      encounterId,
      authorizationEpoch,
      studyId,
      volumeRef: { id: volumeRef.id, revision: volumeRef.revision },
      abortController: new AbortController(),
      active: true,
      invalidationReason: null,
      frameShownEmitted: false,
      errorReported: false,
    }

    const force2DOnly =
      params.has3DGeometry === false ||
      params.grid === null ||
      Boolean(
        params.frameStack &&
          (params.frameStack.has3DGeometry === false ||
            !tryValidateRegularGrid(params.grid ?? params.frameStack.grid)),
      )

    this.activeExec = exec
    this.revoked = false
    this.revocationReason = null
    this.lastError = null
    this.activePlane = "axial"
    this.loading2DOnly = force2DOnly
    this.status = "loading"

    // Apply default Lung window W1500/L-600 (or validated override) BEFORE painting first frame
    const wl = params.windowLevel
    if (
      wl &&
      Number.isFinite(wl.width) &&
      wl.width > 0 &&
      Number.isFinite(wl.level)
    ) {
      this.viewer.setWindowLevel(wl.width, wl.level)
    } else {
      const preset =
        CLINMESH_CHEST_WINDOW_PRESETS[
          params.windowPreset ?? CLINMESH_DEFAULT_WINDOW_PRESET_ID
        ]
      this.viewer.setWindowLevel(preset.width, preset.level)
    }

    const requestedLayout: ViewerLayout = force2DOnly
      ? "axial"
      : (params.layout ?? "axial")
    this.viewer.setLayout(requestedLayout)

    const guardedSource = this.wrapDataSourceForExecution(
      baseSource,
      exec,
      force2DOnly,
      params.grid,
    )
    const linkedCaller = createLinkedAbort(
      exec.abortController.signal,
      params.signal,
    )

    this.emit()

    let onRaceAbort: (() => void) | null = null
    try {
      const viewerOpenPromise = this.viewer.open(volumeRef, {
        dataSource: guardedSource,
        studySessionId: exec.studySessionId,
        permissions: CLINMESH_READONLY_PERMISSIONS,
        initialSliceIndex: params.initialSliceIndex,
        initialCrosshairVoxel: params.initialCrosshairVoxel,
        volumeBackingMode: "bounded-lazy-mpr",
        axialSliceCacheBudgetBytes:
          params.axialSliceCacheBudgetBytes ??
          this.defaultAxialSliceCacheBudgetBytes,
        hydrateMpr: force2DOnly ? false : (params.hydrateMpr ?? false),
        waitForMpr: force2DOnly ? false : (params.waitForMpr ?? false),
        signal: linkedCaller.signal,
      })
      // Prevent unhandled rejection when abort-racing ahead of an unresponsive upstream fetch
      viewerOpenPromise.catch(() => {})

      const abortRacePromise = new Promise<never>((_resolve, reject) => {
        if (linkedCaller.signal.aborted) {
          reject(createAbortError("openEncounter aborted."))
          return
        }
        onRaceAbort = () => reject(createAbortError("openEncounter aborted."))
        linkedCaller.signal.addEventListener("abort", onRaceAbort, {
          once: true,
        })
      })
      abortRacePromise.catch(() => {})

      await Promise.race([viewerOpenPromise, abortRacePromise])

      if (this.isExecStale(exec)) {
        throw createAbortError("Encounter superseded before open settled.")
      }

      if (this.is2DOnlyMode()) {
        this.viewer.setLayout("axial")
        this.activePlane = "axial"
      }

      this.loading2DOnly = false
      this.status = "ready"
      this.emit()
      return this.getSnapshot()
    } catch (err) {
      if (this.isExecStale(exec)) {
        throw err
      }
      if (isAbortLikeError(err)) {
        // Caller aborted via params.signal while exec was still active: tear down cleanly so
        // late upstream responses are strictly isolated and state resets to idle.
        this.invalidateActiveExecution("stale-epoch")
        this.activeExec = null
        this.loading2DOnly = false
        this.lastError = null
        this.status = "idle"
        this.viewer.close("ClinMesh encounter open aborted by caller signal.")
        this.emit()
        throw err
      }
      this.loading2DOnly = false
      const rawMsg =
        err instanceof Error ? err.message : "Failed to open ClinMesh study."
      const code =
        err instanceof ViewerCapabilityError ? err.code : "ENCOUNTER_OPEN_FAILED"
      const publicErr = this.reportEncounterError(
        exec,
        code,
        rawMsg,
        "Failed to open ClinMesh chest CT study.",
      )
      throw new Error(publicErr.message)
    } finally {
      if (onRaceAbort) {
        linkedCaller.signal.removeEventListener("abort", onRaceAbort)
      }
      linkedCaller.cleanup()
    }
  }

  switchEncounter(
    params: ClinMeshOpenEncounterParams,
  ): Promise<ClinMeshTier2Snapshot> {
    return this.openEncounter(params)
  }

  revokeEpoch(
    reason = "ClinMesh authorization epoch revoked.",
  ): ClinMeshTier2Snapshot {
    if (this.disposed) {
      return this.getSnapshot()
    }
    this.invalidateActiveExecution("revoked")
    this.activeExec = null
    this.loading2DOnly = false
    this.revoked = true
    this.revocationReason = sanitizePublicMessage(
      reason,
      "ClinMesh authorization epoch revoked.",
    )
    this.lastError = null
    this.activePlane = "axial"
    this.status = "revoked"
    this.viewer.close(this.revocationReason)
    this.emit()
    return this.getSnapshot()
  }

  // --- Presentation-Only Viewing Controls ---

  applyWindowPreset(presetId: ClinMeshChestWindowPresetId): void {
    if (this.disposed || this.revoked) return
    const preset = CLINMESH_CHEST_WINDOW_PRESETS[presetId]
    if (!preset) return
    this.viewer.setWindowLevel(preset.width, preset.level)
  }

  setWindowLevel(width: number, level: number): void {
    if (
      this.disposed ||
      this.revoked ||
      !Number.isFinite(width) ||
      width <= 0 ||
      !Number.isFinite(level)
    ) {
      return
    }
    this.viewer.setWindowLevel(width, level)
  }

  setLayout(layout: ViewerLayout): void {
    if (this.disposed || this.revoked) return
    if (layout === "mpr-3plane") {
      this.assertNot2DOnly(
        "3-plane MPR layout is disabled in 2d-only mode (missing 3D RegularGrid).",
      )
    }
    this.viewer.setLayout(layout)
    if (layout === "axial") {
      this.activePlane = "axial"
    }
    this.emit()
  }

  async setPlane(plane: MprPlane): Promise<void> {
    if (this.disposed || this.revoked) return
    if (plane !== "axial") {
      this.assertNot2DOnly(
        `MPR plane "${plane}" is disabled in 2d-only mode (missing 3D RegularGrid).`,
      )
      this.viewer.setLayout("mpr-3plane")
      await this.viewer.hydrateMpr()
    }
    if (this.disposed || this.revoked) return
    this.activePlane = plane
    this.emit()
  }

  async hydrateMpr(): Promise<MprReadyEvent> {
    if (this.disposed) {
      throw createAbortError("ClinMeshChestCtAdapter has been disposed.")
    }
    this.assertNot2DOnly(
      "3D volume hydration is disabled in 2d-only mode (missing 3D RegularGrid).",
    )
    return this.viewer.hydrateMpr()
  }

  async setSlice(plane: MprPlane, index: number): Promise<void> {
    if (this.disposed || this.revoked) return
    if (plane !== "axial") {
      this.assertNot2DOnly(
        `MPR plane "${plane}" scrolling is disabled in 2d-only mode (missing 3D RegularGrid).`,
      )
    }
    try {
      await this.viewer.setSlice(plane, index)
    } catch (err) {
      if (err instanceof ViewerCapabilityError || isAbortLikeError(err)) {
        throw err
      }
      const msg = err instanceof Error ? err.message : "Failed to load slice."
      throw new Error(
        sanitizePublicMessage(msg, "Failed to load chest CT slice."),
      )
    }
  }

  setAxialSlice(index: number): Promise<void> {
    return this.setSlice("axial", index)
  }

  async stepSlice(
    delta: number,
    plane: MprPlane = this.activePlane,
  ): Promise<void> {
    if (this.disposed || this.revoked) return
    if (plane !== "axial") {
      this.assertNot2DOnly(
        `MPR plane "${plane}" stepping is disabled in 2d-only mode (missing 3D RegularGrid).`,
      )
    }
    try {
      await this.viewer.stepSlice(plane, delta)
    } catch (err) {
      if (err instanceof ViewerCapabilityError || isAbortLikeError(err)) {
        throw err
      }
      const msg = err instanceof Error ? err.message : "Failed to step slice."
      throw new Error(
        sanitizePublicMessage(msg, "Failed to load chest CT slice."),
      )
    }
  }

  setZoom(factor: number, plane?: MprPlane): void {
    if (this.disposed || this.revoked) return
    this.viewer.setZoom(factor, plane)
  }

  setPan(dx: number, dy: number, plane?: MprPlane): void {
    if (this.disposed || this.revoked) return
    this.viewer.setPan(dx, dy, plane)
  }

  resetView(plane?: MprPlane): void {
    if (this.disposed || this.revoked) return
    this.viewer.resetView(plane)
  }

  setCrosshairVoxel(voxelXYZ: readonly [number, number, number]): void {
    if (this.disposed || this.revoked) return
    this.viewer.setCrosshairVoxel(voxelXYZ)
  }

  getCanvasPixelRgba(
    plane: MprPlane = "axial",
    x = 0,
    y = 0,
  ): [number, number, number, number] | null {
    if (this.disposed || this.revoked) return null
    return this.viewer.getCanvasPixelRgba(plane, x, y)
  }

  // --- Fail-Closed 3D Quantitative & Strict Read-Only Guards ---

  assert3DQuantitativeAllowed(
    action: "measure-3d" | "observe-quantitative" = "measure-3d",
  ): void {
    this.assertNot2DOnly(
      "3D quantitative and distance operations are disabled in 2d-only mode (missing 3D RegularGrid).",
      action,
    )
    try {
      this.viewer.assertQuantitativeActionAllowed(action)
    } catch (err) {
      if (err instanceof ViewerCapabilityError) {
        const sanitized = sanitizePublicMessage(
          err.message,
          DEFAULT_QUALITY_REASON_FALLBACK,
        )
        if (sanitized !== err.message) {
          throw new ViewerCapabilityError(err.code, err.action, sanitized)
        }
      }
      throw err
    }
  }

  /**
   * Presentation-only ephemeral 3D distance calculation on a verified 3D grid.
   * Fails closed with `MISSING_3D_GEOMETRY` on 2d-only frame-stacks and NEVER persists.
   */
  measureDistance3D(
    pointALps: Vec3,
    pointBLps: Vec3,
  ): { readonly distanceMm: number; readonly unit: "mm"; readonly persisted: false } {
    this.assert3DQuantitativeAllowed("measure-3d")
    return {
      distanceMm: computeEuclideanDistanceLPSMm(pointALps, pointBLps),
      unit: "mm",
      persisted: false,
    }
  }

  setInteractionMode(mode: ViewerInteractionMode): void {
    if (this.disposed || this.revoked) return
    if (mode === "length") {
      this.assert3DQuantitativeAllowed("measure-3d")
    }
    this.viewer.setInteractionMode(mode)
  }

  tryQuantitativeAction<T = unknown>(
    action: QuantitativeActionKind,
    fn?: () => T,
  ): ClinMeshQuantitativeActionResult<T> {
    if (action === "edit") {
      const err = new ClinMeshReadOnlyError("edit")
      return { ok: false, code: err.code, message: err.message }
    }
    try {
      this.assert3DQuantitativeAllowed(action)
      return { ok: true, value: fn ? fn() : undefined }
    } catch (err) {
      if (err instanceof ViewerCapabilityError) {
        return {
          ok: false,
          code: err.code,
          message: sanitizePublicMessage(
            err.message,
            DEFAULT_QUALITY_REASON_FALLBACK,
          ),
        }
      }
      throw err
    }
  }

  assertWritable(operation: string): never {
    throw new ClinMeshReadOnlyError(operation)
  }

  editMask(_params?: unknown): never {
    throw new ClinMeshReadOnlyError("editMask")
  }

  mutateMask(_params?: unknown): never {
    throw new ClinMeshReadOnlyError("mutateMask")
  }

  applyStroke(_params?: unknown): never {
    throw new ClinMeshReadOnlyError("applyStroke")
  }

  createDraft(_params?: unknown): never {
    throw new ClinMeshReadOnlyError("createDraft")
  }

  persistMeasurement(_params?: unknown): never {
    throw new ClinMeshReadOnlyError("persistMeasurement")
  }

  saveMeasurement(_params?: unknown): never {
    throw new ClinMeshReadOnlyError("saveMeasurement")
  }

  saveScene(_params?: unknown): never {
    throw new ClinMeshReadOnlyError("saveScene")
  }

  // --- Inspection, Telemetry & Deterministic Teardown ---

  subscribe(listener: (snapshot: ClinMeshTier2Snapshot) => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getViewer(): ViewerController {
    return this.viewer
  }

  getFrameShownEvents(): readonly ClinMeshFrameShownEvent[] {
    return [...this.frameShownEvents]
  }

  getIsolatedLateEvents(): readonly ClinMeshIsolatedLateEvent[] {
    return [...this.isolatedLateEvents]
  }

  getTelemetry(): ClinMeshTier2Telemetry {
    const vt = this.viewer.getTelemetrySnapshot()
    // Report live underlying cache bytes honestly even post-dispose so any leak fails assertions
    const cachedBytes =
      vt.imageCacheBytes + vt.sharedVolumeBytes + vt.cornerstoneCacheBytes
    const activeListenerCount = this.disposed
      ? vt.activeListenerCount
      : vt.activeListenerCount + this.listeners.size

    return {
      volumeBackingMode: vt.volumeBackingMode,
      volumeBackingStage: vt.volumeBackingStage,
      activeViewportCount: vt.activeViewportCount,
      activeListenerCount,
      activeToolAnnotationCount: vt.activeToolAnnotationCount,
      activeToolGroupCount: vt.activeToolGroupCount,
      cachedBytes,
      imageCacheBytes: vt.imageCacheBytes,
      sharedVolumeBytes: vt.sharedVolumeBytes,
      cornerstoneCacheBytes: vt.cornerstoneCacheBytes,
      gpuTextureBytes: vt.gpuTextureBytes,
      cachedVolumeCount: vt.cachedVolumeCount,
      cornerstoneCachedVolumeCount: vt.cornerstoneCachedVolumeCount,
      totalCpuBufferBytes: vt.totalCpuBufferBytes,
      hydratedSliceCount: vt.hydratedSliceCount,
      totalSliceCount: vt.totalSliceCount,
      fetchMetrics: vt.fetchMetrics,
    }
  }

  getSnapshot(): ClinMeshTier2Snapshot {
    const vState = this.viewer.snapshot()
    const telemetry = this.getTelemetry()
    const is2DOnly =
      vState.geometryCapability === "2d-only" ||
      (this.status === "loading" && this.loading2DOnly)

    let orientationLabels: PlaneOrientationLabels
    if (is2DOnly) {
      orientationLabels = { ...CLINMESH_TWO_D_ORIENTATION_LABELS }
    } else if (
      this.status === "ready" &&
      vState.geometryCapability === "3d-regular-grid"
    ) {
      orientationLabels = { ...vState.planes[this.activePlane].orientationLabels }
    } else {
      orientationLabels = { ...NEUTRAL_ORIENTATION_LABELS }
    }

    const exec = this.activeExec
    const tupleKey = exec
      ? makeTupleKey(exec.encounterId, exec.authorizationEpoch, exec.studyId)
      : null
    const canOperate = !this.revoked && !this.disposed
    const safeVolumeName = vState.volumeName
      ? sanitizePublicMessage(vState.volumeName, "Chest CT")
      : null
    const safeBlockMessage = vState.capabilities.blockReasonMessage
      ? sanitizePublicMessage(
          vState.capabilities.blockReasonMessage,
          DEFAULT_QUALITY_REASON_FALLBACK,
        )
      : null

    return {
      readOnly: true,
      status: this.status,
      disposed: this.disposed,
      revoked: this.revoked,
      revocationReason: this.revocationReason,
      encounterId: exec?.encounterId ?? null,
      authorizationEpoch: exec?.authorizationEpoch ?? null,
      studyId: exec?.studyId ?? null,
      volumeRef: exec ? { ...exec.volumeRef } : null,
      volumeName: safeVolumeName,
      layout: vState.layout,
      activePlane: this.activePlane,
      geometryMode: vState.geometryCapability,
      is2DOnly,
      missingGeometryFields: [...vState.missingGeometryFields],
      orientationLabels,
      windowLevel: resolveWindowLevelFromViewer(vState),
      sliceIndex: vState.planes[this.activePlane].sliceIndex,
      sliceCount: vState.planes[this.activePlane].sliceCount,
      crosshair: vState.crosshair,
      frameShownCount: this.frameShownTotalCount,
      frameShownForActiveTuple:
        tupleKey !== null && this.shownTupleKeys.has(tupleKey),
      isolatedLateEventCount: this.isolatedLateEventTotalCount,
      isolatedLateEvents: [...this.isolatedLateEvents],
      capabilities: {
        canView2D: canOperate && vState.capabilities.canView2D,
        canViewMpr3D: canOperate && vState.capabilities.canViewMpr3D,
        canEdit: false,
        canMeasure3D: canOperate && vState.capabilities.canMeasure3D,
        canObserveQuantitative:
          canOperate && vState.capabilities.canObserveQuantitative,
        blockReasonCode: vState.capabilities.blockReasonCode,
        blockReasonMessage: safeBlockMessage,
      },
      lastError: this.lastError ? { ...this.lastError } : null,
      telemetry,
    }
  }

  destroy(): void {
    this.dispose()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.status = "disposed"
    this.loading2DOnly = false
    this.invalidateActiveExecution("disposed")
    this.activeExec = null

    if (this.viewerUnsub) {
      this.viewerUnsub()
      this.viewerUnsub = null
    }
    this.viewer.dispose()

    const finalSubscribers = [...this.listeners]
    this.listeners.clear()
    if (finalSubscribers.length > 0) {
      const snap = this.getSnapshot()
      for (const listener of finalSubscribers) {
        listener(snap)
      }
    }
  }

  // --- Internal Helpers ---

  private is2DOnlyMode(): boolean {
    return this.viewer.snapshot().geometryCapability === "2d-only"
  }

  private assertNot2DOnly(
    message: string,
    action: "measure-3d" | "observe-quantitative" = "measure-3d",
  ): void {
    if (this.is2DOnlyMode()) {
      throw new ViewerCapabilityError("MISSING_3D_GEOMETRY", action, message)
    }
  }

  private isExecStale(exec: EncounterExecutionContext): boolean {
    return this.disposed || !exec.active || this.activeExec !== exec
  }

  private invalidateActiveExecution(reason: ClinMeshLateEventReason): void {
    const exec = this.activeExec
    if (!exec) return
    exec.active = false
    if (!exec.invalidationReason) {
      exec.invalidationReason = reason
    }
    if (!exec.abortController.signal.aborted) {
      exec.abortController.abort()
    }
  }

  private reportEncounterError(
    exec: EncounterExecutionContext,
    code: string,
    rawMessage: string,
    fallback: string,
  ): ClinMeshPublicError {
    if (exec.errorReported && this.lastError) {
      return this.lastError
    }
    exec.errorReported = true
    const publicErr: ClinMeshPublicError = {
      code,
      message: sanitizePublicMessage(rawMessage, fallback),
      encounterId: exec.encounterId,
      authorizationEpoch: exec.authorizationEpoch,
      studyId: exec.studyId,
    }
    this.lastError = publicErr
    this.status = "error"
    this.onErrorCb?.(publicErr)
    this.emit()
    return publicErr
  }

  private recordIsolatedLateEvent(
    exec: EncounterExecutionContext,
    sliceIndex?: number,
  ): void {
    const reason: ClinMeshLateEventReason =
      exec.invalidationReason ?? (this.disposed ? "disposed" : "stale-epoch")
    const entry: ClinMeshIsolatedLateEvent = {
      encounterId: exec.encounterId,
      authorizationEpoch: exec.authorizationEpoch,
      studyId: exec.studyId,
      ...(sliceIndex !== undefined ? { sliceIndex } : {}),
      reason,
      timestampIso: new Date().toISOString(),
    }
    this.isolatedLateEventTotalCount += 1
    this.isolatedLateEvents.push(entry)
    if (this.isolatedLateEvents.length > MAX_EVENT_HISTORY) {
      this.isolatedLateEvents.shift()
    }
    this.onIsolatedLateEventCb?.(entry)
    if (!this.disposed) {
      this.emit()
    }
  }

  private wrapDataSourceForExecution(
    baseSource: ViewerDataSource,
    exec: EncounterExecutionContext,
    force2DOnly: boolean,
    explicitGrid?: RegularGrid | null,
  ): ViewerDataSource {
    const runGuarded = <T>(
      sliceIndex: number | undefined,
      invoke: (signal: AbortSignal) => Promise<T>,
      callerSignal?: AbortSignal,
    ): Promise<T> => {
      if (this.isExecStale(exec)) {
        return Promise.reject(
          createAbortError(
            "Superseded encounter request aborted before dispatch.",
          ),
        )
      }
      const linked = createLinkedAbort(exec.abortController.signal, callerSignal)
      let rawPromise: Promise<T>
      try {
        rawPromise = invoke(linked.signal)
      } catch (err) {
        linked.cleanup()
        if (this.isExecStale(exec)) {
          if (!isAbortLikeError(err)) {
            this.recordIsolatedLateEvent(exec, sliceIndex)
          }
          return Promise.reject(
            createAbortError("Superseded encounter error isolated."),
          )
        }
        return Promise.reject(err)
      }

      return rawPromise.then(
        (val) => {
          linked.cleanup()
          if (this.isExecStale(exec)) {
            this.recordIsolatedLateEvent(exec, sliceIndex)
            throw createAbortError(
              "Late response from superseded encounter isolated.",
            )
          }
          return val
        },
        (err) => {
          linked.cleanup()
          if (this.isExecStale(exec)) {
            if (!isAbortLikeError(err)) {
              this.recordIsolatedLateEvent(exec, sliceIndex)
            }
            throw createAbortError(
              "Late error from superseded encounter isolated.",
            )
          }
          throw err
        },
      )
    }

    return {
      id: `clinmesh-guarded:${exec.studySessionId}`,
      projectId: baseSource.projectId ?? null,
      workspaceId: baseSource.workspaceId ?? null,
      authSessionId: exec.studySessionId,
      permissions: CLINMESH_READONLY_PERMISSIONS,

      async getVolumeMetadata(vol, opts) {
        const rawDesc = await runGuarded(
          undefined,
          (sig) => baseSource.getVolumeMetadata(vol, { signal: sig }),
          opts?.signal,
        )
        const sanitizedBase: ViewerVolumeDescriptor = {
          ...rawDesc,
          ...(rawDesc.name !== undefined
            ? {
                name: sanitizePublicMessage(
                  rawDesc.name,
                  `Chest CT (${exec.studyId})`,
                ),
              }
            : {}),
          ...(rawDesc.qualityReason !== undefined
            ? {
                qualityReason: sanitizePublicMessage(
                  rawDesc.qualityReason,
                  DEFAULT_QUALITY_REASON_FALLBACK,
                ),
              }
            : {}),
        }
        const candidateGrid =
          explicitGrid !== undefined ? explicitGrid : sanitizedBase.grid
        const validGrid =
          force2DOnly || sanitizedBase.geometryCapability === "2d-only"
            ? null
            : tryValidateRegularGrid(candidateGrid)

        if (!validGrid) {
          return {
            ...sanitizedBase,
            geometryCapability: "2d-only",
            grid: null,
            twoDDescriptor: deriveTwoDDescriptor(sanitizedBase),
          }
        }
        return {
          ...sanitizedBase,
          geometryCapability: "3d-regular-grid",
          grid: validGrid,
        }
      },

      async readAxialSlice(vol, sliceIndex, opts) {
        const slice = await runGuarded(
          sliceIndex,
          (sig) => baseSource.readAxialSlice(vol, sliceIndex, { signal: sig }),
          opts?.signal,
        )
        return sanitizeSliceMetadata(slice)
      },

      ...(baseSource.readAxialSliceBatch
        ? {
            async readAxialSliceBatch(vol, sliceIndices, opts) {
              const slices = await runGuarded(
                sliceIndices[0],
                (sig) =>
                  baseSource.readAxialSliceBatch!(vol, sliceIndices, {
                    signal: sig,
                  }),
                opts?.signal,
              )
              return slices.map(sanitizeSliceMetadata)
            },
          }
        : {}),

      ...(baseSource.getSegmentationMetadata
        ? {
            getSegmentationMetadata(seg, opts) {
              return runGuarded(
                undefined,
                (sig) =>
                  baseSource.getSegmentationMetadata!(seg, { signal: sig }),
                opts?.signal,
              )
            },
          }
        : {}),

      ...(baseSource.readSegmentMaskSlice
        ? {
            readSegmentMaskSlice(seg, segmentId, sliceIndex, opts) {
              return runGuarded(
                sliceIndex,
                (sig) =>
                  baseSource.readSegmentMaskSlice!(seg, segmentId, sliceIndex, {
                    signal: sig,
                  }),
                opts?.signal,
              )
            },
          }
        : {}),

      ...(baseSource.readSegmentMaskVolume
        ? {
            readSegmentMaskVolume(seg, segmentId, opts) {
              return runGuarded(
                undefined,
                (sig) =>
                  baseSource.readSegmentMaskVolume!(seg, segmentId, {
                    signal: sig,
                  }),
                opts?.signal,
              )
            },
          }
        : {}),
    }
  }

  private handleViewerFirstFrame(ev: FirstFrameEvent): void {
    if (this.disposed || this.revoked) return
    const exec = this.activeExec
    if (!exec || !exec.active || exec.abortController.signal.aborted) return
    if (ev.studySessionId !== exec.studySessionId) return
    // Strictly require verified-lossless calibrated pixels (blocks lossy-placeholder,
    // incomplete-frames, and stale-mapping from emitting calibrated onFrameShown)
    if (ev.frameQuality !== "verified-lossless" || ev.byteLength <= 0) return
    // Confirm real calibrated pixels have been painted onto the axial viewport canvas
    if (!this.viewer.getCanvasPixelRgba("axial", 0, 0)) return

    const tupleKey = makeTupleKey(
      exec.encounterId,
      exec.authorizationEpoch,
      exec.studyId,
    )
    if (exec.frameShownEmitted || this.shownTupleKeys.has(tupleKey)) {
      return
    }
    exec.frameShownEmitted = true
    this.shownTupleKeys.add(tupleKey)
    this.loading2DOnly = false
    this.status = "ready"

    const shownEvent: ClinMeshFrameShownEvent = {
      encounterId: exec.encounterId,
      authorizationEpoch: exec.authorizationEpoch,
      studyId: exec.studyId,
      volumeRef: { id: ev.volume.id, revision: ev.volume.revision },
      sliceIndex: ev.sliceIndex,
      geometryMode: ev.geometryCapability,
      orientationLabels:
        ev.geometryCapability === "2d-only"
          ? { ...CLINMESH_TWO_D_ORIENTATION_LABELS }
          : { ...ev.orientationLabels },
      windowLevel: resolveWindowLevelFromViewer(this.viewer.snapshot()),
      firstFrameMs: ev.firstFrameMs,
      byteLength: ev.byteLength,
      calibrated: true,
      timestampIso: new Date().toISOString(),
    }
    this.frameShownTotalCount += 1
    this.frameShownEvents.push(shownEvent)
    if (this.frameShownEvents.length > MAX_EVENT_HISTORY) {
      this.frameShownEvents.shift()
    }
    this.onFrameShownCb?.(shownEvent)
  }

  private handleViewerError(ev: ViewerErrorEvent): void {
    if (this.disposed || this.revoked) return
    const exec = this.activeExec
    if (!exec || ev.studySessionId !== exec.studySessionId) return
    this.loading2DOnly = false
    this.reportEncounterError(
      exec,
      ev.code,
      ev.message,
      "ClinMesh chest CT viewer encountered an error.",
    )
  }

  private emit(): void {
    if (this.disposed || this.listeners.size === 0) return
    const snap = this.getSnapshot()
    for (const listener of this.listeners) {
      listener(snap)
    }
  }
}

export function createClinMeshTier2Viewer(
  options: ClinMeshTier2ViewerOptions,
): ClinMeshChestCtAdapter {
  return new ClinMeshChestCtAdapter(options)
}
