import {
  type ArtifactRef,
  type RegularGrid,
  type StrokeObservationMapping,
  type StrokeOperation,
  type Vec2,
  type Vec3,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import { validateRegularGrid, voxelToWorldLPS } from "@medical-spatial/spatial"
import {
  type BackpressureReason,
  type CommitErrorInfo,
  DEFAULT_MAX_UNCONFIRMED_BYTES,
  DEFAULT_MAX_UNCONFIRMED_STROKES,
  type DraftQueueDetailedStatus,
  type DraftQueueSnapshot,
  type EmbedApplyStrokeReceipt,
  type EmbedApplyStrokeRequest,
  type EmbedDraftInspectReceipt,
  type EnqueueStrokeResult,
  type FlushActionKind,
  type HostSaveStatus,
  StrokeCommitQueue,
  type StrokeQueueEvent,
  estimateStrokePayloadBytes,
} from "./stroke-commit-queue.js"
import type {
  ViewerAxialSliceData,
  ViewerMaskSliceData,
  ViewerSegmentationDescriptor,
  ViewerVolumeDescriptor,
} from "./viewer-types.js"

export type EmbedStrokeTool = "brush" | "erase"

export interface EmbedCreateDraftRequest {
  readonly base: ArtifactRef
  readonly draftId?: string
  readonly idempotencyKey: string
}

export interface EmbedCreateDraftReceipt {
  readonly draft: {
    readonly draftId: string
    readonly base: ArtifactRef
    readonly baseApproved: ArtifactRef | null
    readonly head: ArtifactRef
    readonly status?: string
  }
  readonly head: ArtifactRef
  readonly base: ArtifactRef
  readonly baseApproved: ArtifactRef | null
  readonly replayed?: boolean
}

export interface EmbedDraftUndoRequest {
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly commandId?: string
  readonly idempotencyKey: string
}

export interface EmbedDraftUndoReceipt {
  readonly draftId: string
  readonly commandId: string
  readonly changed: boolean
  readonly noChange: boolean
  readonly reason?: string
  readonly previousHead: ArtifactRef
  readonly head: ArtifactRef
  readonly addedVoxels: number
  readonly removedVoxels: number
  readonly netDeltaVoxels: number
  readonly undoDepthRemaining?: number
  readonly redoDepthAvailable?: number
  readonly contentDigestSha256?: string
  readonly segmentationLogicalDigestSha256?: string
}

export interface EmbedDraftRedoRequest {
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly commandId?: string
  readonly idempotencyKey: string
}

export interface EmbedDraftRedoReceipt {
  readonly draftId: string
  readonly commandId: string
  readonly changed: boolean
  readonly noChange: boolean
  readonly previousHead: ArtifactRef
  readonly head: ArtifactRef
  readonly addedVoxels: number
  readonly removedVoxels: number
  readonly netDeltaVoxels: number
  readonly undoDepthRemaining?: number
  readonly redoDepthAvailable?: number
  readonly contentDigestSha256?: string
  readonly segmentationLogicalDigestSha256?: string
}

/**
 * Authorized read & commit capabilities injected by the host application.
 * The embeddable editor never accesses raw credentials, server internals, or Node APIs.
 */
export interface EmbedEditorAdapter {
  readonly id?: string
  readonly workspaceId?: string | null
  readonly projectId?: string | null
  readonly readOnly?: boolean
  readonly permissions?: readonly string[]
  readVolumeMetadata(
    volume: ArtifactRef,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ViewerVolumeDescriptor>
  readAxialSlice(
    volume: ArtifactRef,
    sliceIndex: number,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ViewerAxialSliceData>
  readSegmentationMetadata(
    segmentation: ArtifactRef,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ViewerSegmentationDescriptor>
  readSegmentMaskSlice(
    segmentation: ArtifactRef,
    segmentId: string,
    sliceIndex: number,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ViewerMaskSliceData>
  createDraft(
    input: EmbedCreateDraftRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<EmbedCreateDraftReceipt>
  applyStroke(
    input: EmbedApplyStrokeRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<EmbedApplyStrokeReceipt>
  undo?(
    input: EmbedDraftUndoRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<EmbedDraftUndoReceipt>
  redo?(
    input: EmbedDraftRedoRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<EmbedDraftRedoReceipt>
  inspectDraft?(
    draftId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<EmbedDraftInspectReceipt>
}

export interface EmbedEditorSegmentInfo {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly colorRgb: readonly [number, number, number]
  readonly voxelCount: number
  readonly visible: boolean
  readonly opacity: number
}

export interface EmbedDraftRecordState {
  readonly draftId: string
  readonly studySessionId: string
  readonly volumeRef: ArtifactRef
  readonly base: ArtifactRef
  readonly confirmedHead: ArtifactRef
  readonly lastReceipt: EmbedApplyStrokeReceipt | null
  readonly receipts: readonly EmbedApplyStrokeReceipt[]
  readonly totalAddedVoxels: number
  readonly totalRemovedVoxels: number
  readonly isolatedUpdatesCount: number
}

export interface IsolatedDraftReceiptRecord {
  readonly draftId: string
  readonly originStudySessionId: string | null
  readonly activeStudySessionId: string | null
  readonly activeDraftId: string | null
  readonly commandId: string
  readonly head: ArtifactRef
  readonly timestampMs: number
}

export type EmbedEditorEventType =
  | "pointerdown"
  | "previewUpdated"
  | "commitQueued"
  | "commitStarted"
  | "commitSucceeded"
  | "commitFailed"
  | "commitRetryStarted"
  | "commitDiscarded"
  | "reconciled"
  | "backpressureChanged"
  | "strokeRejected"
  | "actionFlushStarted"
  | "actionFlushCompleted"
  | "actionFlushBlocked"
  | "undoSucceeded"
  | "redoSucceeded"
  | "studySwitched"
  | "disposed"

export interface EmbedEditorEvent {
  readonly type: EmbedEditorEventType
  readonly timestampMs: number
  readonly studySessionId: string | null
  readonly draftId: string | null
  readonly commandId?: string
  readonly idempotencyKey?: string
  readonly head?: ArtifactRef | null
  readonly previousHead?: ArtifactRef | null
  readonly pointCount?: number
  readonly previewPixelCount?: number
  readonly isolatedToBackgroundDraft?: boolean
  readonly backpressurePaused?: boolean
  readonly backpressureReason?: BackpressureReason
  readonly oversizedStaging?: boolean
  readonly unconfirmedCount?: number
  readonly unconfirmedBytes?: number
  readonly action?: FlushActionKind
  readonly reason?: string
  readonly error?: CommitErrorInfo
  readonly receipt?: EmbedApplyStrokeReceipt
  readonly observation?: StrokeObservationMapping
}

export interface EmbedEditorState {
  readonly mounted: boolean
  readonly disposed: boolean
  readonly readOnly: boolean
  readonly studySessionId: string | null
  readonly studyGeneration: number
  readonly workspaceId: string | null
  readonly projectId: string | null
  readonly volumeRef: ArtifactRef | null
  readonly volumeName: string | null
  readonly segmentationRef: ArtifactRef | null
  readonly draftId: string | null
  readonly draftBase: ArtifactRef | null
  readonly draftHead: ArtifactRef | null
  readonly sliceIndex: number
  readonly sliceCount: number
  readonly viewportRevision: number
  readonly observation: StrokeObservationMapping | null
  readonly tool: EmbedStrokeTool
  readonly radiusMm: number
  readonly selectedSegmentId: string | null
  readonly segments: readonly EmbedEditorSegmentInfo[]
  readonly windowLevel: { readonly width: number; readonly level: number }
  readonly activeStrokeInProgress: boolean
  readonly activeStrokePointCount: number
  readonly previewPixelCount: number
  readonly unconfirmedPreviewCount: number
  readonly dirty: boolean
  readonly status: HostSaveStatus
  readonly detailedStatus: DraftQueueDetailedStatus
  readonly inFlightCommandId: string | null
  readonly unconfirmedCount: number
  readonly unconfirmedBytes: number
  readonly maxUnconfirmedStrokes: number
  readonly maxUnconfirmedBytes: number
  readonly backpressurePaused: boolean
  readonly backpressureReason: BackpressureReason
  readonly oversizedStaging: boolean
  readonly lastReceipt: EmbedApplyStrokeReceipt | null
  readonly lastError: CommitErrorInfo | null
  readonly isolatedDraftReceiptCount: number
  readonly isolatedDraftReceipts: readonly IsolatedDraftReceiptRecord[]
  readonly activeListenerCount: number
  readonly httpCommitCallsDuringDrag: number
}

export interface MountEmbedEditorOptions {
  readonly container: HTMLElement
  readonly adapter: EmbedEditorAdapter
  readonly signal?: AbortSignal
  readonly maxUnconfirmedStrokes?: number
  readonly maxUnconfirmedBytes?: number
  readonly commitTimeoutMs?: number
  readonly windowWidth?: number
  readonly windowLevel?: number
  readonly initialTool?: EmbedStrokeTool
  readonly initialRadiusMm?: number
  readonly onStateChange?: (state: EmbedEditorState) => void
  readonly onEvent?: (event: EmbedEditorEvent) => void
}

export interface OpenEmbedStudyOptions {
  readonly volume: ArtifactRef
  readonly segmentation: ArtifactRef
  readonly draftId?: string
  readonly draftHead?: ArtifactRef
  readonly autoCreateDraft?: boolean
  readonly segmentId?: string
  readonly sliceIndex?: number
  readonly studySessionId?: string
  readonly adapter?: EmbedEditorAdapter
}

interface PixelBbox {
  minU: number
  minV: number
  maxU: number
  maxV: number
}

interface ActiveStrokeCapture {
  readonly draftId: string
  readonly pinnedDraftHead: ArtifactRef
  readonly segmentId: string
  readonly tool: EmbedStrokeTool
  readonly operation: StrokeOperation
  readonly radiusMm: number
  readonly observation: StrokeObservationMapping
  readonly studySessionId: string
  readonly studyGeneration: number
  readonly pointsPixel: Vec2[]
  readonly pointsLPS: Vec3[]
  readonly previewMask: Uint8Array
  previewPixelCount: number
  bbox: PixelBbox | null
  readonly width: number
  readonly height: number
  readonly startedAtMs: number
  readonly payloadBytesOverride?: number
}

interface UnconfirmedPreviewItem {
  readonly commandId: string
  readonly draftId: string
  readonly segmentId: string
  readonly operation: StrokeOperation
  readonly sliceIndex: number
  readonly width: number
  readonly height: number
  readonly mask: Uint8Array
  readonly pixelCount: number
  readonly bbox: PixelBbox | null
  readonly pointsPixel: readonly Vec2[]
}

interface InternalDraftRecord {
  readonly draftId: string
  readonly studySessionId: string
  readonly volumeRef: ArtifactRef
  readonly base: ArtifactRef
  confirmedHead: ArtifactRef
  lastReceipt: EmbedApplyStrokeReceipt | null
  readonly receipts: EmbedApplyStrokeReceipt[]
  totalAddedVoxels: number
  totalRemovedVoxels: number
  isolatedUpdatesCount: number
}

interface InternalSegmentState {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly colorRgb: [number, number, number]
  voxelCount: number
  visible: boolean
  opacity: number
}

const MAX_EVENT_LOG = 250
const MAX_ISOLATED_HISTORY = 50
const MAX_STROKE_POINTS = 4096

let nextEditorInstanceId = 1

function nowMs(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? Math.round(performance.now() * 100) / 100
    : Date.now()
}

function roundCoord(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6
  return rounded === 0 ? 0 : rounded
}

function createId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`
}

function computeAxialObservation(
  grid: RegularGrid,
  sliceIndex: number,
  viewportRevision: number,
  sourceRevision: ArtifactRef | null,
): StrokeObservationMapping {
  const m = grid.voxelToWorld
  const originLPS = voxelToWorldLPS(grid, [0, 0, sliceIndex])
  const stepULPS: Vec3 = [
    roundCoord(m[0]),
    roundCoord(m[4]),
    roundCoord(m[8]),
  ]
  const stepVLPS: Vec3 = [
    roundCoord(m[1]),
    roundCoord(m[5]),
    roundCoord(m[9]),
  ]
  return {
    observationId: `obs-ax-z${sliceIndex}-v${viewportRevision}`,
    viewportRevision,
    expectedViewportRevision: viewportRevision,
    ...(sourceRevision ? { sourceRevision: { ...sourceRevision } } : {}),
    plane: "axial",
    sliceIndex,
    frameId: grid.spatial.frameId,
    originLPS,
    stepULPS,
    stepVLPS,
    widthPx: grid.dimensionsXYZ[0],
    heightPx: grid.dimensionsXYZ[1],
    pixelConvention: "zero-based pixel center",
  }
}

function pixelToLpsWithObservation(
  obs: StrokeObservationMapping,
  u: number,
  v: number,
): Vec3 {
  return [
    roundCoord(obs.originLPS[0] + u * obs.stepULPS[0] + v * obs.stepVLPS[0]),
    roundCoord(obs.originLPS[1] + u * obs.stepULPS[1] + v * obs.stepVLPS[1]),
    roundCoord(obs.originLPS[2] + u * obs.stepULPS[2] + v * obs.stepVLPS[2]),
  ]
}

function vec3Norm(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2])
}

/**
 * Rasterizes a stroke segment in physical mm onto a 2D axial preview bitmap.
 * Uses the pinned observation mapping so preview closely matches Core's LPS rasterizer
 * while remaining strictly local (zero HTTP calls).
 */
function rasterizeSegmentPreviewMm(
  mask: Uint8Array,
  width: number,
  height: number,
  obs: StrokeObservationMapping,
  p0: Vec2,
  p1: Vec2,
  radiusMm: number,
): { readonly addedCount: number; readonly bbox: PixelBbox | null } {
  const spacingU = Math.max(1e-6, vec3Norm(obs.stepULPS))
  const spacingV = Math.max(1e-6, vec3Norm(obs.stepVLPS))
  const padU = Math.ceil(radiusMm / spacingU) + 1
  const padV = Math.ceil(radiusMm / spacingV) + 1

  const minU = Math.max(0, Math.floor(Math.min(p0[0], p1[0])) - padU)
  const maxU = Math.min(width - 1, Math.ceil(Math.max(p0[0], p1[0])) + padU)
  const minV = Math.max(0, Math.floor(Math.min(p0[1], p1[1])) - padV)
  const maxV = Math.min(height - 1, Math.ceil(Math.max(p0[1], p1[1])) + padV)

  const a = pixelToLpsWithObservation(obs, p0[0], p0[1])
  const b = pixelToLpsWithObservation(obs, p1[0], p1[1])
  const abx = b[0] - a[0]
  const aby = b[1] - a[1]
  const abz = b[2] - a[2]
  const abLenSq = abx * abx + aby * aby + abz * abz
  const rSq = radiusMm * radiusMm

  let addedCount = 0
  let hitMinU = width
  let hitMinV = height
  let hitMaxU = -1
  let hitMaxV = -1

  for (let v = minV; v <= maxV; v += 1) {
    const rowOff = v * width
    for (let u = minU; u <= maxU; u += 1) {
      if (mask[rowOff + u] === 1) continue
      const wx = obs.originLPS[0] + u * obs.stepULPS[0] + v * obs.stepVLPS[0]
      const wy = obs.originLPS[1] + u * obs.stepULPS[1] + v * obs.stepVLPS[1]
      const wz = obs.originLPS[2] + u * obs.stepULPS[2] + v * obs.stepVLPS[2]

      let t = 0
      if (abLenSq > 1e-12) {
        t = ((wx - a[0]) * abx + (wy - a[1]) * aby + (wz - a[2]) * abz) / abLenSq
        if (t < 0) t = 0
        else if (t > 1) t = 1
      }
      const dx = wx - (a[0] + t * abx)
      const dy = wy - (a[1] + t * aby)
      const dz = wz - (a[2] + t * abz)
      if (dx * dx + dy * dy + dz * dz <= rSq) {
        mask[rowOff + u] = 1
        addedCount += 1
        if (u < hitMinU) hitMinU = u
        if (u > hitMaxU) hitMaxU = u
        if (v < hitMinV) hitMinV = v
        if (v > hitMaxV) hitMaxV = v
      }
    }
  }

  return {
    addedCount,
    bbox:
      addedCount > 0
        ? { minU: hitMinU, minV: hitMinV, maxU: hitMaxU, maxV: hitMaxV }
        : null,
  }
}

function mergeBbox(a: PixelBbox | null, b: PixelBbox | null): PixelBbox | null {
  if (!a) return b ? { ...b } : null
  if (!b) return { ...a }
  return {
    minU: Math.min(a.minU, b.minU),
    minV: Math.min(a.minV, b.minV),
    maxU: Math.max(a.maxU, b.maxU),
    maxV: Math.max(a.maxV, b.maxV),
  }
}

function blendRgba(
  rgba: Uint8ClampedArray,
  idx: number,
  r: number,
  g: number,
  b: number,
  alpha: number,
): void {
  const p = idx * 4
  const inv = 1 - alpha
  rgba[p] = Math.round(r * alpha + rgba[p] * inv)
  rgba[p + 1] = Math.round(g * alpha + rgba[p + 1] * inv)
  rgba[p + 2] = Math.round(b * alpha + rgba[p + 2] * inv)
  rgba[p + 3] = 255
}

/**
 * Pure-vanilla, zero-React, zero-Studio embeddable annotation editor.
 *
 * Implements MS-23 / Plan §4.1, §4.4, §7.1–7.3, §11.3:
 * - Loaded on demand into an empty host DOM container
 * - Injected ONLY with authorized read & commit callbacks (`EmbedEditorAdapter`)
 * - pointerdown pins observation mapping & draft head
 * - pointermove updates ONLY local overlay preview (zero HTTP calls)
 * - pointerup enqueues into per-draft serial `StrokeCommitQueue`
 * - Official Core receipt reconciles local preview with authoritative mask
 * - Preserves uncommitted preview on failure/timeout/conflict with exact same-key retry
 * - Isolates late responses strictly to their originating draft/study on study switch
 * - Full clean unmount / AbortSignal disposal with 0 leaked listeners or DOM children
 */
export class EmbedAnnotationEditor {
  private readonly instanceId: number
  private readonly container: HTMLElement
  private adapter: EmbedEditorAdapter
  private readonly hostSignal?: AbortSignal
  private readonly lifecycleAbort = new AbortController()
  private readonly queue: StrokeCommitQueue

  private readonly stateListeners = new Set<(state: EmbedEditorState) => void>()
  private readonly eventListeners = new Set<(event: EmbedEditorEvent) => void>()
  private readonly eventLog: EmbedEditorEvent[] = []
  private readonly draftRecordsById = new Map<string, InternalDraftRecord>()
  private readonly draftAdaptersById = new Map<string, EmbedEditorAdapter>()
  private readonly unconfirmedPreviewsByDraft = new Map<
    string,
    UnconfirmedPreviewItem[]
  >()
  private readonly isolatedDraftReceipts: IsolatedDraftReceiptRecord[] = []
  private readonly officialMasksBySegmentId = new Map<string, Uint8Array>()

  private readonly rootEl: HTMLDivElement
  private readonly canvasEl: HTMLCanvasElement
  private readonly overlayEl: HTMLCanvasElement
  private activePointerId: number | null = null
  private domListenersAttached = 0
  private hostAbortAttached = false

  private disposed = false
  private studyGeneration = 0
  private studySessionId: string | null = null
  private activeReadAbort: AbortController | null = null

  private volumeRef: ArtifactRef | null = null
  private volumeName: string | null = null
  private grid: RegularGrid | null = null
  private segmentationRef: ArtifactRef | null = null
  private activeDraftId: string | null = null
  private activeDraftBase: ArtifactRef | null = null
  private activeDraftHead: ArtifactRef | null = null

  private sliceIndex = 0
  private sliceCount = 0
  private viewportRevision = 0
  private currentObservation: StrokeObservationMapping | null = null
  private currentSliceData: ViewerAxialSliceData | null = null

  private segments: InternalSegmentState[] = []
  private selectedSegmentId: string | null = null
  private tool: EmbedStrokeTool
  private radiusMm: number
  private windowWidth: number
  private windowLevel: number

  private activeStroke: ActiveStrokeCapture | null = null
  private httpCommitCallsDuringDrag = 0
  private lastUndoRedoError: CommitErrorInfo | null = null
  private overlayImgData: ImageData | null = null
  private overlayRgba32: Uint32Array | null = null
  private lastOverlayDirtyRect: PixelBbox | null = null
  private pendingOverlayRafId: number | null = null
  private baseCanvasImgData: ImageData | null = null
  private baseWindowedRgba: Uint8ClampedArray | null = null
  private baseWindowedKey: {
    readonly slice: ViewerAxialSliceData
    readonly windowWidth: number
    readonly windowLevel: number
  } | null = null

  private readonly onHostAbort = () => {
    this.hostAbortAttached = false
    this.dispose()
  }

  constructor(options: MountEmbedEditorOptions) {
    this.instanceId = nextEditorInstanceId++
    this.container = options.container
    this.adapter = options.adapter
    this.hostSignal = options.signal
    this.tool = options.initialTool ?? "brush"
    this.radiusMm = Math.max(0.5, options.initialRadiusMm ?? 6)
    this.windowWidth = options.windowWidth ?? 400
    this.windowLevel = options.windowLevel ?? 40

    if (options.onStateChange) {
      this.stateListeners.add(options.onStateChange)
    }
    if (options.onEvent) {
      this.eventListeners.add(options.onEvent)
    }

    this.queue = new StrokeCommitQueue({
      maxUnconfirmedStrokes:
        options.maxUnconfirmedStrokes ?? DEFAULT_MAX_UNCONFIRMED_STROKES,
      maxUnconfirmedBytes:
        options.maxUnconfirmedBytes ?? DEFAULT_MAX_UNCONFIRMED_BYTES,
      commitTimeoutMs: options.commitTimeoutMs ?? 0,
      commitStroke: (req, opts) => {
        if (this.activeStroke) {
          this.httpCommitCallsDuringDrag += 1
        }
        const laneAdapter =
          this.draftAdaptersById.get(req.draftId) ?? this.adapter
        return laneAdapter.applyStroke(req, opts)
      },
      inspectDraft: async (draftId, opts) => {
        const laneAdapter =
          this.draftAdaptersById.get(draftId) ?? this.adapter
        if (!laneAdapter.inspectDraft) {
          throw new Error("inspectDraft not provided by host adapter.")
        }
        return laneAdapter.inspectDraft(draftId, opts)
      },
      onDraftStateChange: (snap) => {
        this.handleQueueStateChange(snap)
      },
      onEvent: (ev) => {
        this.handleQueueEvent(ev)
      },
    })

    this.rootEl = document.createElement("div")
    this.rootEl.className = "ms-embed-editor-root"
    this.rootEl.setAttribute("data-testid", "ms-embed-editor-root")
    this.rootEl.style.position = "relative"
    this.rootEl.style.display = "inline-block"
    this.rootEl.style.width = "100%"
    this.rootEl.style.maxWidth = "512px"
    this.rootEl.style.aspectRatio = "1 / 1"
    this.rootEl.style.background = "#04070c"
    this.rootEl.style.border = "1px solid #223248"
    this.rootEl.style.borderRadius = "6px"
    this.rootEl.style.overflow = "hidden"
    this.rootEl.style.userSelect = "none"
    this.rootEl.style.touchAction = "none"

    this.canvasEl = document.createElement("canvas")
    this.canvasEl.className = "ms-embed-editor-canvas"
    this.canvasEl.setAttribute("data-testid", "ms-embed-editor-canvas")
    this.canvasEl.width = 256
    this.canvasEl.height = 256
    this.canvasEl.style.display = "block"
    this.canvasEl.style.width = "100%"
    this.canvasEl.style.height = "100%"
    this.canvasEl.style.imageRendering = "pixelated"

    this.overlayEl = document.createElement("canvas")
    this.overlayEl.className = "ms-embed-editor-overlay"
    this.overlayEl.setAttribute("data-testid", "ms-embed-editor-overlay")
    this.overlayEl.width = 256
    this.overlayEl.height = 256
    this.overlayEl.style.position = "absolute"
    this.overlayEl.style.inset = "0"
    this.overlayEl.style.width = "100%"
    this.overlayEl.style.height = "100%"
    this.overlayEl.style.imageRendering = "pixelated"
    this.overlayEl.style.cursor = "crosshair"

    this.rootEl.append(this.canvasEl, this.overlayEl)

    if (this.hostSignal?.aborted) {
      this.disposed = true
      this.lifecycleAbort.abort()
      this.queue.dispose()
      this.container.replaceChildren()
      return
    }

    this.container.replaceChildren(this.rootEl)
    this.attachPointerListeners()

    if (this.hostSignal) {
      this.hostSignal.addEventListener("abort", this.onHostAbort, {
        once: true,
      })
      this.hostAbortAttached = true
    }
  }

  async openStudy(options: OpenEmbedStudyOptions): Promise<EmbedEditorState> {
    if (this.disposed) {
      return this.getEditorState()
    }

    const previousStudySessionId = this.studySessionId
    const previousDraftId = this.activeDraftId

    if (this.activeReadAbort) {
      this.activeReadAbort.abort()
    }
    const readAbort = new AbortController()
    this.activeReadAbort = readAbort

    if (options.adapter) {
      this.adapter = options.adapter
    }

    this.studyGeneration += 1
    const gen = this.studyGeneration
    const nextSessionId =
      options.studySessionId?.trim() ||
      `embed-study-${this.instanceId}-${gen}`
    this.studySessionId = nextSessionId

    // Clear any in-progress local drag on the previous study (not yet pointerup)
    this.activeStroke = null
    this.activePointerId = null
    this.lastUndoRedoError = null
    this.clearCachedRenderBuffers()

    this.volumeRef = { ...options.volume }
    this.segmentationRef = { ...options.segmentation }
    this.activeDraftId = null
    this.activeDraftBase = null
    this.activeDraftHead = null
    this.officialMasksBySegmentId.clear()
    this.currentSliceData = null
    this.segments = []
    this.selectedSegmentId = null

    const signal = readAbort.signal
    const volDesc = await this.adapter.readVolumeMetadata(options.volume, {
      signal,
    })
    if (this.disposed || gen !== this.studyGeneration) {
      return this.getEditorState()
    }

    if (!volDesc.grid) {
      throw new Error(
        "EmbedAnnotationEditor requires a validated 3D RegularGrid for quantitative annotation.",
      )
    }
    this.grid = validateRegularGrid(volDesc.grid)
    this.volumeName = volDesc.name ?? options.volume.id
    this.sliceCount = volDesc.grid.dimensionsXYZ[2]
    const requestedSlice =
      options.sliceIndex ??
      volDesc.initialSliceIndex ??
      volDesc.initialCrosshairVoxel?.[2] ??
      Math.floor(this.sliceCount / 2)
    this.sliceIndex = Math.max(
      0,
      Math.min(this.sliceCount - 1, Math.trunc(requestedSlice)),
    )

    const segDesc = await this.adapter.readSegmentationMetadata(
      options.segmentation,
      { signal },
    )
    if (this.disposed || gen !== this.studyGeneration) {
      return this.getEditorState()
    }

    this.segments = segDesc.segments.map((s) => ({
      segmentId: s.segmentId,
      segmentNumber: s.segmentNumber,
      label: s.label,
      colorRgb: [s.colorRgb[0], s.colorRgb[1], s.colorRgb[2]],
      voxelCount: s.voxelCount,
      visible: s.visible ?? true,
      opacity: s.opacity ?? (s.segmentNumber === 1 ? 0.36 : 0.72),
    }))
    this.selectedSegmentId =
      (options.segmentId &&
      this.segments.some((s) => s.segmentId === options.segmentId)
        ? options.segmentId
        : this.segments[0]?.segmentId) ?? null

    if (options.draftId) {
      let head = options.draftHead ?? options.segmentation
      let base = options.segmentation
      if (!options.draftHead && this.adapter.inspectDraft) {
        try {
          const inspected = await this.adapter.inspectDraft(options.draftId, {
            signal,
          })
          if (this.disposed || gen !== this.studyGeneration) {
            return this.getEditorState()
          }
          head = inspected.draft.head
          base = inspected.draft.base
        } catch {
          // Use provided segmentation ref as initial head if inspectDraft unavailable
        }
      }
      this.registerActiveDraft(options.draftId, base, head)
    } else if (options.autoCreateDraft) {
      await this.createDraft()
      if (this.disposed || gen !== this.studyGeneration) {
        return this.getEditorState()
      }
    }

    await this.loadCurrentSliceAndMasks(gen, signal)
    if (this.disposed || gen !== this.studyGeneration) {
      return this.getEditorState()
    }

    const finalHead = this.activeDraftHead as ArtifactRef | null
    this.emitEvent({
      type: "studySwitched",
      timestampMs: nowMs(),
      studySessionId: this.studySessionId,
      draftId: this.activeDraftId,
      head: finalHead ? { ...finalHead } : null,
      reason: previousStudySessionId
        ? `switched from ${previousStudySessionId} (draft=${previousDraftId ?? "none"})`
        : "initial study opened",
    })
    this.emitState()
    return this.getEditorState()
  }

  async createDraft(options?: {
    readonly draftId?: string
    readonly idempotencyKey?: string
  }): Promise<EmbedCreateDraftReceipt> {
    if (this.disposed) {
      throw new Error("EmbedAnnotationEditor is disposed.")
    }
    if (!this.segmentationRef || !this.volumeRef) {
      throw new Error("Open a study before creating a draft.")
    }
    const gen = this.studyGeneration
    const receipt = await this.adapter.createDraft(
      {
        base: { ...this.segmentationRef },
        ...(options?.draftId ? { draftId: options.draftId } : {}),
        idempotencyKey:
          options?.idempotencyKey?.trim() || createId("embed-draft-create"),
      },
      { signal: this.lifecycleAbort.signal },
    )
    if (this.disposed || gen !== this.studyGeneration) {
      return receipt
    }
    this.registerActiveDraft(receipt.draft.draftId, receipt.base, receipt.head)
    this.refreshObservation()
    this.emitState()
    return receipt
  }

  attachDraft(draftId: string, head: ArtifactRef, base?: ArtifactRef): void {
    if (this.disposed || !this.volumeRef) return
    this.registerActiveDraft(draftId, base ?? head, head)
    this.refreshObservation()
    this.emitState()
  }

  async setSlice(sliceIndex: number): Promise<EmbedEditorState> {
    if (this.disposed || !this.grid || !this.volumeRef) {
      return this.getEditorState()
    }
    const clamped = Math.max(
      0,
      Math.min(this.sliceCount - 1, Math.trunc(sliceIndex)),
    )
    if (clamped === this.sliceIndex && this.currentSliceData) {
      return this.getEditorState()
    }
    this.sliceIndex = clamped
    const gen = this.studyGeneration
    const signal = this.activeReadAbort?.signal ?? this.lifecycleAbort.signal
    await this.loadCurrentSliceAndMasks(gen, signal)
    if (this.disposed || gen !== this.studyGeneration) {
      return this.getEditorState()
    }
    this.emitState()
    return this.getEditorState()
  }

  setTool(tool: EmbedStrokeTool): void {
    if (this.disposed) return
    this.tool = tool
    this.emitState()
  }

  setRadiusMm(radiusMm: number): void {
    if (this.disposed) return
    if (!Number.isFinite(radiusMm) || radiusMm <= 0) return
    this.radiusMm = Math.min(200, Math.max(0.5, radiusMm))
    this.emitState()
  }

  setSelectedSegment(segmentId: string): void {
    if (this.disposed) return
    if (!this.segments.some((s) => s.segmentId === segmentId)) return
    this.selectedSegmentId = segmentId
    this.emitState()
  }

  setWindowLevel(width: number, level: number): void {
    if (this.disposed) return
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(level)) return
    this.windowWidth = width
    this.windowLevel = level
    this.renderCanvases()
    this.emitState()
  }

  /**
   * Begins a brush/erase stroke (pointerdown).
   * Pins current observation mapping and draft head; updates ONLY local preview (zero HTTP).
   */
  beginStroke(
    pixelXY: readonly [number, number],
    options?: { readonly payloadBytesOverride?: number },
  ): boolean {
    if (
      this.disposed ||
      !this.grid ||
      !this.currentObservation ||
      !this.activeDraftId ||
      !this.activeDraftHead ||
      !this.selectedSegmentId ||
      !this.studySessionId
    ) {
      this.emitEvent({
        type: "strokeRejected",
        timestampMs: nowMs(),
        studySessionId: this.studySessionId,
        draftId: this.activeDraftId,
        reason: "EDITOR_NOT_READY",
      })
      return false
    }

    const qSnap = this.queue.getDraftSnapshot(this.activeDraftId)
    if (qSnap.lastError) {
      this.emitEvent({
        type: "strokeRejected",
        timestampMs: nowMs(),
        studySessionId: this.studySessionId,
        draftId: this.activeDraftId,
        reason: "ERROR_RECOVERY_REQUIRED",
      })
      return false
    }
    if (qSnap.backpressurePaused || qSnap.oversizedStaging) {
      this.emitEvent({
        type: "strokeRejected",
        timestampMs: nowMs(),
        studySessionId: this.studySessionId,
        draftId: this.activeDraftId,
        reason: qSnap.oversizedStaging
          ? "OVERSIZED_STAGING_ACTIVE"
          : "BACKPRESSURE_PAUSED",
        backpressurePaused: qSnap.backpressurePaused,
        backpressureReason: qSnap.backpressureReason,
        oversizedStaging: qSnap.oversizedStaging,
        unconfirmedCount: qSnap.unconfirmedCount,
        unconfirmedBytes: qSnap.unconfirmedBytes,
      })
      return false
    }

    const width = this.grid.dimensionsXYZ[0]
    const height = this.grid.dimensionsXYZ[1]
    const u = Math.max(0, Math.min(width - 1, pixelXY[0]))
    const v = Math.max(0, Math.min(height - 1, pixelXY[1]))
    const pinnedObs: StrokeObservationMapping = {
      ...this.currentObservation,
      originLPS: [...this.currentObservation.originLPS] as Vec3,
      stepULPS: [...this.currentObservation.stepULPS] as Vec3,
      stepVLPS: [...this.currentObservation.stepVLPS] as Vec3,
      sourceRevision: { ...this.activeDraftHead },
    }
    const operation: StrokeOperation = this.tool === "erase" ? "erase" : "paint"
    const previewMask = new Uint8Array(width * height)
    const ptPx: Vec2 = [roundCoord(u), roundCoord(v)]
    const ptLps = pixelToLpsWithObservation(pinnedObs, ptPx[0], ptPx[1])

    const initialHit = rasterizeSegmentPreviewMm(
      previewMask,
      width,
      height,
      pinnedObs,
      ptPx,
      ptPx,
      this.radiusMm,
    )

    this.activeStroke = {
      draftId: this.activeDraftId,
      pinnedDraftHead: { ...this.activeDraftHead },
      segmentId: this.selectedSegmentId,
      tool: this.tool,
      operation,
      radiusMm: this.radiusMm,
      observation: pinnedObs,
      studySessionId: this.studySessionId,
      studyGeneration: this.studyGeneration,
      pointsPixel: [ptPx],
      pointsLPS: [ptLps],
      previewMask,
      previewPixelCount: initialHit.addedCount,
      bbox: initialHit.bbox,
      width,
      height,
      startedAtMs: nowMs(),
      payloadBytesOverride: options?.payloadBytesOverride,
    }

    this.renderOverlayOnly()
    const previewPixels = this.activeStroke.previewPixelCount
    this.emitEvent({
      type: "pointerdown",
      timestampMs: nowMs(),
      studySessionId: this.studySessionId,
      draftId: this.activeDraftId,
      head: { ...this.activeDraftHead },
      pointCount: 1,
      previewPixelCount: previewPixels,
      observation: pinnedObs,
    })
    this.emitEvent({
      type: "previewUpdated",
      timestampMs: nowMs(),
      studySessionId: this.studySessionId,
      draftId: this.activeDraftId,
      pointCount: 1,
      previewPixelCount: previewPixels,
    })
    this.emitState()
    return true
  }

  /**
   * Extends the active stroke (pointermove).
   * Updates ONLY local preview overlay — strictly ZERO HTTP calls!
   */
  moveStroke(
    pixelXY: readonly [number, number],
    options?: { readonly coalesceRender?: boolean },
  ): boolean {
    if (this.disposed || !this.activeStroke) return false
    const stroke = this.activeStroke
    if (stroke.pointsPixel.length >= MAX_STROKE_POINTS) return false

    const u = roundCoord(Math.max(0, Math.min(stroke.width - 1, pixelXY[0])))
    const v = roundCoord(Math.max(0, Math.min(stroke.height - 1, pixelXY[1])))
    const prev = stroke.pointsPixel[stroke.pointsPixel.length - 1]
    if (Math.hypot(u - prev[0], v - prev[1]) < 0.05) {
      return false
    }

    const ptPx: Vec2 = [u, v]
    const ptLps = pixelToLpsWithObservation(stroke.observation, u, v)
    stroke.pointsPixel.push(ptPx)
    stroke.pointsLPS.push(ptLps)

    const hit = rasterizeSegmentPreviewMm(
      stroke.previewMask,
      stroke.width,
      stroke.height,
      stroke.observation,
      prev,
      ptPx,
      stroke.radiusMm,
    )
    if (hit.addedCount > 0) {
      stroke.previewPixelCount += hit.addedCount
      stroke.bbox = mergeBbox(stroke.bbox, hit.bbox)
    }

    if (options?.coalesceRender) {
      this.scheduleOverlayRender()
    } else {
      this.renderOverlayOnly()
    }
    this.emitEvent({
      type: "previewUpdated",
      timestampMs: nowMs(),
      studySessionId: stroke.studySessionId,
      draftId: stroke.draftId,
      pointCount: stroke.pointsPixel.length,
      previewPixelCount: stroke.previewPixelCount,
    })
    this.emitState()
    return true
  }

  /**
   * Finalizes the active stroke (pointerup) and submits into the per-draft serial commit queue.
   */
  endStroke(options?: {
    readonly payloadBytesOverride?: number
    readonly commandId?: string
    readonly idempotencyKey?: string
  }): EnqueueStrokeResult | null {
    if (this.disposed || !this.activeStroke) return null
    const stroke = this.activeStroke
    this.activeStroke = null

    const payloadBytes =
      options?.payloadBytesOverride ??
      stroke.payloadBytesOverride ??
      estimateStrokePayloadBytes({
        segmentId: stroke.segmentId,
        operation: stroke.operation,
        plane: "axial",
        sliceIndex: stroke.observation.sliceIndex ?? this.sliceIndex,
        pointsLPS: stroke.pointsLPS,
        pointsPixel: stroke.pointsPixel,
        observation: stroke.observation,
        radiusMm: stroke.radiusMm,
      })

    const enqueueResult = this.queue.enqueue({
      draftId: stroke.draftId,
      segmentId: stroke.segmentId,
      operation: stroke.operation,
      plane: "axial",
      sliceIndex: stroke.observation.sliceIndex ?? this.sliceIndex,
      pointsLPS: stroke.pointsLPS,
      pointsPixel: stroke.pointsPixel,
      observation: stroke.observation,
      radiusMm: stroke.radiusMm,
      expectedFrameId: stroke.observation.frameId,
      ...(options?.commandId ? { commandId: options.commandId } : {}),
      ...(options?.idempotencyKey
        ? { idempotencyKey: options.idempotencyKey }
        : {}),
      payloadBytes,
      studySessionId: stroke.studySessionId,
    })

    if (enqueueResult.accepted && enqueueResult.commandId) {
      let list = this.unconfirmedPreviewsByDraft.get(stroke.draftId)
      if (!list) {
        list = []
        this.unconfirmedPreviewsByDraft.set(stroke.draftId, list)
      }
      list.push({
        commandId: enqueueResult.commandId,
        draftId: stroke.draftId,
        segmentId: stroke.segmentId,
        operation: stroke.operation,
        sliceIndex: stroke.observation.sliceIndex ?? this.sliceIndex,
        width: stroke.width,
        height: stroke.height,
        mask: stroke.previewMask,
        pixelCount: stroke.previewPixelCount,
        bbox: stroke.bbox ? { ...stroke.bbox } : null,
        pointsPixel: stroke.pointsPixel,
      })
    } else {
      this.emitEvent({
        type: "strokeRejected",
        timestampMs: nowMs(),
        studySessionId: stroke.studySessionId,
        draftId: stroke.draftId,
        reason: enqueueResult.rejectionReason ?? "BACKPRESSURE_PAUSED",
        backpressurePaused: enqueueResult.snapshot.backpressurePaused,
        backpressureReason: enqueueResult.snapshot.backpressureReason,
        oversizedStaging: enqueueResult.snapshot.oversizedStaging,
        unconfirmedCount: enqueueResult.snapshot.unconfirmedCount,
        unconfirmedBytes: enqueueResult.snapshot.unconfirmedBytes,
      })
    }

    this.renderOverlayOnly()
    this.emitState()
    return enqueueResult
  }

  cancelActiveStroke(): boolean {
    if (!this.activeStroke) return false
    this.activeStroke = null
    this.activePointerId = null
    this.renderOverlayOnly()
    this.emitState()
    return true
  }

  /**
   * Programmatic helper driving the exact same pointerdown -> pointermove -> pointerup lifecycle.
   */
  performStroke(
    pointsPixel: ReadonlyArray<readonly [number, number]>,
    options?: {
      readonly tool?: EmbedStrokeTool
      readonly radiusMm?: number
      readonly payloadBytesOverride?: number
      readonly commandId?: string
      readonly idempotencyKey?: string
    },
  ): EnqueueStrokeResult | null {
    if (pointsPixel.length === 0) return null
    if (options?.tool) this.tool = options.tool
    if (options?.radiusMm !== undefined) this.setRadiusMm(options.radiusMm)

    const started = this.beginStroke(pointsPixel[0], {
      payloadBytesOverride: options?.payloadBytesOverride,
    })
    if (!started) return null
    for (let i = 1; i < pointsPixel.length; i += 1) {
      this.moveStroke(pointsPixel[i])
    }
    return this.endStroke({
      payloadBytesOverride: options?.payloadBytesOverride,
      commandId: options?.commandId,
      idempotencyKey: options?.idempotencyKey,
    })
  }

  retryPending(draftId?: string): boolean {
    const target = draftId ?? this.activeDraftId
    if (!target) return false
    this.lastUndoRedoError = null
    return this.queue.retryPending(target)
  }

  async rebaseAndRetryPending(
    draftId?: string,
    explicitServerHead?: ArtifactRef,
  ): Promise<boolean> {
    const target = draftId ?? this.activeDraftId
    if (!target) return false
    this.lastUndoRedoError = null
    const ok = await this.queue.rebaseAndRetryPending(
      target,
      explicitServerHead,
    )
    if (ok && target === this.activeDraftId) {
      const snap = this.queue.getDraftSnapshot(target)
      if (snap.confirmedHead) {
        this.activeDraftHead = { ...snap.confirmedHead }
        this.segmentationRef = { ...snap.confirmedHead }
      }
      this.emitState()
    }
    return ok
  }

  discardPending(draftId?: string): number {
    const target = draftId ?? this.activeDraftId
    if (!target) return 0
    this.lastUndoRedoError = null
    this.unconfirmedPreviewsByDraft.delete(target)
    const count = this.queue.discardPending(target)
    if (target === this.activeDraftId) {
      this.renderOverlayOnly()
      this.emitState()
    }
    return count
  }

  waitForPendingCommits(draftId?: string): Promise<DraftQueueSnapshot> {
    const target = draftId ?? this.activeDraftId
    if (!target) {
      return Promise.resolve(this.queue.getDraftSnapshot("__none__"))
    }
    return this.queue.waitForPendingCommits(target)
  }

  async flushBeforeAction(
    action: FlushActionKind,
    draftId?: string,
  ): Promise<DraftQueueSnapshot> {
    if (this.activeStroke) {
      throw new Error(
        `Cannot execute "${action}" while an active stroke is still in progress.`,
      )
    }
    const target = draftId ?? this.activeDraftId
    if (!target) {
      return this.queue.getDraftSnapshot("__none__")
    }
    return this.queue.flushBeforeAction(action, target)
  }

  async undo(): Promise<EmbedDraftUndoReceipt> {
    if (this.disposed || !this.activeDraftId || !this.activeDraftHead) {
      throw new Error("No active draft to undo.")
    }
    const laneAdapter =
      this.draftAdaptersById.get(this.activeDraftId) ?? this.adapter
    if (!laneAdapter.undo) {
      throw new Error("Host adapter does not expose undo().")
    }
    const draftId = this.activeDraftId
    const gen = this.studyGeneration
    await this.waitForPendingCommits(draftId)
    if (this.disposed || gen !== this.studyGeneration) {
      throw new Error("Study changed before undo could run.")
    }

    const expectedHead = { ...this.activeDraftHead! }
    const receipt = await laneAdapter.undo(
      {
        draftId,
        expectedHead,
        commandId: createId("cmd-undo"),
        idempotencyKey: createId("idem-undo"),
      },
      { signal: this.lifecycleAbort.signal },
    )
    if (this.disposed || gen !== this.studyGeneration) {
      return receipt
    }

    this.activeDraftHead = { ...receipt.head }
    this.segmentationRef = { ...receipt.head }
    this.queue.syncConfirmedHead(draftId, receipt.head)
    const rec = this.draftRecordsById.get(draftId)
    if (rec) {
      rec.confirmedHead = { ...receipt.head }
    }
    this.refreshObservation()
    await this.reloadAllVisibleSegmentMasks(gen)
    this.emitEvent({
      type: "undoSucceeded",
      timestampMs: nowMs(),
      studySessionId: this.studySessionId,
      draftId,
      commandId: receipt.commandId,
      previousHead: { ...receipt.previousHead },
      head: { ...receipt.head },
    })
    this.emitState()
    return receipt
  }

  async redo(): Promise<EmbedDraftRedoReceipt> {
    if (this.disposed || !this.activeDraftId || !this.activeDraftHead) {
      throw new Error("No active draft to redo.")
    }
    const laneAdapter =
      this.draftAdaptersById.get(this.activeDraftId) ?? this.adapter
    if (!laneAdapter.redo) {
      throw new Error("Host adapter does not expose redo().")
    }
    const draftId = this.activeDraftId
    const gen = this.studyGeneration
    await this.waitForPendingCommits(draftId)
    if (this.disposed || gen !== this.studyGeneration) {
      throw new Error("Study changed before redo could run.")
    }

    const expectedHead = { ...this.activeDraftHead! }
    const receipt = await laneAdapter.redo(
      {
        draftId,
        expectedHead,
        commandId: createId("cmd-redo"),
        idempotencyKey: createId("idem-redo"),
      },
      { signal: this.lifecycleAbort.signal },
    )
    if (this.disposed || gen !== this.studyGeneration) {
      return receipt
    }

    this.activeDraftHead = { ...receipt.head }
    this.segmentationRef = { ...receipt.head }
    this.queue.syncConfirmedHead(draftId, receipt.head)
    const rec = this.draftRecordsById.get(draftId)
    if (rec) {
      rec.confirmedHead = { ...receipt.head }
    }
    this.refreshObservation()
    await this.reloadAllVisibleSegmentMasks(gen)
    this.emitEvent({
      type: "redoSucceeded",
      timestampMs: nowMs(),
      studySessionId: this.studySessionId,
      draftId,
      commandId: receipt.commandId,
      previousHead: { ...receipt.previousHead },
      head: { ...receipt.head },
    })
    this.emitState()
    return receipt
  }

  getEditorState(): EmbedEditorState {
    const qSnap = this.activeDraftId
      ? this.queue.getDraftSnapshot(this.activeDraftId)
      : null
    const activePreviews = this.activeDraftId
      ? (this.unconfirmedPreviewsByDraft.get(this.activeDraftId) ?? [])
      : []

    let previewPixelCount = 0
    if (this.activeStroke) {
      previewPixelCount += this.activeStroke.previewPixelCount
    }
    for (const p of activePreviews) {
      if (p.sliceIndex === this.sliceIndex) {
        previewPixelCount += p.pixelCount
      }
    }

    const hasActiveStroke = this.activeStroke !== null
    const dirty = hasActiveStroke || (qSnap?.dirty ?? false)
    let status: HostSaveStatus = "idle"
    let detailedStatus: DraftQueueDetailedStatus = "idle"

    if (this.lastUndoRedoError) {
      status = "error"
      detailedStatus = "error"
    } else if (qSnap && qSnap.lastError) {
      status = "error"
      detailedStatus = qSnap.status
    } else if (qSnap && qSnap.unconfirmedCount > 0) {
      status = "submitting"
      detailedStatus = "submitting"
    } else if (hasActiveStroke) {
      status = "dirty"
      detailedStatus = "dirty"
    } else if (this.activeDraftId) {
      status = "saved"
      detailedStatus = "saved"
    }

    return {
      mounted: !this.disposed,
      disposed: this.disposed,
      readOnly: Boolean(this.adapter.readOnly),
      studySessionId: this.studySessionId,
      studyGeneration: this.studyGeneration,
      workspaceId: this.adapter.workspaceId ?? null,
      projectId: this.adapter.projectId ?? null,
      volumeRef: this.volumeRef ? { ...this.volumeRef } : null,
      volumeName: this.volumeName,
      segmentationRef: this.segmentationRef ? { ...this.segmentationRef } : null,
      draftId: this.activeDraftId,
      draftBase: this.activeDraftBase ? { ...this.activeDraftBase } : null,
      draftHead: this.activeDraftHead ? { ...this.activeDraftHead } : null,
      sliceIndex: this.sliceIndex,
      sliceCount: this.sliceCount,
      viewportRevision: this.viewportRevision,
      observation: this.currentObservation
        ? { ...this.currentObservation }
        : null,
      tool: this.tool,
      radiusMm: this.radiusMm,
      selectedSegmentId: this.selectedSegmentId,
      segments: this.segments.map((s) => ({
        segmentId: s.segmentId,
        segmentNumber: s.segmentNumber,
        label: s.label,
        colorRgb: [...s.colorRgb] as [number, number, number],
        voxelCount: s.voxelCount,
        visible: s.visible,
        opacity: s.opacity,
      })),
      windowLevel: { width: this.windowWidth, level: this.windowLevel },
      activeStrokeInProgress: hasActiveStroke,
      activeStrokePointCount: this.activeStroke?.pointsPixel.length ?? 0,
      previewPixelCount,
      unconfirmedPreviewCount: activePreviews.length,
      dirty,
      status,
      detailedStatus,
      inFlightCommandId: qSnap?.inFlightCommandId ?? null,
      unconfirmedCount: qSnap?.unconfirmedCount ?? 0,
      unconfirmedBytes: qSnap?.unconfirmedBytes ?? 0,
      maxUnconfirmedStrokes:
        qSnap?.maxUnconfirmedStrokes ?? DEFAULT_MAX_UNCONFIRMED_STROKES,
      maxUnconfirmedBytes:
        qSnap?.maxUnconfirmedBytes ?? DEFAULT_MAX_UNCONFIRMED_BYTES,
      backpressurePaused: qSnap?.backpressurePaused ?? false,
      backpressureReason: qSnap?.backpressureReason ?? null,
      oversizedStaging: qSnap?.oversizedStaging ?? false,
      lastReceipt: qSnap?.lastReceipt ?? null,
      lastError: this.lastUndoRedoError ?? qSnap?.lastError ?? null,
      isolatedDraftReceiptCount: this.isolatedDraftReceipts.length,
      isolatedDraftReceipts: [...this.isolatedDraftReceipts],
      activeListenerCount:
        this.domListenersAttached +
        (this.hostAbortAttached ? 1 : 0) +
        this.stateListeners.size +
        this.eventListeners.size,
      httpCommitCallsDuringDrag: this.httpCommitCallsDuringDrag,
    }
  }

  getState(): EmbedEditorState {
    return this.getEditorState()
  }

  subscribeEditorState(
    listener: (state: EmbedEditorState) => void,
  ): () => void {
    if (this.disposed) return () => {}
    this.stateListeners.add(listener)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  onEvent(listener: (event: EmbedEditorEvent) => void): () => void {
    if (this.disposed) return () => {}
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  getEventLog(): readonly EmbedEditorEvent[] {
    return [...this.eventLog]
  }

  getDraftRecord(draftId: string): EmbedDraftRecordState | null {
    const rec = this.draftRecordsById.get(draftId)
    if (!rec) return null
    return {
      draftId: rec.draftId,
      studySessionId: rec.studySessionId,
      volumeRef: { ...rec.volumeRef },
      base: { ...rec.base },
      confirmedHead: { ...rec.confirmedHead },
      lastReceipt: rec.lastReceipt,
      receipts: [...rec.receipts],
      totalAddedVoxels: rec.totalAddedVoxels,
      totalRemovedVoxels: rec.totalRemovedVoxels,
      isolatedUpdatesCount: rec.isolatedUpdatesCount,
    }
  }

  getActiveMaskSlice(segmentId?: string): Uint8Array | null {
    const id = segmentId ?? this.selectedSegmentId
    if (!id) return null
    const mask = this.officialMasksBySegmentId.get(id)
    return mask ? mask.slice() : null
  }

  getPreviewMaskSlice(): Uint8Array | null {
    if (!this.grid) return null
    const [nx, ny] = this.grid.dimensionsXYZ
    const combined = new Uint8Array(nx * ny)
    let hasAny = false
    if (this.activeStroke && this.activeStroke.previewMask.length === nx * ny) {
      for (let i = 0; i < combined.length; i += 1) {
        if (this.activeStroke.previewMask[i]) {
          combined[i] = 1
          hasAny = true
        }
      }
    }
    const list = this.activeDraftId
      ? (this.unconfirmedPreviewsByDraft.get(this.activeDraftId) ?? [])
      : []
    for (const item of list) {
      if (item.sliceIndex !== this.sliceIndex || item.mask.length !== nx * ny) {
        continue
      }
      for (let i = 0; i < combined.length; i += 1) {
        if (item.mask[i]) {
          combined[i] = 1
          hasAny = true
        }
      }
    }
    return hasAny ? combined : null
  }

  getOverlayCanvas(): HTMLCanvasElement {
    return this.overlayEl
  }

  dispose(): void {
    if (this.disposed) return
    const lastSession = this.studySessionId
    const lastDraft = this.activeDraftId
    this.disposed = true

    if (this.hostSignal && this.hostAbortAttached) {
      this.hostSignal.removeEventListener("abort", this.onHostAbort)
      this.hostAbortAttached = false
    }
    if (this.activeReadAbort) {
      this.activeReadAbort.abort()
      this.activeReadAbort = null
    }
    this.lifecycleAbort.abort()
    this.domListenersAttached = 0
    this.queue.dispose()

    this.activeStroke = null
    this.activePointerId = null
    this.currentSliceData = null
    this.officialMasksBySegmentId.clear()
    this.unconfirmedPreviewsByDraft.clear()
    this.draftAdaptersById.clear()
    this.clearCachedRenderBuffers()

    this.emitEvent({
      type: "disposed",
      timestampMs: nowMs(),
      studySessionId: lastSession,
      draftId: lastDraft,
    })

    this.stateListeners.clear()
    this.eventListeners.clear()
    this.container.replaceChildren()
  }

  private registerActiveDraft(
    draftId: string,
    base: ArtifactRef,
    head: ArtifactRef,
  ): void {
    this.activeDraftId = draftId
    this.activeDraftBase = { ...base }
    this.activeDraftHead = { ...head }
    this.segmentationRef = { ...head }
    this.draftAdaptersById.set(draftId, this.adapter)
    this.queue.registerDraft(draftId, head)

    const existing = this.draftRecordsById.get(draftId)
    if (!existing && this.volumeRef && this.studySessionId) {
      this.draftRecordsById.set(draftId, {
        draftId,
        studySessionId: this.studySessionId,
        volumeRef: { ...this.volumeRef },
        base: { ...base },
        confirmedHead: { ...head },
        lastReceipt: null,
        receipts: [],
        totalAddedVoxels: 0,
        totalRemovedVoxels: 0,
        isolatedUpdatesCount: 0,
      })
    } else if (existing) {
      existing.confirmedHead = { ...head }
    }
  }

  private refreshObservation(): void {
    if (!this.grid) {
      this.currentObservation = null
      return
    }
    this.viewportRevision += 1
    this.currentObservation = computeAxialObservation(
      this.grid,
      this.sliceIndex,
      this.viewportRevision,
      this.activeDraftHead ?? this.segmentationRef,
    )
  }

  private async loadCurrentSliceAndMasks(
    gen: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.volumeRef || !this.grid) return
    const slice = await this.adapter.readAxialSlice(
      this.volumeRef,
      this.sliceIndex,
      { signal },
    )
    if (this.disposed || gen !== this.studyGeneration) return

    this.currentSliceData = slice
    this.canvasEl.width = slice.width
    this.canvasEl.height = slice.height
    this.overlayEl.width = slice.width
    this.overlayEl.height = slice.height
    this.refreshObservation()

    await this.reloadAllVisibleSegmentMasks(gen, signal)
  }

  private async reloadAllVisibleSegmentMasks(
    gen: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const segRef = this.activeDraftHead ?? this.segmentationRef
    if (!segRef || !this.grid) return
    const effectiveSignal =
      signal ?? this.activeReadAbort?.signal ?? this.lifecycleAbort.signal
    const maskPromises = this.segments.map(async (seg) => {
      try {
        const maskSlice = await this.adapter.readSegmentMaskSlice(
          segRef,
          seg.segmentId,
          this.sliceIndex,
          { signal: effectiveSignal },
        )
        if (this.disposed || gen !== this.studyGeneration) return
        this.officialMasksBySegmentId.set(seg.segmentId, maskSlice.maskU8)
      } catch {
        // Keep previous mask buffer if a read fails or aborts on switch
      }
    })
    await Promise.all(maskPromises)
    if (this.disposed || gen !== this.studyGeneration) return
    this.renderCanvases()
  }

  private handleQueueStateChange(snap: DraftQueueSnapshot): void {
    if (this.disposed) return
    if (snap.draftId === this.activeDraftId) {
      if (snap.confirmedHead) {
        this.activeDraftHead = { ...snap.confirmedHead }
      }
      this.emitState()
    }
  }

  private handleQueueEvent(ev: StrokeQueueEvent): void {
    if (this.disposed) return

    if (ev.type === "commitSucceeded" && ev.receipt) {
      const receipt = ev.receipt
      const removePreviewForCommand = (draftId: string, cmdId?: string) => {
        if (!cmdId) return
        const list = this.unconfirmedPreviewsByDraft.get(draftId)
        if (!list) return
        const nextList = list.filter((p) => p.commandId !== cmdId)
        if (nextList.length === 0) {
          this.unconfirmedPreviewsByDraft.delete(draftId)
        } else {
          this.unconfirmedPreviewsByDraft.set(draftId, nextList)
        }
      }

      const rec = this.draftRecordsById.get(ev.draftId)
      if (rec) {
        rec.confirmedHead = { ...receipt.head }
        rec.lastReceipt = receipt
        rec.receipts.push(receipt)
        rec.totalAddedVoxels += receipt.addedVoxels
        rec.totalRemovedVoxels += receipt.removedVoxels
      }

      const isActiveDraft =
        ev.draftId === this.activeDraftId &&
        (ev.studySessionId === null || ev.studySessionId === this.studySessionId)

      if (!isActiveDraft) {
        removePreviewForCommand(ev.draftId, ev.commandId)
        // Strict study-switch isolation: late receipt updates ONLY the original draft record!
        if (rec) {
          rec.isolatedUpdatesCount += 1
        }
        this.isolatedDraftReceipts.push({
          draftId: ev.draftId,
          originStudySessionId: ev.studySessionId,
          activeStudySessionId: this.studySessionId,
          activeDraftId: this.activeDraftId,
          commandId: receipt.commandId,
          head: { ...receipt.head },
          timestampMs: nowMs(),
        })
        if (this.isolatedDraftReceipts.length > MAX_ISOLATED_HISTORY) {
          this.isolatedDraftReceipts.shift()
        }
        this.emitEvent({
          type: "commitSucceeded",
          timestampMs: ev.timestampMs,
          studySessionId: ev.studySessionId,
          draftId: ev.draftId,
          commandId: ev.commandId,
          idempotencyKey: ev.idempotencyKey,
          previousHead: ev.previousHead,
          head: ev.head,
          receipt,
          isolatedToBackgroundDraft: true,
          unconfirmedCount: ev.unconfirmedCount,
          unconfirmedBytes: ev.unconfirmedBytes,
        })
        this.emitState()
        return
      }

      // Active draft: update head, segment voxel count, and keep preview painted until
      // authoritative Core mask slice finishes loading (zero 1-frame flicker).
      this.activeDraftHead = { ...receipt.head }
      this.segmentationRef = { ...receipt.head }
      const seg = this.segments.find((s) => s.segmentId === receipt.segmentId)
      if (seg) {
        seg.voxelCount = receipt.voxelCountAfter
      }
      this.refreshObservation()

      this.emitEvent({
        type: "commitSucceeded",
        timestampMs: ev.timestampMs,
        studySessionId: ev.studySessionId,
        draftId: ev.draftId,
        commandId: ev.commandId,
        idempotencyKey: ev.idempotencyKey,
        previousHead: ev.previousHead,
        head: ev.head,
        receipt,
        isolatedToBackgroundDraft: false,
        unconfirmedCount: ev.unconfirmedCount,
        unconfirmedBytes: ev.unconfirmedBytes,
      })

      const reconcileGen = this.studyGeneration
      const reconcileDraftId = ev.draftId
      const reconcileSlice = this.sliceIndex
      const reconcileCmdId = ev.commandId
      const laneAdapter =
        this.draftAdaptersById.get(reconcileDraftId) ?? this.adapter
      void laneAdapter
        .readSegmentMaskSlice(
          receipt.head,
          receipt.segmentId,
          reconcileSlice,
          { signal: this.activeReadAbort?.signal ?? this.lifecycleAbort.signal },
        )
        .then((officialSlice) => {
          removePreviewForCommand(reconcileDraftId, reconcileCmdId)
          if (
            this.disposed ||
            reconcileGen !== this.studyGeneration ||
            this.activeDraftId !== reconcileDraftId ||
            this.sliceIndex !== reconcileSlice
          ) {
            return
          }
          this.officialMasksBySegmentId.set(
            receipt.segmentId,
            officialSlice.maskU8,
          )
          this.renderCanvases()
          this.emitEvent({
            type: "reconciled",
            timestampMs: nowMs(),
            studySessionId: this.studySessionId,
            draftId: reconcileDraftId,
            commandId: receipt.commandId,
            head: { ...receipt.head },
            receipt,
          })
          this.emitState()
        })
        .catch(() => {
          removePreviewForCommand(reconcileDraftId, reconcileCmdId)
          if (
            !this.disposed &&
            reconcileGen === this.studyGeneration &&
            this.activeDraftId === reconcileDraftId
          ) {
            this.renderCanvases()
            this.emitState()
          }
        })
      this.emitState()
      return
    }

    if (ev.type === "commitFailed") {
      this.emitEvent({
        type: "commitFailed",
        timestampMs: ev.timestampMs,
        studySessionId: ev.studySessionId,
        draftId: ev.draftId,
        commandId: ev.commandId,
        idempotencyKey: ev.idempotencyKey,
        error: ev.error,
        unconfirmedCount: ev.unconfirmedCount,
        unconfirmedBytes: ev.unconfirmedBytes,
        isolatedToBackgroundDraft: ev.draftId !== this.activeDraftId,
      })
      if (ev.draftId === this.activeDraftId) {
        this.renderOverlayOnly()
        this.emitState()
      }
      return
    }

    this.emitEvent({
      type: ev.type,
      timestampMs: ev.timestampMs,
      studySessionId: ev.studySessionId,
      draftId: ev.draftId,
      commandId: ev.commandId,
      idempotencyKey: ev.idempotencyKey,
      head: ev.head,
      previousHead: ev.previousHead,
      backpressurePaused: ev.backpressurePaused,
      backpressureReason: ev.backpressureReason,
      oversizedStaging: ev.oversizedStaging,
      unconfirmedCount: ev.unconfirmedCount,
      unconfirmedBytes: ev.unconfirmedBytes,
      action: ev.action,
      error: ev.error,
    })
  }

  private attachPointerListeners(): void {
    const signal = this.lifecycleAbort.signal

    const eventToPixel = (e: PointerEvent): [number, number] | null => {
      const rect = this.overlayEl.getBoundingClientRect()
      if (!this.grid || rect.width <= 0 || rect.height <= 0) return null
      const [nx, ny] = this.grid.dimensionsXYZ
      const u = ((e.clientX - rect.left) / rect.width) * nx - 0.5
      const v = ((e.clientY - rect.top) / rect.height) * ny - 0.5
      return [
        Math.max(0, Math.min(nx - 1, u)),
        Math.max(0, Math.min(ny - 1, v)),
      ]
    }

    this.overlayEl.addEventListener(
      "pointerdown",
      (e: PointerEvent) => {
        if (e.button !== 0 || this.disposed) return
        const px = eventToPixel(e)
        if (!px) return
        const ok = this.beginStroke(px)
        if (ok) {
          this.activePointerId = e.pointerId
          if (typeof this.overlayEl.setPointerCapture === "function") {
            try {
              this.overlayEl.setPointerCapture(e.pointerId)
            } catch {
              // Synthetic PointerEvents in tests may not support capture
            }
          }
        }
      },
      { signal },
    )

    this.overlayEl.addEventListener(
      "pointermove",
      (e: PointerEvent) => {
        if (
          this.disposed ||
          !this.activeStroke ||
          (this.activePointerId !== null && e.pointerId !== this.activePointerId)
        ) {
          return
        }
        const px = eventToPixel(e)
        if (!px) return
        this.moveStroke(px, { coalesceRender: true })
      },
      { signal },
    )

    this.overlayEl.addEventListener(
      "pointerup",
      (e: PointerEvent) => {
        if (
          this.disposed ||
          !this.activeStroke ||
          (this.activePointerId !== null && e.pointerId !== this.activePointerId)
        ) {
          return
        }
        const px = eventToPixel(e)
        if (px) this.moveStroke(px)
        this.activePointerId = null
        this.endStroke()
      },
      { signal },
    )

    this.overlayEl.addEventListener(
      "pointercancel",
      () => {
        if (this.disposed) return
        this.cancelActiveStroke()
      },
      { signal },
    )

    this.domListenersAttached = 4
  }

  private cancelPendingOverlayRaf(): void {
    if (
      this.pendingOverlayRafId !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(this.pendingOverlayRafId)
    }
    this.pendingOverlayRafId = null
  }

  private clearCachedRenderBuffers(): void {
    this.cancelPendingOverlayRaf()
    this.overlayImgData = null
    this.overlayRgba32 = null
    this.lastOverlayDirtyRect = null
    this.baseCanvasImgData = null
    this.baseWindowedRgba = null
    this.baseWindowedKey = null
  }

  private scheduleOverlayRender(): void {
    if (typeof requestAnimationFrame !== "function") {
      this.renderOverlayOnly()
      return
    }
    if (this.pendingOverlayRafId !== null) return
    this.pendingOverlayRafId = requestAnimationFrame(() => {
      this.pendingOverlayRafId = null
      if (!this.disposed) {
        this.renderOverlayOnly()
      }
    })
  }

  private renderCanvases(): void {
    if (this.disposed || !this.currentSliceData) return
    const ctx = this.canvasEl.getContext("2d")
    if (!ctx) return

    const slice = this.currentSliceData
    const { width, height, rawValues, rescaleSlope, rescaleIntercept } = slice
    const pixelCount = width * height

    if (
      !this.baseCanvasImgData ||
      this.baseCanvasImgData.width !== width ||
      this.baseCanvasImgData.height !== height
    ) {
      this.baseCanvasImgData = ctx.createImageData(width, height)
      this.baseWindowedRgba = new Uint8ClampedArray(pixelCount * 4)
      this.baseWindowedKey = null
    }

    if (
      !this.baseWindowedKey ||
      this.baseWindowedKey.slice !== slice ||
      this.baseWindowedKey.windowWidth !== this.windowWidth ||
      this.baseWindowedKey.windowLevel !== this.windowLevel
    ) {
      const baseRgba = this.baseWindowedRgba!
      const low = this.windowLevel - this.windowWidth / 2
      const invW = 255 / Math.max(1, this.windowWidth)
      for (let i = 0; i < pixelCount; i += 1) {
        const hu = rawValues[i] * rescaleSlope + rescaleIntercept
        let g = Math.round((hu - low) * invW)
        if (g < 0) g = 0
        else if (g > 255) g = 255
        const p = i * 4
        baseRgba[p] = g
        baseRgba[p + 1] = g
        baseRgba[p + 2] = g
        baseRgba[p + 3] = 255
      }
      this.baseWindowedKey = {
        slice,
        windowWidth: this.windowWidth,
        windowLevel: this.windowLevel,
      }
    }

    const imgData = this.baseCanvasImgData
    const rgba = imgData.data
    rgba.set(this.baseWindowedRgba!)

    // Blend authoritative committed segment masks
    for (const seg of this.segments) {
      if (!seg.visible) continue
      const mask = this.officialMasksBySegmentId.get(seg.segmentId)
      if (!mask || mask.length !== pixelCount) continue
      const [r, g, b] = seg.colorRgb
      const alpha = seg.opacity
      for (let i = 0; i < pixelCount; i += 1) {
        if (mask[i] > 0) {
          blendRgba(rgba, i, r, g, b, alpha)
        }
      }
    }

    ctx.putImageData(imgData, 0, 0)
    this.renderOverlayOnly()
  }

  private renderOverlayOnly(): void {
    this.cancelPendingOverlayRaf()
    if (this.disposed || !this.grid) return
    const ctx = this.overlayEl.getContext("2d")
    if (!ctx) return

    const [width, height] = this.grid.dimensionsXYZ

    const unconfirmedList = this.activeDraftId
      ? (this.unconfirmedPreviewsByDraft.get(this.activeDraftId) ?? [])
      : []
    const qSnap = this.activeDraftId
      ? this.queue.getDraftSnapshot(this.activeDraftId)
      : null
    const hasError = Boolean(qSnap?.lastError)

    const itemsToDraw: Array<{
      readonly mask: Uint8Array
      readonly operation: StrokeOperation
      readonly isActive: boolean
      readonly bbox: PixelBbox
    }> = []

    const fullBox: PixelBbox = {
      minU: 0,
      minV: 0,
      maxU: Math.max(0, width - 1),
      maxV: Math.max(0, height - 1),
    }

    let nextDirtyRect: PixelBbox | null = null
    for (const item of unconfirmedList) {
      if (
        item.sliceIndex === this.sliceIndex &&
        item.mask.length === width * height &&
        item.pixelCount > 0
      ) {
        const box = item.bbox ?? fullBox
        itemsToDraw.push({
          mask: item.mask,
          operation: item.operation,
          isActive: false,
          bbox: box,
        })
        nextDirtyRect = mergeBbox(nextDirtyRect, box)
      }
    }
    if (
      this.activeStroke &&
      this.activeStroke.previewMask.length === width * height &&
      this.activeStroke.previewPixelCount > 0
    ) {
      const box = this.activeStroke.bbox ?? fullBox
      itemsToDraw.push({
        mask: this.activeStroke.previewMask,
        operation: this.activeStroke.operation,
        isActive: true,
        bbox: box,
      })
      nextDirtyRect = mergeBbox(nextDirtyRect, box)
    }

    const updateRect = mergeBbox(this.lastOverlayDirtyRect, nextDirtyRect)
    if (!updateRect) {
      return
    }

    if (
      !this.overlayImgData ||
      !this.overlayRgba32 ||
      this.overlayImgData.width !== width ||
      this.overlayImgData.height !== height
    ) {
      this.overlayImgData = ctx.createImageData(width, height)
      this.overlayRgba32 = new Uint32Array(
        this.overlayImgData.data.buffer,
        this.overlayImgData.data.byteOffset,
        width * height,
      )
      ctx.clearRect(0, 0, width, height)
    }

    const imgData = this.overlayImgData
    const rgba = imgData.data
    const rgba32 = this.overlayRgba32

    // Clear ONLY the dirty bounding-box union (previous + current) instead of all 512x512 pixels
    const clearMinU = Math.max(0, updateRect.minU)
    const clearMaxU = Math.min(width - 1, updateRect.maxU)
    const clearMinV = Math.max(0, updateRect.minV)
    const clearMaxV = Math.min(height - 1, updateRect.maxV)
    for (let v = clearMinV; v <= clearMaxV; v += 1) {
      const rowStart = v * width + clearMinU
      rgba32.fill(0, rowStart, v * width + clearMaxU + 1)
    }

    for (const item of itemsToDraw) {
      // Visual distinction:
      // - Active/queued paint preview: bright cyan (0, 229, 255)
      // - Error/preserved preview: vivid amber-red (255, 110, 64)
      // - Erase preview: warm amber (255, 196, 0)
      const [r, g, b, a] = hasError
        ? [255, 102, 68, 175]
        : item.operation === "erase"
          ? [255, 196, 0, 165]
          : item.isActive
            ? [0, 232, 255, 180]
            : [64, 210, 255, 150]
      const mask = item.mask
      const bMinU = Math.max(0, item.bbox.minU)
      const bMaxU = Math.min(width - 1, item.bbox.maxU)
      const bMinV = Math.max(0, item.bbox.minV)
      const bMaxV = Math.min(height - 1, item.bbox.maxV)
      for (let v = bMinV; v <= bMaxV; v += 1) {
        const rowOff = v * width
        for (let u = bMinU; u <= bMaxU; u += 1) {
          if (mask[rowOff + u] > 0) {
            const p = (rowOff + u) * 4
            rgba[p] = r
            rgba[p + 1] = g
            rgba[p + 2] = b
            rgba[p + 3] = a
          }
        }
      }
    }

    const dirtyW = clearMaxU - clearMinU + 1
    const dirtyH = clearMaxV - clearMinV + 1
    ctx.putImageData(imgData, 0, 0, clearMinU, clearMinV, dirtyW, dirtyH)
    this.lastOverlayDirtyRect = nextDirtyRect
  }

  private emitState(): void {
    const state = this.getEditorState()
    for (const listener of this.stateListeners) {
      try {
        listener(state)
      } catch {
        // Isolate subscriber exceptions
      }
    }
  }

  private emitEvent(event: EmbedEditorEvent): void {
    const sanitizedEvent: EmbedEditorEvent = event.reason
      ? {
          ...event,
          reason: sanitizePublicMessage(event.reason, "event"),
        }
      : event
    this.eventLog.push(sanitizedEvent)
    if (this.eventLog.length > MAX_EVENT_LOG) {
      this.eventLog.shift()
    }
    for (const listener of this.eventListeners) {
      try {
        listener(sanitizedEvent)
      } catch {
        // Isolate listener exceptions
      }
    }
  }
}

export function mountEmbedAnnotationEditor(
  options: MountEmbedEditorOptions,
): EmbedAnnotationEditor {
  return new EmbedAnnotationEditor(options)
}

export {
  DEFAULT_MAX_UNCONFIRMED_BYTES,
  DEFAULT_MAX_UNCONFIRMED_STROKES,
  StrokeCommitQueue,
  StrokeCommitQueueError,
  estimateStrokePayloadBytes,
  type BackpressureReason,
  type CommitErrorInfo,
  type DraftQueueDetailedStatus,
  type DraftQueueSnapshot,
  type EmbedApplyStrokeReceipt,
  type EmbedApplyStrokeRequest,
  type EmbedDraftInspectReceipt,
  type EnqueueStrokeResult,
  type FlushActionKind,
  type HostSaveStatus,
  type QueueErrorKind,
  type QueuedStrokeInput,
  type QueuedStrokeSnapshot,
  type StrokeCommitQueueOptions,
  type StrokeQueueEnqueueRejectionReason,
  type StrokeQueueEvent,
  type StrokeQueueEventType,
} from "./stroke-commit-queue.js"
