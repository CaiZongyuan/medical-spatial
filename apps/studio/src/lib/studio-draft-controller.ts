import {
  type AnnotationPlane,
  type ArtifactRef,
  type ContourAction,
  type DraftRecord,
  type RegularGrid,
  type StrokeObservationMapping,
  type StrokeOperation,
  type Vec2,
  type Vec3,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  type CommitErrorInfo,
  type DraftQueueSnapshot,
  type EmbedApplyStrokeReceipt,
  StrokeCommitQueue,
  type StrokeQueueEvent,
  estimateStrokePayloadBytes,
} from "@medical-spatial/imaging/stroke-commit-queue"
import {
  MedicalSpatialApiError,
  type MedicalSpatialClient,
  type ProjectClient,
} from "@medical-spatial/sdk"
import { isAbortError } from "./studio-core"

export type StudioCommitLifecycle =
  | "idle"
  | "submitting"
  | "saved"
  | "conflict"
  | "retry"

export interface StudioUnconfirmedPreview {
  readonly commandId: string
  readonly draftId: string
  readonly segmentId: string
  readonly operation: StrokeOperation
  readonly plane: AnnotationPlane
  readonly sliceIndex: number
  readonly width: number
  readonly height: number
  readonly mask: Uint8Array
}

export interface StudioContourPreview {
  readonly commandId: string
  readonly idempotencyKey: string
  readonly draftId: string
  readonly segmentId: string
  readonly action: ContourAction
  readonly plane: AnnotationPlane
  readonly sliceIndex: number
  readonly polygonPixel: readonly Vec2[]
  readonly polygonLPS: readonly Vec3[]
  readonly normalLPS: Vec3
  readonly hiddenSegmentIds: readonly string[]
  readonly pinnedExpectedHead: ArtifactRef
  readonly status: "in-flight" | "failed"
  readonly error: CommitErrorInfo | null
}

export interface StudioEditHistoryItem {
  readonly id: string
  readonly kind: "stroke" | "contour" | "undo" | "redo"
  readonly label: string
  readonly segmentId: string | null
  readonly previousHead: ArtifactRef
  readonly head: ArtifactRef
  readonly addedVoxels: number
  readonly removedVoxels: number
  readonly netDeltaVoxels: number
  readonly timestamp: string
}

export interface StudioDraftControllerState {
  readonly studySessionId: string
  readonly projectId: string
  readonly draftId: string | null
  readonly draftBase: ArtifactRef | null
  readonly confirmedHead: ArtifactRef | null
  readonly approvedHead: ArtifactRef | null
  readonly commitLifecycle: StudioCommitLifecycle
  readonly hasUnconfirmedChanges: boolean
  readonly unconfirmedCount: number
  readonly unconfirmedBytes: number
  readonly backpressurePaused: boolean
  readonly lastError: CommitErrorInfo | null
  readonly lastReceiptSummary: string | null
  readonly undoBusy: boolean
  readonly undoDepthRemaining: number | null
  readonly redoDepthAvailable: number | null
  readonly unconfirmedPreviews: readonly StudioUnconfirmedPreview[]
  readonly pendingContour: StudioContourPreview | null
  readonly history: readonly StudioEditHistoryItem[]
  readonly segmentVoxelCounts: Readonly<Record<string, number>>
  readonly segmentVolumeMl: Readonly<Record<string, number>>
  readonly isolatedLateReceiptCount: number
}

export interface StudioDraftControllerOptions {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly projectId: string
  readonly studySessionId: string
  readonly grid: RegularGrid
  readonly initialSegmentationRef: ArtifactRef | null
  readonly initialApprovedHead: ArtifactRef | null
  readonly initialSegmentStats: ReadonlyArray<{
    readonly segmentId: string
    readonly voxelCount: number
    readonly volumeMl: number
  }>
  readonly onHeadCommitted?: (info: {
    readonly projectId: string
    readonly draftId: string
    readonly operationId: string
    readonly commandId?: string
    readonly previousHead: ArtifactRef
    readonly head: ArtifactRef
    readonly approvedHead: ArtifactRef | null
    readonly modifiedSegmentIds: readonly string[]
    readonly recomputedSlices: readonly number[]
  }) => void
  readonly onDraftCreated?: (draft: DraftRecord) => void
}

function generateId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 12)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return `${prefix}-${rand}`
}

function voxelVolumeMlFromGrid(grid: RegularGrid): number {
  const m = grid.voxelToWorld
  const det =
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[1] * (m[4] * m[10] - m[6] * m[8]) +
    m[2] * (m[4] * m[9] - m[5] * m[8])
  return Math.abs(det) / 1000
}

