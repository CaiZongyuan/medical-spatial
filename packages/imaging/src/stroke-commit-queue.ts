import {
  type AnnotationPlane,
  type ArtifactRef,
  type RegularGrid,
  type StrokeObservationMapping,
  type StrokeOperation,
  type Vec2,
  type Vec3,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"

export const DEFAULT_MAX_UNCONFIRMED_STROKES = 8 as const
export const DEFAULT_MAX_UNCONFIRMED_BYTES = 8 * 1024 * 1024 // 8 MiB

export type HostSaveStatus = "idle" | "dirty" | "submitting" | "saved" | "error"

export type DraftQueueDetailedStatus =
  | "idle"
  | "saved"
  | "dirty"
  | "submitting"
  | "conflict"
  | "offline-paused"
  | "error"

export type QueueErrorKind =
  | "network"
  | "timeout"
  | "conflict"
  | "permission-denied"
  | "stale-observation"
  | "unknown"

export type BackpressureReason =
  | "stroke-limit"
  | "byte-limit"
  | "oversized-staging"
  | null

export type FlushActionKind = "save" | "export" | "submitReview"

export interface EmbedApplyStrokeRequest {
  readonly commandId: string
  readonly idempotencyKey: string
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly segmentId: string
  readonly operation: StrokeOperation
  readonly plane: AnnotationPlane
  readonly sliceIndex: number
  readonly pointsLPS: readonly Vec3[]
  readonly pointsPixel?: readonly Vec2[]
  readonly observation?: StrokeObservationMapping
  readonly radiusMm: number
  readonly unit: "mm"
  readonly expectedFrameId?: string
  readonly expectedGrid?: RegularGrid
}

export interface EmbedApplyStrokeReceipt {
  readonly draftId: string
  readonly commandId: string
  readonly changed: boolean
  readonly noChange: boolean
  readonly previousHead: ArtifactRef
  readonly head: ArtifactRef
  readonly approvedHead?: ArtifactRef | null
  readonly segmentId: string
  readonly addedVoxels: number
  readonly removedVoxels: number
  readonly netDeltaVoxels: number
  readonly voxelCountBefore: number
  readonly voxelCountAfter: number
  readonly contentDigestSha256: string
  readonly segmentationLogicalDigestSha256: string
  readonly recomputedSlices?: readonly number[]
  readonly receiptId?: string
  readonly replayed?: boolean
  readonly patch?: {
    readonly patchByteLength?: number
    readonly encoding?: string
    readonly bboxIjk?:
      | readonly [number, number, number, number, number, number]
      | null
  }
}

export interface EmbedDraftInspectReceipt {
  readonly draft: {
    readonly draftId: string
    readonly base: ArtifactRef
    readonly baseApproved: ArtifactRef | null
    readonly head: ArtifactRef
    readonly status?: string
  }
  readonly totals?: {
    readonly editCount: number
    readonly addedVoxels: number
    readonly removedVoxels: number
    readonly netDeltaVoxels: number
  }
}

export interface CommitErrorInfo {
  readonly code: string
  readonly kind: QueueErrorKind
  readonly message: string
  readonly httpStatus: number | null
  readonly retryable: boolean
  readonly commandId: string
  readonly idempotencyKey: string
  readonly expectedHead: ArtifactRef | null
  readonly latestServerHead: ArtifactRef | null
  readonly occurredAtMs: number
}

export interface QueuedStrokeInput {
  readonly draftId: string
  readonly segmentId: string
  readonly operation: StrokeOperation
  readonly plane: AnnotationPlane
  readonly sliceIndex: number
  readonly pointsLPS: readonly Vec3[]
  readonly pointsPixel?: readonly Vec2[]
  readonly observation?: StrokeObservationMapping
  readonly radiusMm: number
  readonly expectedFrameId?: string
  readonly expectedGrid?: RegularGrid
  readonly commandId?: string
  readonly idempotencyKey?: string
  readonly payloadBytes?: number
  readonly studySessionId?: string | null
}

export interface QueuedStrokeSnapshot {
  readonly commandId: string
  readonly idempotencyKey: string
  readonly draftId: string
  readonly segmentId: string
  readonly operation: StrokeOperation
  readonly plane: AnnotationPlane
  readonly sliceIndex: number
  readonly pointsLPS: readonly Vec3[]
  readonly pointsPixel?: readonly Vec2[]
  readonly observation?: StrokeObservationMapping
  readonly radiusMm: number
  readonly payloadBytes: number
  readonly oversized: boolean
  readonly status: "queued" | "in-flight" | "failed"
  readonly attemptCount: number
  readonly pinnedExpectedHead: ArtifactRef | null
  readonly enqueuedAtMs: number
  readonly startedAtMs: number | null
  readonly lastError: CommitErrorInfo | null
  readonly studySessionId: string | null
}

export interface DraftQueueSnapshot {
  readonly draftId: string
  readonly confirmedHead: ArtifactRef | null
  readonly status: DraftQueueDetailedStatus
  readonly hostSaveStatus: HostSaveStatus
  readonly dirty: boolean
  readonly inFlightCommandId: string | null
  readonly unconfirmedCount: number
  readonly unconfirmedBytes: number
  readonly maxUnconfirmedStrokes: number
  readonly maxUnconfirmedBytes: number
  readonly backpressurePaused: boolean
  readonly backpressureReason: BackpressureReason
  readonly oversizedStaging: boolean
  readonly pendingEntries: readonly QueuedStrokeSnapshot[]
  readonly lastReceipt: EmbedApplyStrokeReceipt | null
  readonly receiptsCount: number
  readonly lastError: CommitErrorInfo | null
}

export type StrokeQueueEnqueueRejectionReason =
  | "DISPOSED"
  | "DRAFT_NOT_REGISTERED"
  | "BACKPRESSURE_PAUSED"
  | "OVERSIZED_STAGING_ACTIVE"
  | "ERROR_RECOVERY_REQUIRED"

export interface EnqueueStrokeResult {
  readonly accepted: boolean
  readonly commandId: string | null
  readonly idempotencyKey: string | null
  readonly payloadBytes: number
  readonly oversizedStaged: boolean
  readonly rejectionReason: StrokeQueueEnqueueRejectionReason | null
  readonly snapshot: DraftQueueSnapshot
}

export type StrokeQueueEventType =
  | "commitQueued"
  | "commitStarted"
  | "commitSucceeded"
  | "commitFailed"
  | "commitRetryStarted"
  | "commitDiscarded"
  | "backpressureChanged"
  | "actionFlushStarted"
  | "actionFlushCompleted"
  | "actionFlushBlocked"

export interface StrokeQueueEvent {
  readonly type: StrokeQueueEventType
  readonly timestampMs: number
  readonly draftId: string
  readonly studySessionId: string | null
  readonly commandId?: string
  readonly idempotencyKey?: string
  readonly head?: ArtifactRef | null
  readonly previousHead?: ArtifactRef | null
  readonly receipt?: EmbedApplyStrokeReceipt
  readonly error?: CommitErrorInfo
  readonly backpressurePaused?: boolean
  readonly backpressureReason?: BackpressureReason
  readonly oversizedStaging?: boolean
  readonly unconfirmedCount?: number
  readonly unconfirmedBytes?: number
  readonly action?: FlushActionKind
  readonly attemptCount?: number
}

export interface StrokeCommitQueueOptions {
  readonly maxUnconfirmedStrokes?: number
  readonly maxUnconfirmedBytes?: number
  readonly commitTimeoutMs?: number
  readonly commitStroke: (
    request: EmbedApplyStrokeRequest,
    options: { readonly signal: AbortSignal },
  ) => Promise<EmbedApplyStrokeReceipt>
  readonly inspectDraft?: (
    draftId: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<EmbedDraftInspectReceipt>
  readonly onDraftStateChange?: (snapshot: DraftQueueSnapshot) => void
  readonly onEvent?: (event: StrokeQueueEvent) => void
}

interface InternalQueueEntry {
  readonly commandId: string
  idempotencyKey: string
  readonly draftId: string
  readonly segmentId: string
  readonly operation: StrokeOperation
  readonly plane: AnnotationPlane
  readonly sliceIndex: number
  readonly pointsLPS: readonly Vec3[]
  readonly pointsPixel?: readonly Vec2[]
  readonly observation?: StrokeObservationMapping
  readonly radiusMm: number
  readonly expectedFrameId?: string
  readonly expectedGrid?: RegularGrid
  readonly payloadBytes: number
  readonly oversized: boolean
  status: "queued" | "in-flight" | "failed"
  attemptCount: number
  pinnedExpectedHead: ArtifactRef | null
  readonly enqueuedAtMs: number
  startedAtMs: number | null
  lastError: CommitErrorInfo | null
  readonly studySessionId: string | null
}

interface DrainWaiter {
  readonly resolve: (snapshot: DraftQueueSnapshot) => void
  readonly reject: (err: Error) => void
}

interface DraftLane {
  readonly draftId: string
  confirmedHead: ArtifactRef
  readonly entries: InternalQueueEntry[]
  inFlightAbort: AbortController | null
  running: boolean
  pumpGeneration: number
  lastReceipt: EmbedApplyStrokeReceipt | null
  receiptsCount: number
  lastError: CommitErrorInfo | null
  lastBackpressurePaused: boolean
  lastBackpressureReason: BackpressureReason
  lastOversizedStaging: boolean
  readonly drainWaiters: DrainWaiter[]
}

function nowMs(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? Math.round(performance.now() * 100) / 100
    : Date.now()
}

function createStableId(prefix: string, seq: number): string {
  const rand = Math.random().toString(36).slice(2, 10)
  return `${prefix}-${seq}-${rand}`
}

export function estimateStrokePayloadBytes(input: {
  readonly segmentId: string
  readonly operation: StrokeOperation
  readonly plane: AnnotationPlane
  readonly sliceIndex: number
  readonly pointsLPS: readonly Vec3[]
  readonly pointsPixel?: readonly Vec2[]
  readonly observation?: StrokeObservationMapping
  readonly radiusMm: number
}): number {
  try {
    const encoded = JSON.stringify({
      segmentId: input.segmentId,
      operation: input.operation,
      plane: input.plane,
      sliceIndex: input.sliceIndex,
      pointsLPS: input.pointsLPS,
      ...(input.pointsPixel ? { pointsPixel: input.pointsPixel } : {}),
      ...(input.observation ? { observation: input.observation } : {}),
      radiusMm: input.radiusMm,
      unit: "mm",
    })
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(encoded).byteLength
    }
    return encoded.length
  } catch {
    return input.pointsLPS.length * 48 + 256
  }
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  const name = (err as { name?: unknown }).name
  return name === "AbortError"
}

function extractArtifactRef(raw: unknown): ArtifactRef | null {
  if (!raw || typeof raw !== "object") return null
  const obj = raw as Record<string, unknown>
  if (
    typeof obj.id === "string" &&
    obj.id.length > 0 &&
    typeof obj.revision === "number" &&
    Number.isInteger(obj.revision) &&
    obj.revision >= 1
  ) {
    return { id: obj.id, revision: obj.revision }
  }
  return null
}

function classifyCommitError(
  err: unknown,
  entry: InternalQueueEntry,
  timedOut: boolean,
): CommitErrorInfo {
  const occurredAtMs = nowMs()
  if (timedOut) {
    return {
      code: "COMMIT_TIMEOUT",
      kind: "timeout",
      message: "Commit request timed out before receiving an official Core receipt.",
      httpStatus: null,
      retryable: true,
      commandId: entry.commandId,
      idempotencyKey: entry.idempotencyKey,
      expectedHead: entry.pinnedExpectedHead
        ? { ...entry.pinnedExpectedHead }
        : null,
      latestServerHead: null,
      occurredAtMs,
    }
  }

  const obj =
    err && typeof err === "object"
      ? (err as Record<string, unknown>)
      : null
  const rawCode =
    obj && typeof obj.code === "string" && obj.code.length > 0
      ? obj.code
      : null
  const httpStatus =
    obj && typeof obj.httpStatus === "number"
      ? obj.httpStatus
      : obj && typeof obj.status === "number"
        ? obj.status
        : null
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "Commit request failed."
  const message = sanitizePublicMessage(rawMessage, "Commit request failed.")
  const details =
    obj && obj.details && typeof obj.details === "object"
      ? (obj.details as Record<string, unknown>)
      : null
  const latestFromDetails =
    extractArtifactRef(details?.currentHead) ??
    extractArtifactRef(details?.actualHead) ??
    extractArtifactRef(details?.latestHead) ??
    extractArtifactRef(details?.head)

  if (rawCode === "REVISION_CONFLICT" || httpStatus === 409) {
    return {
      code: rawCode ?? "REVISION_CONFLICT",
      kind: "conflict",
      message,
      httpStatus: httpStatus ?? 409,
      retryable: false,
      commandId: entry.commandId,
      idempotencyKey: entry.idempotencyKey,
      expectedHead: entry.pinnedExpectedHead
        ? { ...entry.pinnedExpectedHead }
        : null,
      latestServerHead: latestFromDetails,
      occurredAtMs,
    }
  }

  if (
    rawCode === "PERMISSION_DENIED" ||
    rawCode === "UNAUTHORIZED" ||
    httpStatus === 403 ||
    httpStatus === 401
  ) {
    return {
      code: rawCode ?? (httpStatus === 401 ? "UNAUTHORIZED" : "PERMISSION_DENIED"),
      kind: "permission-denied",
      message,
      httpStatus: httpStatus ?? 403,
      retryable: false,
      commandId: entry.commandId,
      idempotencyKey: entry.idempotencyKey,
      expectedHead: entry.pinnedExpectedHead
        ? { ...entry.pinnedExpectedHead }
        : null,
      latestServerHead: null,
      occurredAtMs,
    }
  }

  if (rawCode === "STALE_OBSERVATION") {
    return {
      code: "STALE_OBSERVATION",
      kind: "stale-observation",
      message,
      httpStatus,
      retryable: false,
      commandId: entry.commandId,
      idempotencyKey: entry.idempotencyKey,
      expectedHead: entry.pinnedExpectedHead
        ? { ...entry.pinnedExpectedHead }
        : null,
      latestServerHead: null,
      occurredAtMs,
    }
  }

  const lowerMsg = rawMessage.toLowerCase()
  const isNetworkLike =
    rawCode === "NETWORK_ERROR" ||
    rawCode === "SERVICE_UNREACHABLE" ||
    rawCode === "OFFLINE" ||
    err instanceof TypeError ||
    lowerMsg.includes("network") ||
    lowerMsg.includes("failed to fetch") ||
    lowerMsg.includes("offline") ||
    lowerMsg.includes("disconnect") ||
    lowerMsg.includes("econnrefused") ||
    lowerMsg.includes("econnreset") ||
    lowerMsg.includes("socket")

  if (isNetworkLike) {
    return {
      code: rawCode ?? "NETWORK_ERROR",
      kind: "network",
      message,
      httpStatus,
      retryable: true,
      commandId: entry.commandId,
      idempotencyKey: entry.idempotencyKey,
      expectedHead: entry.pinnedExpectedHead
        ? { ...entry.pinnedExpectedHead }
        : null,
      latestServerHead: null,
      occurredAtMs,
    }
  }

  const retryable =
    obj && typeof obj.retryable === "boolean"
      ? obj.retryable
      : httpStatus !== null && httpStatus >= 500

  return {
    code: rawCode ?? "COMMIT_FAILED",
    kind: "unknown",
    message,
    httpStatus,
    retryable,
    commandId: entry.commandId,
    idempotencyKey: entry.idempotencyKey,
    expectedHead: entry.pinnedExpectedHead
      ? { ...entry.pinnedExpectedHead }
      : null,
    latestServerHead: latestFromDetails,
    occurredAtMs,
  }
}

export class StrokeCommitQueueError extends Error {
  readonly info: CommitErrorInfo
  readonly code: string

  constructor(info: CommitErrorInfo) {
    super(info.message)
    this.name = "StrokeCommitQueueError"
    this.info = info
    this.code = info.code
  }
}

/**
 * Per-draft serial stroke commit queue with backpressure, oversized single-stroke
 * staging, exact same-key retry, and flush barriers for save/export/submitReview.
 *
 * Plan §7.2 invariants:
 * - Strictly 1 in-flight commit per draftId; previous official receipt supplies next expectedHead.
 * - Pauses accepting new strokes at >= maxUnconfirmedStrokes (8) OR >= maxUnconfirmedBytes (8 MiB).
 * - Oversized single stroke (> maxUnconfirmedBytes) is staged separately and waits for its own receipt.
 * - Preserves uncommitted entries on network error, timeout, conflict, or permission error.
 * - Retry reuses the EXACT same commandId + idempotencyKey + pinned expectedHead (0 duplicates).
 */
export class StrokeCommitQueue {
  private readonly maxUnconfirmedStrokes: number
  private readonly maxUnconfirmedBytes: number
  private readonly commitTimeoutMs: number
  private readonly commitStroke: StrokeCommitQueueOptions["commitStroke"]
  private readonly inspectDraft?: StrokeCommitQueueOptions["inspectDraft"]
  private readonly onDraftStateChange?: StrokeCommitQueueOptions["onDraftStateChange"]
  private readonly onEvent?: StrokeCommitQueueOptions["onEvent"]

  private readonly lanes = new Map<string, DraftLane>()
  private readonly lifecycleAbort = new AbortController()
  private sequence = 0
  private disposed = false

  constructor(options: StrokeCommitQueueOptions) {
    this.maxUnconfirmedStrokes = Math.max(
      1,
      Math.trunc(
        options.maxUnconfirmedStrokes ?? DEFAULT_MAX_UNCONFIRMED_STROKES,
      ),
    )
    this.maxUnconfirmedBytes = Math.max(
      1,
      Math.trunc(options.maxUnconfirmedBytes ?? DEFAULT_MAX_UNCONFIRMED_BYTES),
    )
    this.commitTimeoutMs = Math.max(0, options.commitTimeoutMs ?? 0)
    this.commitStroke = options.commitStroke
    this.inspectDraft = options.inspectDraft
    this.onDraftStateChange = options.onDraftStateChange
    this.onEvent = options.onEvent
  }

  registerDraft(draftId: string, initialHead: ArtifactRef): DraftQueueSnapshot {
    const existing = this.lanes.get(draftId)
    if (existing) {
      if (
        existing.entries.length === 0 &&
        (existing.confirmedHead.id !== initialHead.id ||
          initialHead.revision >= existing.confirmedHead.revision)
      ) {
        existing.confirmedHead = { ...initialHead }
      }
      return this.snapshotLane(existing)
    }

    const lane: DraftLane = {
      draftId,
      confirmedHead: { ...initialHead },
      entries: [],
      inFlightAbort: null,
      running: false,
      pumpGeneration: 0,
      lastReceipt: null,
      receiptsCount: 0,
      lastError: null,
      lastBackpressurePaused: false,
      lastBackpressureReason: null,
      lastOversizedStaging: false,
      drainWaiters: [],
    }
    this.lanes.set(draftId, lane)
    return this.snapshotLane(lane)
  }

  syncConfirmedHead(draftId: string, head: ArtifactRef): DraftQueueSnapshot | null {
    const lane = this.lanes.get(draftId)
    if (!lane) return null
    lane.confirmedHead = { ...head }
    const snap = this.snapshotLane(lane)
    this.onDraftStateChange?.(snap)
    return snap
  }

  getDraftSnapshot(draftId: string): DraftQueueSnapshot {
    const lane = this.lanes.get(draftId)
    if (!lane) {
      return {
        draftId,
        confirmedHead: null,
        status: "idle",
        hostSaveStatus: "idle",
        dirty: false,
        inFlightCommandId: null,
        unconfirmedCount: 0,
        unconfirmedBytes: 0,
        maxUnconfirmedStrokes: this.maxUnconfirmedStrokes,
        maxUnconfirmedBytes: this.maxUnconfirmedBytes,
        backpressurePaused: false,
        backpressureReason: null,
        oversizedStaging: false,
        pendingEntries: [],
        lastReceipt: null,
        receiptsCount: 0,
        lastError: null,
      }
    }
    return this.snapshotLane(lane)
  }

  enqueue(input: QueuedStrokeInput): EnqueueStrokeResult {
    const payloadBytes =
      input.payloadBytes !== undefined
        ? Math.max(0, Math.trunc(input.payloadBytes))
        : estimateStrokePayloadBytes(input)

    if (this.disposed) {
      return {
        accepted: false,
        commandId: null,
        idempotencyKey: null,
        payloadBytes,
        oversizedStaged: false,
        rejectionReason: "DISPOSED",
        snapshot: this.getDraftSnapshot(input.draftId),
      }
    }

    const lane = this.lanes.get(input.draftId)
    if (!lane) {
      return {
        accepted: false,
        commandId: null,
        idempotencyKey: null,
        payloadBytes,
        oversizedStaged: false,
        rejectionReason: "DRAFT_NOT_REGISTERED",
        snapshot: this.getDraftSnapshot(input.draftId),
      }
    }

    const currentSnap = this.snapshotLane(lane)
    if (lane.entries.some((e) => e.status === "failed")) {
      return {
        accepted: false,
        commandId: null,
        idempotencyKey: null,
        payloadBytes,
        oversizedStaged: false,
        rejectionReason: "ERROR_RECOVERY_REQUIRED",
        snapshot: currentSnap,
      }
    }

    if (currentSnap.oversizedStaging) {
      return {
        accepted: false,
        commandId: null,
        idempotencyKey: null,
        payloadBytes,
        oversizedStaged: false,
        rejectionReason: "OVERSIZED_STAGING_ACTIVE",
        snapshot: currentSnap,
      }
    }

    if (currentSnap.backpressurePaused) {
      return {
        accepted: false,
        commandId: null,
        idempotencyKey: null,
        payloadBytes,
        oversizedStaged: false,
        rejectionReason: "BACKPRESSURE_PAUSED",
        snapshot: currentSnap,
      }
    }

    const oversized = payloadBytes > this.maxUnconfirmedBytes
    this.sequence += 1
    const commandId =
      input.commandId?.trim() || createStableId("cmd", this.sequence)
    const idempotencyKey =
      input.idempotencyKey?.trim() || createStableId("idem", this.sequence)

    const entry: InternalQueueEntry = {
      commandId,
      idempotencyKey,
      draftId: input.draftId,
      segmentId: input.segmentId,
      operation: input.operation,
      plane: input.plane,
      sliceIndex: input.sliceIndex,
      pointsLPS: input.pointsLPS.map((p) => [p[0], p[1], p[2]] as Vec3),
      ...(input.pointsPixel
        ? {
            pointsPixel: input.pointsPixel.map(
              (p) => [p[0], p[1]] as Vec2,
            ),
          }
        : {}),
      ...(input.observation ? { observation: { ...input.observation } } : {}),
      radiusMm: input.radiusMm,
      ...(input.expectedFrameId
        ? { expectedFrameId: input.expectedFrameId }
        : {}),
      ...(input.expectedGrid ? { expectedGrid: input.expectedGrid } : {}),
      payloadBytes,
      oversized,
      status: "queued",
      attemptCount: 0,
      pinnedExpectedHead: null,
      enqueuedAtMs: nowMs(),
      startedAtMs: null,
      lastError: null,
      studySessionId: input.studySessionId ?? null,
    }

    lane.entries.push(entry)
    lane.lastError = null

    const snapAfterEnqueue = this.notifyLaneChange(lane)
    this.emitEvent({
      type: "commitQueued",
      timestampMs: nowMs(),
      draftId: lane.draftId,
      studySessionId: entry.studySessionId,
      commandId: entry.commandId,
      idempotencyKey: entry.idempotencyKey,
      oversizedStaging: snapAfterEnqueue.oversizedStaging,
      unconfirmedCount: snapAfterEnqueue.unconfirmedCount,
      unconfirmedBytes: snapAfterEnqueue.unconfirmedBytes,
    })

    if (!lane.running) {
      void this.pumpLane(lane)
    }

    return {
      accepted: true,
      commandId: entry.commandId,
      idempotencyKey: entry.idempotencyKey,
      payloadBytes: entry.payloadBytes,
      oversizedStaged: oversized,
      rejectionReason: null,
      snapshot: this.snapshotLane(lane),
    }
  }

  /**
   * Retries the failed head entry for `draftId` reusing the EXACT same
   * commandId, idempotencyKey, and pinned expectedHead (0 duplicates).
   */
  retryPending(draftId: string): boolean {
    if (this.disposed) return false
    const lane = this.lanes.get(draftId)
    if (!lane || lane.running) return false
    const head = lane.entries[0]
    if (!head || head.status !== "failed") return false

    head.status = "queued"
    head.lastError = null
    lane.lastError = null

    this.notifyLaneChange(lane)
    this.emitEvent({
      type: "commitRetryStarted",
      timestampMs: nowMs(),
      draftId: lane.draftId,
      studySessionId: head.studySessionId,
      commandId: head.commandId,
      idempotencyKey: head.idempotencyKey,
      attemptCount: head.attemptCount + 1,
    })

    void this.pumpLane(lane)
    return true
  }

  /**
   * Explicit conflict recovery: rebases the preserved pending stroke onto the
   * latest confirmed server head (assigning a new idempotencyKey for the new
   * expectedHead so Core never raises IDEMPOTENCY_CONFLICT).
   */
  async rebaseAndRetryPending(
    draftId: string,
    explicitServerHead?: ArtifactRef,
  ): Promise<boolean> {
    if (this.disposed) return false
    const lane = this.lanes.get(draftId)
    if (!lane || lane.running) return false
    const head = lane.entries[0]
    if (!head || head.status !== "failed") return false

    let nextHead =
      explicitServerHead ?? head.lastError?.latestServerHead ?? null
    if (!nextHead && this.inspectDraft) {
      try {
        const inspected = await this.inspectDraft(draftId, {
          signal: this.lifecycleAbort.signal,
        })
        nextHead = inspected.draft.head
      } catch {
        return false
      }
    }
    if (!nextHead) return false

    lane.confirmedHead = { ...nextHead }
    this.sequence += 1
    head.pinnedExpectedHead = null
    head.idempotencyKey = createStableId("idem-rebase", this.sequence)
    head.status = "queued"
    head.lastError = null
    lane.lastError = null

    this.notifyLaneChange(lane)
    this.emitEvent({
      type: "commitRetryStarted",
      timestampMs: nowMs(),
      draftId: lane.draftId,
      studySessionId: head.studySessionId,
      commandId: head.commandId,
      idempotencyKey: head.idempotencyKey,
      head: { ...nextHead },
      attemptCount: head.attemptCount + 1,
    })

    void this.pumpLane(lane)
    return true
  }

  discardPending(draftId: string): number {
    const lane = this.lanes.get(draftId)
    if (!lane) return 0
    lane.pumpGeneration += 1
    if (lane.inFlightAbort) {
      lane.inFlightAbort.abort()
      lane.inFlightAbort = null
    }
    const discardedCount = lane.entries.length
    const studySessionId = lane.entries[0]?.studySessionId ?? null
    lane.entries.length = 0
    lane.running = false
    lane.lastError = null

    const snap = this.notifyLaneChange(lane)
    if (discardedCount > 0) {
      this.emitEvent({
        type: "commitDiscarded",
        timestampMs: nowMs(),
        draftId: lane.draftId,
        studySessionId,
        unconfirmedCount: 0,
        unconfirmedBytes: 0,
      })
    }
    this.resolveDrainWaiters(lane, snap)
    return discardedCount
  }

  waitForPendingCommits(draftId: string): Promise<DraftQueueSnapshot> {
    const lane = this.lanes.get(draftId)
    if (!lane) {
      return Promise.resolve(this.getDraftSnapshot(draftId))
    }
    if (lane.entries.length === 0) {
      return Promise.resolve(this.snapshotLane(lane))
    }
    const failedEntry = lane.entries.find((e) => e.status === "failed")
    if (failedEntry?.lastError) {
      return Promise.reject(new StrokeCommitQueueError(failedEntry.lastError))
    }
    return new Promise<DraftQueueSnapshot>((resolve, reject) => {
      lane.drainWaiters.push({ resolve, reject })
    })
  }

  async flushBeforeAction(
    action: FlushActionKind,
    draftId: string,
  ): Promise<DraftQueueSnapshot> {
    const lane = this.lanes.get(draftId)
    const studySessionId = lane?.entries[0]?.studySessionId ?? null
    this.emitEvent({
      type: "actionFlushStarted",
      timestampMs: nowMs(),
      draftId,
      studySessionId,
      action,
      unconfirmedCount: lane?.entries.length ?? 0,
    })
    try {
      const snap = await this.waitForPendingCommits(draftId)
      this.emitEvent({
        type: "actionFlushCompleted",
        timestampMs: nowMs(),
        draftId,
        studySessionId,
        action,
        head: snap.confirmedHead,
        unconfirmedCount: snap.unconfirmedCount,
      })
      return snap
    } catch (err) {
      const info =
        err instanceof StrokeCommitQueueError
          ? err.info
          : {
              code: "FLUSH_BLOCKED",
              kind: "unknown" as const,
              message: sanitizePublicMessage(
                err instanceof Error ? err.message : String(err),
                "Action blocked by pending commit failure.",
              ),
              httpStatus: null,
              retryable: false,
              commandId: "",
              idempotencyKey: "",
              expectedHead: lane?.confirmedHead ?? null,
              latestServerHead: null,
              occurredAtMs: nowMs(),
            }
      this.emitEvent({
        type: "actionFlushBlocked",
        timestampMs: nowMs(),
        draftId,
        studySessionId,
        action,
        error: info,
      })
      throw err
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifecycleAbort.abort()
    for (const lane of this.lanes.values()) {
      lane.pumpGeneration += 1
      if (lane.inFlightAbort) {
        lane.inFlightAbort.abort()
        lane.inFlightAbort = null
      }
      lane.running = false
      const waiters = lane.drainWaiters.splice(0, lane.drainWaiters.length)
      const abortErr = new Error("StrokeCommitQueue disposed.")
      abortErr.name = "AbortError"
      for (const w of waiters) {
        w.reject(abortErr)
      }
      lane.entries.length = 0
    }
    this.lanes.clear()
  }

  private async pumpLane(lane: DraftLane): Promise<void> {
    if (lane.running || this.disposed) return
    lane.running = true
    const myGen = lane.pumpGeneration

    try {
      while (
        !this.disposed &&
        myGen === lane.pumpGeneration &&
        lane.entries.length > 0
      ) {
        const entry = lane.entries[0]
        if (entry.status !== "queued") {
          break
        }

        // Pin expectedHead ONCE per entry so exact same-key retries send identical input
        if (!entry.pinnedExpectedHead) {
          entry.pinnedExpectedHead = { ...lane.confirmedHead }
        }

        entry.status = "in-flight"
        entry.attemptCount += 1
        entry.startedAtMs = nowMs()
        entry.lastError = null
        lane.lastError = null

        const attemptAbort = new AbortController()
        lane.inFlightAbort = attemptAbort

        const onLifecycleAbort = () => attemptAbort.abort()
        this.lifecycleAbort.signal.addEventListener("abort", onLifecycleAbort, {
          once: true,
        })

        let timedOut = false
        let timeoutHandle: ReturnType<typeof setTimeout> | null = null

        const startSnap = this.notifyLaneChange(lane)
        this.emitEvent({
          type: "commitStarted",
          timestampMs: nowMs(),
          draftId: lane.draftId,
          studySessionId: entry.studySessionId,
          commandId: entry.commandId,
          idempotencyKey: entry.idempotencyKey,
          previousHead: { ...entry.pinnedExpectedHead },
          attemptCount: entry.attemptCount,
          unconfirmedCount: startSnap.unconfirmedCount,
          unconfirmedBytes: startSnap.unconfirmedBytes,
        })

        const effectiveObservation: StrokeObservationMapping | undefined =
          entry.observation
            ? {
                ...entry.observation,
                sourceRevision: { ...entry.pinnedExpectedHead },
              }
            : undefined

        const req: EmbedApplyStrokeRequest = {
          commandId: entry.commandId,
          idempotencyKey: entry.idempotencyKey,
          draftId: entry.draftId,
          expectedHead: { ...entry.pinnedExpectedHead },
          segmentId: entry.segmentId,
          operation: entry.operation,
          plane: entry.plane,
          sliceIndex: entry.sliceIndex,
          pointsLPS: entry.pointsLPS,
          ...(entry.pointsPixel ? { pointsPixel: entry.pointsPixel } : {}),
          ...(effectiveObservation ? { observation: effectiveObservation } : {}),
          radiusMm: entry.radiusMm,
          unit: "mm",
          ...(entry.expectedFrameId
            ? { expectedFrameId: entry.expectedFrameId }
            : {}),
          ...(entry.expectedGrid ? { expectedGrid: entry.expectedGrid } : {}),
        }

        try {
          const commitPromise = Promise.resolve().then(() =>
            this.commitStroke(req, {
              signal: attemptAbort.signal,
            }),
          )
          // Suppress unhandled rejection if timeout/discard wins before commitPromise settles
          commitPromise.catch(() => {})

          let receipt: EmbedApplyStrokeReceipt
          if (this.commitTimeoutMs > 0) {
            const timeoutPromise = new Promise<never>((_resolve, reject) => {
              timeoutHandle = setTimeout(() => {
                timedOut = true
                attemptAbort.abort()
                const err = new Error(
                  "Commit request timed out before receiving an official Core receipt.",
                )
                err.name = "TimeoutError"
                reject(err)
              }, this.commitTimeoutMs)
            })
            receipt = await Promise.race([commitPromise, timeoutPromise])
          } else {
            receipt = await commitPromise
          }

          if (timeoutHandle !== null) clearTimeout(timeoutHandle)
          this.lifecycleAbort.signal.removeEventListener(
            "abort",
            onLifecycleAbort,
          )
          if (lane.inFlightAbort === attemptAbort) {
            lane.inFlightAbort = null
          }

          if (this.disposed || myGen !== lane.pumpGeneration || timedOut) return
          if (lane.entries[0] !== entry) {
            continue
          }

          lane.entries.shift()
          lane.confirmedHead = { ...receipt.head }
          lane.lastReceipt = receipt
          lane.receiptsCount += 1
          lane.lastError = null

          const snapAfterSuccess = this.notifyLaneChange(lane)
          this.emitEvent({
            type: "commitSucceeded",
            timestampMs: nowMs(),
            draftId: lane.draftId,
            studySessionId: entry.studySessionId,
            commandId: entry.commandId,
            idempotencyKey: entry.idempotencyKey,
            previousHead: { ...receipt.previousHead },
            head: { ...receipt.head },
            receipt,
            unconfirmedCount: snapAfterSuccess.unconfirmedCount,
            unconfirmedBytes: snapAfterSuccess.unconfirmedBytes,
            oversizedStaging: snapAfterSuccess.oversizedStaging,
          })

          if (lane.entries.length === 0) {
            this.resolveDrainWaiters(lane, snapAfterSuccess)
          }
        } catch (err) {
          if (timeoutHandle !== null) clearTimeout(timeoutHandle)
          this.lifecycleAbort.signal.removeEventListener(
            "abort",
            onLifecycleAbort,
          )
          if (lane.inFlightAbort === attemptAbort) {
            lane.inFlightAbort = null
          }

          if (this.disposed || myGen !== lane.pumpGeneration) return
          if (lane.entries[0] !== entry) {
            continue
          }
          if (!timedOut && isAbortError(err) && attemptAbort.signal.aborted) {
            // Explicitly aborted via discard/dispose
            break
          }

          let errorInfo = classifyCommitError(err, entry, timedOut)

          // On REVISION_CONFLICT, enrich with latestServerHead via inspectDraft when available
          if (
            errorInfo.kind === "conflict" &&
            !errorInfo.latestServerHead &&
            this.inspectDraft
          ) {
            try {
              const inspected = await this.inspectDraft(lane.draftId, {
                signal: this.lifecycleAbort.signal,
              })
              if (
                !this.disposed &&
                myGen === lane.pumpGeneration &&
                lane.entries[0] === entry
              ) {
                errorInfo = {
                  ...errorInfo,
                  latestServerHead: { ...inspected.draft.head },
                }
              }
            } catch {
              // Best-effort head refresh
            }
          }

          if (
            this.disposed ||
            myGen !== lane.pumpGeneration ||
            lane.entries[0] !== entry
          ) {
            return
          }

          entry.status = "failed"
          entry.lastError = errorInfo
          lane.lastError = errorInfo

          const snapAfterFailure = this.notifyLaneChange(lane)
          this.emitEvent({
            type: "commitFailed",
            timestampMs: nowMs(),
            draftId: lane.draftId,
            studySessionId: entry.studySessionId,
            commandId: entry.commandId,
            idempotencyKey: entry.idempotencyKey,
            error: errorInfo,
            attemptCount: entry.attemptCount,
            unconfirmedCount: snapAfterFailure.unconfirmedCount,
            unconfirmedBytes: snapAfterFailure.unconfirmedBytes,
          })

          this.rejectDrainWaiters(lane, new StrokeCommitQueueError(errorInfo))
          break
        }
      }
    } finally {
      if (myGen === lane.pumpGeneration) {
        lane.running = false
      }
    }
  }

  private resolveDrainWaiters(lane: DraftLane, snap: DraftQueueSnapshot): void {
    const waiters = lane.drainWaiters.splice(0, lane.drainWaiters.length)
    for (const w of waiters) {
      w.resolve(snap)
    }
  }

  private rejectDrainWaiters(lane: DraftLane, err: Error): void {
    const waiters = lane.drainWaiters.splice(0, lane.drainWaiters.length)
    for (const w of waiters) {
      w.reject(err)
    }
  }

  private snapshotLane(lane: DraftLane): DraftQueueSnapshot {
    const unconfirmedCount = lane.entries.length
    let unconfirmedBytes = 0
    let hasOversized = false
    let inFlightCommandId: string | null = null
    let failedEntry: InternalQueueEntry | null = null

    for (const e of lane.entries) {
      unconfirmedBytes += e.payloadBytes
      if (e.oversized) hasOversized = true
      if (e.status === "in-flight") inFlightCommandId = e.commandId
      if (e.status === "failed" && !failedEntry) failedEntry = e
    }

    let backpressureReason: BackpressureReason = null
    if (hasOversized) {
      backpressureReason = "oversized-staging"
    } else if (unconfirmedCount >= this.maxUnconfirmedStrokes) {
      backpressureReason = "stroke-limit"
    } else if (unconfirmedBytes >= this.maxUnconfirmedBytes) {
      backpressureReason = "byte-limit"
    }
    const backpressurePaused = backpressureReason !== null

    let status: DraftQueueDetailedStatus = "saved"
    let hostSaveStatus: HostSaveStatus = "saved"
    if (failedEntry?.lastError) {
      if (failedEntry.lastError.kind === "conflict") {
        status = "conflict"
      } else if (
        failedEntry.lastError.kind === "network" ||
        failedEntry.lastError.kind === "timeout"
      ) {
        status = "offline-paused"
      } else {
        status = "error"
      }
      hostSaveStatus = "error"
    } else if (unconfirmedCount > 0) {
      status = "submitting"
      hostSaveStatus = "submitting"
    } else {
      status = "saved"
      hostSaveStatus = "saved"
    }

    return {
      draftId: lane.draftId,
      confirmedHead: { ...lane.confirmedHead },
      status,
      hostSaveStatus,
      dirty: unconfirmedCount > 0,
      inFlightCommandId,
      unconfirmedCount,
      unconfirmedBytes,
      maxUnconfirmedStrokes: this.maxUnconfirmedStrokes,
      maxUnconfirmedBytes: this.maxUnconfirmedBytes,
      backpressurePaused,
      backpressureReason,
      oversizedStaging: hasOversized,
      pendingEntries: lane.entries.map((e) => ({
        commandId: e.commandId,
        idempotencyKey: e.idempotencyKey,
        draftId: e.draftId,
        segmentId: e.segmentId,
        operation: e.operation,
        plane: e.plane,
        sliceIndex: e.sliceIndex,
        pointsLPS: e.pointsLPS,
        ...(e.pointsPixel ? { pointsPixel: e.pointsPixel } : {}),
        ...(e.observation ? { observation: { ...e.observation } } : {}),
        radiusMm: e.radiusMm,
        payloadBytes: e.payloadBytes,
        oversized: e.oversized,
        status: e.status,
        attemptCount: e.attemptCount,
        pinnedExpectedHead: e.pinnedExpectedHead
          ? { ...e.pinnedExpectedHead }
          : null,
        enqueuedAtMs: e.enqueuedAtMs,
        startedAtMs: e.startedAtMs,
        lastError: e.lastError ? { ...e.lastError } : null,
        studySessionId: e.studySessionId,
      })),
      lastReceipt: lane.lastReceipt,
      receiptsCount: lane.receiptsCount,
      lastError: lane.lastError ? { ...lane.lastError } : null,
    }
  }

  private notifyLaneChange(lane: DraftLane): DraftQueueSnapshot {
    const snap = this.snapshotLane(lane)
    if (
      snap.backpressurePaused !== lane.lastBackpressurePaused ||
      snap.backpressureReason !== lane.lastBackpressureReason ||
      snap.oversizedStaging !== lane.lastOversizedStaging
    ) {
      lane.lastBackpressurePaused = snap.backpressurePaused
      lane.lastBackpressureReason = snap.backpressureReason
      lane.lastOversizedStaging = snap.oversizedStaging
      this.emitEvent({
        type: "backpressureChanged",
        timestampMs: nowMs(),
        draftId: lane.draftId,
        studySessionId: lane.entries[0]?.studySessionId ?? null,
        backpressurePaused: snap.backpressurePaused,
        backpressureReason: snap.backpressureReason,
        oversizedStaging: snap.oversizedStaging,
        unconfirmedCount: snap.unconfirmedCount,
        unconfirmedBytes: snap.unconfirmedBytes,
      })
    }
    this.onDraftStateChange?.(snap)
    return snap
  }

  private emitEvent(event: StrokeQueueEvent): void {
    this.onEvent?.(event)
  }
}