function classifyError(
  err: unknown,
  commandId: string,
  idempotencyKey: string,
  expectedHead: ArtifactRef | null,
): CommitErrorInfo {
  const occurredAtMs = Date.now()
  if (err instanceof MedicalSpatialApiError) {
    const details = err.details as Record<string, unknown> | undefined
    const rawLatest =
      (details?.currentHead as ArtifactRef | undefined) ??
      (details?.actualHead as ArtifactRef | undefined) ??
      (details?.latestHead as ArtifactRef | undefined) ??
      null
    const latestServerHead =
      rawLatest &&
      typeof rawLatest.id === "string" &&
      typeof rawLatest.revision === "number"
        ? { id: rawLatest.id, revision: rawLatest.revision }
        : null

    if (err.code === "REVISION_CONFLICT" || err.httpStatus === 409) {
      return {
        code: err.code,
        kind: "conflict",
        message: sanitizePublicMessage(err.message, "草稿修订版本已更新，发生并发冲突。"),
        httpStatus: err.httpStatus,
        retryable: false,
        commandId,
        idempotencyKey,
        expectedHead,
        latestServerHead,
        occurredAtMs,
      }
    }
    if (
      err.code === "PERMISSION_DENIED" ||
      err.code === "UNAUTHORIZED" ||
      err.httpStatus === 401 ||
      err.httpStatus === 403
    ) {
      return {
        code: err.code,
        kind: "permission-denied",
        message: sanitizePublicMessage(err.message, "当前凭据无权写入此草稿。"),
        httpStatus: err.httpStatus,
        retryable: false,
        commandId,
        idempotencyKey,
        expectedHead,
        latestServerHead: null,
        occurredAtMs,
      }
    }
    if (err.code === "STALE_OBSERVATION") {
      return {
        code: err.code,
        kind: "stale-observation",
        message: sanitizePublicMessage(err.message, "当前视图观测已过期，请重新定位后重试。"),
        httpStatus: err.httpStatus,
        retryable: false,
        commandId,
        idempotencyKey,
        expectedHead,
        latestServerHead: null,
        occurredAtMs,
      }
    }
    return {
      code: err.code,
      kind: err.retryable || err.httpStatus >= 500 ? "network" : "unknown",
      message: sanitizePublicMessage(err.message, "提交操作失败，请重试。"),
      httpStatus: err.httpStatus,
      retryable: err.retryable || err.httpStatus >= 500,
      commandId,
      idempotencyKey,
      expectedHead,
      latestServerHead,
      occurredAtMs,
    }
  }

  const msg = err instanceof Error ? err.message : String(err)
  return {
    code: "NETWORK_ERROR",
    kind: "network",
    message: sanitizePublicMessage(msg, "网络中断或 Core 服务暂时不可达，已保留本地预览。"),
    httpStatus: null,
    retryable: true,
    commandId,
    idempotencyKey,
    expectedHead,
    latestServerHead: null,
    occurredAtMs,
  }
}

/**
 * Authoritative per-study draft & edit controller for Studio.
 * Reuses `@medical-spatial/imaging/stroke-commit-queue` for serial per-draft stroke commits,
 * exact same-key retry, and explicit 409 conflict rebase, plus serialized Undo/Redo and
 * vector Contour/Scissors commits against Core.
 */
export class StudioDraftController {
  readonly projectId: string
  readonly workspaceId: string
  readonly studySessionId: string
  private readonly projectClient: ProjectClient
  private readonly grid: RegularGrid
  private readonly voxelVolMl: number
  private onHeadCommitted?: StudioDraftControllerOptions["onHeadCommitted"]
  private onDraftCreated?: StudioDraftControllerOptions["onDraftCreated"]

  private readonly queue: StrokeCommitQueue
  private readonly listeners = new Set<() => void>()
  private readonly lifecycleAbort = new AbortController()
  private disposed = false
  private cachedState: StudioDraftControllerState | null = null

  private draftId: string | null = null
  private draftBase: ArtifactRef | null = null
  private confirmedHead: ArtifactRef | null
  private approvedHead: ArtifactRef | null
  private lastQueueSnap: DraftQueueSnapshot | null = null

  private readonly previewsByCommandId = new Map<string, StudioUnconfirmedPreview>()
  private pendingContour: StudioContourPreview | null = null
  private activeStrokeLocal = false
  private auxiliaryBusy = false
  private auxiliaryError: CommitErrorInfo | null = null
  private lastReceiptSummary: string | null = null
  private undoDepthRemaining: number | null = null
  private redoDepthAvailable: number | null = null
  private history: StudioEditHistoryItem[] = []
  private segmentVoxelCounts: Record<string, number> = {}
  private segmentVolumeMl: Record<string, number> = {}
  private isolatedLateReceiptCount = 0

  // Strict FIFO serialization for Undo/Redo & Contour/Draft creation so rapid key presses never race!
  private serialOpChain: Promise<void> = Promise.resolve()
  private createDraftPromise: Promise<DraftRecord> | null = null
  private inspectGeneration = 0

  constructor(options: StudioDraftControllerOptions) {
    this.workspaceId = options.workspaceId
    this.projectId = options.projectId
    this.studySessionId = options.studySessionId
    this.grid = options.grid
    this.voxelVolMl = voxelVolumeMlFromGrid(options.grid)
    this.onHeadCommitted = options.onHeadCommitted
    this.onDraftCreated = options.onDraftCreated
    this.confirmedHead = options.initialSegmentationRef
      ? { ...options.initialSegmentationRef }
      : null
    this.approvedHead = options.initialApprovedHead
      ? { ...options.initialApprovedHead }
      : null

    for (const seg of options.initialSegmentStats) {
      this.segmentVoxelCounts[seg.segmentId] = seg.voxelCount
      this.segmentVolumeMl[seg.segmentId] = seg.volumeMl
    }

    this.projectClient = options.client.projects.open(options.projectId, {
      workspaceId: options.workspaceId,
    })

    this.queue = new StrokeCommitQueue({
      commitStroke: async (req, opts): Promise<EmbedApplyStrokeReceipt> => {
        const res = await this.projectClient.drafts.applyStroke({
          commandId: req.commandId,
          draftId: req.draftId,
          expectedHead: req.expectedHead,
          segmentId: req.segmentId,
          operation: req.operation,
          plane: req.plane,
          sliceIndex: req.sliceIndex,
          pointsLPS: req.pointsLPS,
          ...(req.observation ? { observation: req.observation } : {}),
          radiusMm: req.radiusMm,
          unit: "mm",
          ...(req.expectedFrameId ? { expectedFrameId: req.expectedFrameId } : {}),
          idempotencyKey: req.idempotencyKey,
          signal: opts.signal,
        })
        return {
          draftId: res.draftId,
          commandId: res.commandId,
          changed: res.changed,
          noChange: res.noChange,
          previousHead: res.previousHead,
          head: res.head,
          approvedHead: res.approvedHead,
          segmentId: res.segmentId,
          addedVoxels: res.addedVoxels,
          removedVoxels: res.removedVoxels,
          netDeltaVoxels: res.netDeltaVoxels,
          voxelCountBefore: res.voxelCountBefore,
          voxelCountAfter: res.voxelCountAfter,
          contentDigestSha256: res.contentDigestSha256,
          segmentationLogicalDigestSha256: res.segmentationLogicalDigestSha256,
          recomputedSlices: res.recomputedSlices,
          receiptId: res.receipt?.operationId,
          replayed: res.replayed,
          patch: {
            patchByteLength: res.patch.patchByteLength,
            encoding: res.patch.encoding,
            bboxIjk: res.patch.bboxIjk,
          },
        }
      },
      inspectDraft: async (draftId, opts) => {
        const res = await this.projectClient.drafts.inspect(draftId, {
          signal: opts?.signal,
        })
        return {
          draft: {
            draftId: res.draft.draftId,
            base: res.draft.base,
            baseApproved: res.draft.baseApproved,
            head: res.draft.head,
            status: res.draft.status,
          },
          totals: res.totals,
        }
      },
      onDraftStateChange: (snap) => {
        if (this.disposed) return
        if (snap.draftId === this.draftId) {
          this.lastQueueSnap = snap
          this.emit()
        }
      },
      onEvent: (ev) => {
        this.handleQueueEvent(ev)
      },
    })
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  setCallbacks(callbacks: {
    readonly onHeadCommitted?: StudioDraftControllerOptions["onHeadCommitted"]
    readonly onDraftCreated?: StudioDraftControllerOptions["onDraftCreated"]
  }): void {
    this.onHeadCommitted = callbacks.onHeadCommitted
    this.onDraftCreated = callbacks.onDraftCreated
  }

  setActiveStrokeLocal(active: boolean): void {
    if (this.activeStrokeLocal === active) return
    this.activeStrokeLocal = active
    this.emit()
  }

  /**
   * Binds an existing draft (and fetches authoritative Core state via `draft.inspect`).
   */
  bindDraft(draft: DraftRecord): void {
    if (this.disposed) return
    const changed = this.draftId !== draft.draftId
    this.draftId = draft.draftId
    this.draftBase = { ...draft.base }
    this.approvedHead = draft.baseApproved ? { ...draft.baseApproved } : null

    const snap = this.queue.registerDraft(draft.draftId, draft.head)
    this.lastQueueSnap = snap
    if (snap.unconfirmedCount === 0) {
      this.confirmedHead = { ...draft.head }
    } else if (snap.confirmedHead) {
      this.confirmedHead = { ...snap.confirmedHead }
    }
    if (changed) {
      this.auxiliaryError = null
      this.pendingContour = null
    }
    this.emit()
    void this.syncFromServer(draft.draftId)
  }

  /**
   * Synchronizes authoritative head, approvedHead, and segment voxel counts from Core.
   */
  async syncFromServer(draftIdOverride?: string): Promise<void> {
    const targetId = draftIdOverride ?? this.draftId
    if (this.disposed || !targetId) return
    const gen = ++this.inspectGeneration
    try {
      const inspected = await this.projectClient.drafts.inspect(targetId, {
        signal: this.lifecycleAbort.signal,
      })
      if (this.disposed || gen !== this.inspectGeneration || this.draftId !== targetId) {
        return
      }
      this.draftBase = { ...inspected.draft.base }
      this.approvedHead = inspected.approvedHead
        ? { ...inspected.approvedHead }
        : null
      const snap = this.queue.getDraftSnapshot(targetId)
      if (snap.unconfirmedCount === 0) {
        this.confirmedHead = { ...inspected.draft.head }
        this.queue.syncConfirmedHead(targetId, inspected.draft.head)
      }
      const nextCounts: Record<string, number> = { ...this.segmentVoxelCounts }
      const nextVols: Record<string, number> = { ...this.segmentVolumeMl }
      for (const seg of inspected.segmentSummary) {
        nextCounts[seg.segmentId] = seg.voxelCount
        nextVols[seg.segmentId] = seg.volumeMl
      }
      this.segmentVoxelCounts = nextCounts
      this.segmentVolumeMl = nextVols
      this.undoDepthRemaining = inspected.totals.editCount
      this.emit()
    } catch (err) {
      if (isAbortError(err) || this.disposed) return
    }
  }

  /**
   * Ensures an open draft exists for the study's segmentation before committing an edit.
   */
  async ensureOpenDraft(baseSegmentation: ArtifactRef): Promise<string> {
    if (this.draftId) return this.draftId
    if (this.createDraftPromise) {
      const existing = await this.createDraftPromise
      return existing.draftId
    }

    this.createDraftPromise = (async () => {
      const created = await this.projectClient.drafts.create({
        base: { ...baseSegmentation },
        idempotencyKey: generateId(`studio-autodraft-${this.projectId}`),
        signal: this.lifecycleAbort.signal,
      })
      if (!this.disposed) {
        this.bindDraft(created.draft)
        this.onDraftCreated?.(created.draft)
      }
      return created.draft
    })()

    try {
      const draft = await this.createDraftPromise
      return draft.draftId
    } finally {
      this.createDraftPromise = null
    }
  }

  /**
   * Enqueues a finalized brush/erase stroke into the per-draft serial `StrokeCommitQueue`.
   */
  async enqueueStroke(params: {
    readonly baseSegmentation: ArtifactRef
    readonly segmentId: string
    readonly operation: StrokeOperation
    readonly plane: AnnotationPlane
    readonly sliceIndex: number
    readonly pointsLPS: readonly Vec3[]
    readonly pointsPixel?: readonly Vec2[]
    readonly observation?: StrokeObservationMapping
    readonly radiusMm: number
    readonly previewWidth: number
    readonly previewHeight: number
    readonly previewMask: Uint8Array
  }): Promise<{ readonly accepted: boolean; readonly commandId: string | null }> {
    if (this.disposed) return { accepted: false, commandId: null }

    let activeDraftId = this.draftId
    if (!activeDraftId) {
      try {
        activeDraftId = await this.ensureOpenDraft(params.baseSegmentation)
      } catch (err) {
        if (!this.disposed && !isAbortError(err)) {
          this.auxiliaryError = classifyError(err, "draft-create", "draft-create", this.confirmedHead)
          this.emit()
        }
        return { accepted: false, commandId: null }
      }
    }
    if (this.disposed) return { accepted: false, commandId: null }

    const payloadBytes = estimateStrokePayloadBytes({
      segmentId: params.segmentId,
      operation: params.operation,
      plane: params.plane,
      sliceIndex: params.sliceIndex,
      pointsLPS: params.pointsLPS,
      pointsPixel: params.pointsPixel,
      observation: params.observation,
      radiusMm: params.radiusMm,
    })

    const result = this.queue.enqueue({
      draftId: activeDraftId,
      segmentId: params.segmentId,
      operation: params.operation,
      plane: params.plane,
      sliceIndex: params.sliceIndex,
      pointsLPS: params.pointsLPS,
      pointsPixel: params.pointsPixel,
      observation: params.observation,
      radiusMm: params.radiusMm,
      expectedFrameId: this.grid.spatial.frameId,
      payloadBytes,
      studySessionId: this.studySessionId,
    })

    if (result.accepted && result.commandId) {
      this.auxiliaryError = null
      this.previewsByCommandId.set(result.commandId, {
        commandId: result.commandId,
        draftId: activeDraftId,
        segmentId: params.segmentId,
        operation: params.operation,
        plane: params.plane,
        sliceIndex: params.sliceIndex,
        width: params.previewWidth,
        height: params.previewHeight,
        mask: params.previewMask,
      })
      this.redoDepthAvailable = 0
      this.emit()
    }

    return { accepted: result.accepted, commandId: result.commandId }
  }

  /**
   * Commits a closed vector contour or scissors polygon via real Core `annotation.applyContour`.
   * Serialized after any pending stroke commits.
   */
  applyContour(params: {
    readonly baseSegmentation: ArtifactRef
    readonly segmentId: string
    readonly action: ContourAction
    readonly plane: AnnotationPlane
    readonly sliceIndex: number
    readonly polygonPixel: readonly Vec2[]
    readonly polygonLPS: readonly Vec3[]
    readonly normalLPS: Vec3
    readonly hiddenSegmentIds: readonly string[]
  }): Promise<boolean> {
    return this.runSerialized(async () => {
      if (this.disposed) return false
      const activeDraftId = await this.ensureOpenDraft(params.baseSegmentation)
      if (this.disposed) return false

      // Wait for pending strokes before contour commit so expectedHead is exact
      try {
        await this.queue.waitForPendingCommits(activeDraftId)
      } catch {
        return false
      }
      if (this.disposed || !this.confirmedHead) return false

      const commandId = generateId("contour")
      const idempotencyKey = generateId("idem-contour")
      const pinnedExpectedHead = { ...this.confirmedHead }

      const entry: StudioContourPreview = {
        commandId,
        idempotencyKey,
        draftId: activeDraftId,
        segmentId: params.segmentId,
        action: params.action,
        plane: params.plane,
        sliceIndex: params.sliceIndex,
        polygonPixel: params.polygonPixel.map((p) => [p[0], p[1]] as Vec2),
        polygonLPS: params.polygonLPS.map((p) => [p[0], p[1], p[2]] as Vec3),
        normalLPS: [params.normalLPS[0], params.normalLPS[1], params.normalLPS[2]],
        hiddenSegmentIds: [...params.hiddenSegmentIds],
        pinnedExpectedHead,
        status: "in-flight",
        error: null,
      }
      this.pendingContour = entry
      this.auxiliaryError = null
      this.emit()

      return this.executePendingContour(entry)
    })
  }

  private async executePendingContour(entry: StudioContourPreview): Promise<boolean> {
    if (this.disposed) return false
    const originSession = this.studySessionId
    try {
      const res = await this.projectClient.drafts.applyContour({
        commandId: entry.commandId,
        draftId: entry.draftId,
        expectedHead: entry.pinnedExpectedHead,
        segmentId: entry.segmentId,
        action: entry.action,
        plane: entry.plane,
        sliceIndex: entry.sliceIndex,
        polygonLPS: entry.polygonLPS,
        normalLPS: entry.normalLPS,
        expectedFrameId: this.grid.spatial.frameId,
        displayState:
          entry.hiddenSegmentIds.length > 0
            ? { hiddenSegmentIds: [...entry.hiddenSegmentIds] }
            : undefined,
        preserveVectorAnnotation: true,
        idempotencyKey: entry.idempotencyKey,
        signal: this.lifecycleAbort.signal,
      })

      if (this.disposed || this.studySessionId !== originSession) {
        this.isolatedLateReceiptCount += 1
        return false
      }

      this.pendingContour = null
      this.auxiliaryError = null
      this.confirmedHead = { ...res.head }
      this.approvedHead = res.approvedHead ? { ...res.approvedHead } : null
      this.queue.syncConfirmedHead(res.draftId, res.head)

      let totalAdded = 0
      let totalRemoved = 0
      const nextCounts = { ...this.segmentVoxelCounts }
      const nextVols = { ...this.segmentVolumeMl }
      for (const sp of res.segmentPatches) {
        totalAdded += sp.addedVoxels
        totalRemoved += sp.removedVoxels
        nextCounts[sp.segmentId] = sp.voxelCountAfter
        nextVols[sp.segmentId] = sp.voxelCountAfter * this.voxelVolMl
      }
      this.segmentVoxelCounts = nextCounts
      this.segmentVolumeMl = nextVols
      this.redoDepthAvailable = 0
      if (this.undoDepthRemaining !== null && res.changed) {
        this.undoDepthRemaining += 1
      }

      const actionLabel =
        entry.action === "fill"
          ? "轮廓填充"
          : entry.action === "scissors-keep-inside"
            ? "剪切保留内部"
            : entry.action === "scissors-cut-inside"
              ? "剪切移除内部"
              : "轮廓擦除"
      this.lastReceiptSummary = `${actionLabel} (+${totalAdded} / -${totalRemoved} 体素)`
      this.pushHistory({
        id: res.commandId,
        kind: "contour",
        label: actionLabel,
        segmentId: entry.segmentId,
        previousHead: res.previousHead,
        head: res.head,
        addedVoxels: totalAdded,
        removedVoxels: totalRemoved,
        netDeltaVoxels: totalAdded - totalRemoved,
        timestamp: new Date().toISOString(),
      })

      this.onHeadCommitted?.({
        projectId: this.projectId,
        draftId: res.draftId,
        operationId: "segmentation.applyContour",
        commandId: res.commandId,
        previousHead: res.previousHead,
        head: res.head,
        approvedHead: res.approvedHead,
        modifiedSegmentIds:
          res.affectedSegmentIds.length > 0
            ? res.affectedSegmentIds
            : [entry.segmentId],
        recomputedSlices: res.recomputedSlices,
      })
      this.emit()
      return true
    } catch (err) {
      if (this.disposed || isAbortError(err)) return false
      let errInfo = classifyError(
        err,
        entry.commandId,
        entry.idempotencyKey,
        entry.pinnedExpectedHead,
      )
      if (errInfo.kind === "conflict" && !errInfo.latestServerHead) {
        try {
          const inspected = await this.projectClient.drafts.inspect(entry.draftId, {
            signal: this.lifecycleAbort.signal,
          })
          errInfo = { ...errInfo, latestServerHead: { ...inspected.draft.head } }
        } catch {
          // best-effort
        }
      }
      if (this.disposed) return false
      this.pendingContour = { ...entry, status: "failed", error: errInfo }
      this.auxiliaryError = errInfo
      this.emit()
      return false
    }
  }

  /**
   * Serialized Undo (safe under rapid repeated Ctrl+Z presses).
   */
  undo(): Promise<boolean> {
    return this.runSerialized(async () => {
      if (this.disposed || !this.draftId) return false
      try {
        await this.queue.waitForPendingCommits(this.draftId)
      } catch {
        return false
      }
      if (this.disposed || !this.confirmedHead || !this.draftId) return false

      const expectedHead = { ...this.confirmedHead }
      const draftId = this.draftId
      const commandId = generateId("undo")
      const idempotencyKey = generateId("idem-undo")

      this.auxiliaryBusy = true
      this.auxiliaryError = null
      this.emit()

      try {
        const res = await this.projectClient.drafts.undo({
          draftId,
          expectedHead,
          commandId,
          idempotencyKey,
          signal: this.lifecycleAbort.signal,
        })
        if (this.disposed || this.draftId !== draftId) {
          this.isolatedLateReceiptCount += 1
          return false
        }

        this.confirmedHead = { ...res.head }
        this.queue.syncConfirmedHead(draftId, res.head)
        this.undoDepthRemaining = res.undoDepthRemaining
        this.redoDepthAvailable = res.redoDepthAvailable

        if (res.changed) {
          this.lastReceiptSummary = `撤销 (+${res.addedVoxels} / -${res.removedVoxels} 体素)`
          this.pushHistory({
            id: res.commandId,
            kind: "undo",
            label: "撤销",
            segmentId: null,
            previousHead: res.previousHead,
            head: res.head,
            addedVoxels: res.addedVoxels,
            removedVoxels: res.removedVoxels,
            netDeltaVoxels: res.netDeltaVoxels,
            timestamp: new Date().toISOString(),
          })
          // Sync authoritative segment counts & reload modified masks
          await this.syncFromServer(draftId)
          this.onHeadCommitted?.({
            projectId: this.projectId,
            draftId,
            operationId: "draft.undo",
            commandId: res.commandId,
            previousHead: res.previousHead,
            head: res.head,
            approvedHead: this.approvedHead,
            modifiedSegmentIds: Object.keys(this.segmentVoxelCounts),
            recomputedSlices: [],
          })
        } else {
          this.lastReceiptSummary = "已回到草稿起点（无可撤销步骤）"
        }
        return res.changed
      } catch (err) {
        if (this.disposed || isAbortError(err)) return false
        this.auxiliaryError = classifyError(err, commandId, idempotencyKey, expectedHead)
        return false
      } finally {
        if (!this.disposed) {
          this.auxiliaryBusy = false
          this.emit()
        }
      }
    })
  }

  /**
   * Serialized Redo (safe under rapid repeated Ctrl+Y / Ctrl+Shift+Z presses).
   */
  redo(): Promise<boolean> {
    return this.runSerialized(async () => {
      if (this.disposed || !this.draftId) return false
      try {
        await this.queue.waitForPendingCommits(this.draftId)
      } catch {
        return false
      }
      if (this.disposed || !this.confirmedHead || !this.draftId) return false

      const expectedHead = { ...this.confirmedHead }
      const draftId = this.draftId
      const commandId = generateId("redo")
      const idempotencyKey = generateId("idem-redo")

      this.auxiliaryBusy = true
      this.auxiliaryError = null
      this.emit()

      try {
        const res = await this.projectClient.drafts.redo({
          draftId,
          expectedHead,
          commandId,
          idempotencyKey,
          signal: this.lifecycleAbort.signal,
        })
        if (this.disposed || this.draftId !== draftId) {
          this.isolatedLateReceiptCount += 1
          return false
        }

        this.confirmedHead = { ...res.head }
        this.queue.syncConfirmedHead(draftId, res.head)
        this.undoDepthRemaining = res.undoDepthRemaining
        this.redoDepthAvailable = res.redoDepthAvailable

        if (res.changed) {
          this.lastReceiptSummary = `重做 (+${res.addedVoxels} / -${res.removedVoxels} 体素)`
          this.pushHistory({
            id: res.commandId,
            kind: "redo",
            label: "重做",
            segmentId: null,
            previousHead: res.previousHead,
            head: res.head,
            addedVoxels: res.addedVoxels,
            removedVoxels: res.removedVoxels,
            netDeltaVoxels: res.netDeltaVoxels,
            timestamp: new Date().toISOString(),
          })
          await this.syncFromServer(draftId)
          this.onHeadCommitted?.({
            projectId: this.projectId,
            draftId,
            operationId: "draft.redo",
            commandId: res.commandId,
            previousHead: res.previousHead,
            head: res.head,
            approvedHead: this.approvedHead,
            modifiedSegmentIds: Object.keys(this.segmentVoxelCounts),
            recomputedSlices: [],
          })
        } else {
          this.lastReceiptSummary = "暂无可重做步骤"
        }
        return res.changed
      } catch (err) {
        if (this.disposed || isAbortError(err)) return false
        this.auxiliaryError = classifyError(err, commandId, idempotencyKey, expectedHead)
        return false
      } finally {
        if (!this.disposed) {
          this.auxiliaryBusy = false
          this.emit()
        }
      }
    })
  }

  /**
   * Retries a failed stroke or contour reusing the EXACT same idempotencyKey & expectedHead.
   */
  async retryPending(): Promise<boolean> {
    if (this.disposed) return false
    if (this.pendingContour && this.pendingContour.status === "failed") {
      const next: StudioContourPreview = {
        ...this.pendingContour,
        status: "in-flight",
        error: null,
      }
      this.pendingContour = next
      this.auxiliaryError = null
      this.emit()
      return this.executePendingContour(next)
    }
    if (!this.draftId) return false
    this.auxiliaryError = null
    const ok = this.queue.retryPending(this.draftId)
    this.emit()
    return ok
  }

  /**
   * Explicit 409 conflict recovery: rebases preserved stroke/contour onto latest server head.
   */
  async rebaseAndRetryPending(): Promise<boolean> {
    if (this.disposed || !this.draftId) return false
    if (this.pendingContour && this.pendingContour.status === "failed") {
      let latest = this.pendingContour.error?.latestServerHead ?? null
      if (!latest) {
        try {
          const inspected = await this.projectClient.drafts.inspect(this.draftId, {
            signal: this.lifecycleAbort.signal,
          })
          latest = inspected.draft.head
        } catch {
          return false
        }
      }
      this.confirmedHead = { ...latest }
      this.queue.syncConfirmedHead(this.draftId, latest)
      const rebased: StudioContourPreview = {
        ...this.pendingContour,
        pinnedExpectedHead: { ...latest },
        idempotencyKey: generateId("idem-contour-rebase"),
        status: "in-flight",
        error: null,
      }
      this.pendingContour = rebased
      this.auxiliaryError = null
      this.emit()
      return this.executePendingContour(rebased)
    }

    this.auxiliaryError = null
    const ok = await this.queue.rebaseAndRetryPending(this.draftId)
    if (ok && !this.disposed) {
      const snap = this.queue.getDraftSnapshot(this.draftId)
      if (snap.confirmedHead) {
        this.confirmedHead = { ...snap.confirmedHead }
      }
      this.emit()
    }
    return ok
  }

  /**
   * Discards all unconfirmed local strokes/contours cleanly (used when user discards on conflict/error or confirms leaving).
   */
  releaseReconciledPreview(commandId: string): void {
    if (this.previewsByCommandId.delete(commandId) && !this.disposed) {
      this.emit()
    }
  }

  discardPending(): number {
    let discarded = 0
    if (this.draftId) {
      discarded += this.queue.discardPending(this.draftId)
    }
    if (this.pendingContour) {
      discarded += 1
      this.pendingContour = null
    }
    this.previewsByCommandId.clear()
    this.activeStrokeLocal = false
    this.auxiliaryError = null
    this.emit()
    return discarded
  }

  getState(): StudioDraftControllerState {
    if (this.cachedState) {
      return this.cachedState
    }
    const qSnap = this.draftId
      ? (this.lastQueueSnap ?? this.queue.getDraftSnapshot(this.draftId))
      : null

    const queueError = qSnap?.lastError ?? null
    const contourError = this.pendingContour?.error ?? null
    const lastError = queueError ?? contourError ?? this.auxiliaryError

    const queueUnconfirmed = qSnap?.unconfirmedCount ?? 0
    const contourUnconfirmed = this.pendingContour ? 1 : 0
    const unconfirmedCount = queueUnconfirmed + contourUnconfirmed

    let commitLifecycle: StudioCommitLifecycle = "idle"
    if (lastError?.kind === "conflict") {
      commitLifecycle = "conflict"
    } else if (
      lastError !== null &&
      (qSnap?.status === "offline-paused" ||
        qSnap?.status === "error" ||
        this.pendingContour?.status === "failed" ||
        this.auxiliaryError !== null)
    ) {
      commitLifecycle = "retry"
    } else if (
      unconfirmedCount > 0 ||
      this.auxiliaryBusy ||
      this.pendingContour?.status === "in-flight"
    ) {
      commitLifecycle = "submitting"
    } else if (
      this.history.length > 0 ||
      (qSnap !== null && qSnap.receiptsCount > 0) ||
      this.draftId !== null
    ) {
      commitLifecycle = "saved"
    }

    const hasUnconfirmedChanges =
      unconfirmedCount > 0 ||
      this.activeStrokeLocal ||
      this.auxiliaryBusy ||
      commitLifecycle === "submitting" ||
      commitLifecycle === "conflict" ||
      commitLifecycle === "retry"

    this.cachedState = {
      studySessionId: this.studySessionId,
      projectId: this.projectId,
      draftId: this.draftId,
      draftBase: this.draftBase ? { ...this.draftBase } : null,
      confirmedHead: this.confirmedHead ? { ...this.confirmedHead } : null,
      approvedHead: this.approvedHead ? { ...this.approvedHead } : null,
      commitLifecycle,
      hasUnconfirmedChanges,
      unconfirmedCount,
      unconfirmedBytes: qSnap?.unconfirmedBytes ?? 0,
      backpressurePaused: qSnap?.backpressurePaused ?? false,
      lastError,
      lastReceiptSummary: this.lastReceiptSummary,
      undoBusy: this.auxiliaryBusy,
      undoDepthRemaining: this.undoDepthRemaining,
      redoDepthAvailable: this.redoDepthAvailable,
      unconfirmedPreviews: Array.from(this.previewsByCommandId.values()).filter(
        (preview) => !this.draftId || preview.draftId === this.draftId,
      ),
      pendingContour: this.pendingContour,
      history: this.history,
      segmentVoxelCounts: this.segmentVoxelCounts,
      segmentVolumeMl: this.segmentVolumeMl,
      isolatedLateReceiptCount: this.isolatedLateReceiptCount,
    }
    return this.cachedState
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifecycleAbort.abort()
    this.queue.dispose()
    this.previewsByCommandId.clear()
    this.pendingContour = null
    this.listeners.clear()
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serialOpChain.then(fn, fn)
    this.serialOpChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private pushHistory(item: StudioEditHistoryItem): void {
    this.history = [item, ...this.history].slice(0, 40)
  }

  private handleQueueEvent(ev: StrokeQueueEvent): void {
    if (this.disposed) {
      if (ev.type === "commitSucceeded") {
        this.isolatedLateReceiptCount += 1
      }
      return
    }

    if (ev.type === "commitSucceeded" && ev.receipt) {
      const receipt = ev.receipt
      if (ev.draftId !== this.draftId || ev.studySessionId !== this.studySessionId) {
        if (ev.commandId) {
          this.previewsByCommandId.delete(ev.commandId)
        }
        this.isolatedLateReceiptCount += 1
        this.emit()
        return
      }

      if (!this.onHeadCommitted && ev.commandId) {
        this.previewsByCommandId.delete(ev.commandId)
      }

      this.confirmedHead = { ...receipt.head }
      if (receipt.approvedHead !== undefined) {
        this.approvedHead = receipt.approvedHead ? { ...receipt.approvedHead } : null
      }
      this.segmentVoxelCounts = {
        ...this.segmentVoxelCounts,
        [receipt.segmentId]: receipt.voxelCountAfter,
      }
      this.segmentVolumeMl = {
        ...this.segmentVolumeMl,
        [receipt.segmentId]: receipt.voxelCountAfter * this.voxelVolMl,
      }
      this.redoDepthAvailable = 0
      if (this.undoDepthRemaining !== null && receipt.changed) {
        this.undoDepthRemaining += 1
      }

      const opLabel = receipt.removedVoxels > 0 && receipt.addedVoxels === 0 ? "擦除笔划" : "画笔笔划"
      this.lastReceiptSummary = `${opLabel} (+${receipt.addedVoxels} / -${receipt.removedVoxels} 体素)`
      this.pushHistory({
        id: receipt.commandId,
        kind: "stroke",
        label: opLabel,
        segmentId: receipt.segmentId,
        previousHead: receipt.previousHead,
        head: receipt.head,
        addedVoxels: receipt.addedVoxels,
        removedVoxels: receipt.removedVoxels,
        netDeltaVoxels: receipt.netDeltaVoxels,
        timestamp: new Date().toISOString(),
      })

      this.onHeadCommitted?.({
        projectId: this.projectId,
        draftId: receipt.draftId,
        operationId: "annotation.applyStroke",
        commandId: ev.commandId,
        previousHead: receipt.previousHead,
        head: receipt.head,
        approvedHead: this.approvedHead,
        modifiedSegmentIds: [receipt.segmentId],
        recomputedSlices: receipt.recomputedSlices ?? [],
      })
      this.emit()
      return
    }

    if (ev.type === "commitDiscarded") {
      this.previewsByCommandId.clear()
      this.emit()
      return
    }

    if (ev.type === "commitFailed") {
      this.emit()
    }
  }

  private emit(): void {
    this.cachedState = null
    for (const listener of this.listeners) {
      listener()
    }
  }
}
