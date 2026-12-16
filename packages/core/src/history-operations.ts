import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import {
  type ApiError,
  type ArtifactRef,
  ArtifactRefSchema,
  type AssetRef,
  type AuthPrincipal,
  type CheckpointCompactInput,
  CheckpointCompactInputSchema,
  type CheckpointCompactOutput,
  CheckpointCompactOutputSchema,
  type CheckpointFaultMode,
  type CheckpointTriggerReason,
  DEFAULT_CHECKPOINT_BYTES_RATIO,
  DEFAULT_CHECKPOINT_MAX_REPLAY_MS,
  DEFAULT_CHECKPOINT_MAX_STROKES,
  DEFAULT_CHECKPOINT_MIN_PATCH_BYTES,
  type DraftCheckpointDiagnostic,
  DraftCheckpointDiagnosticSchema,
  type DraftCheckpointStatus,
  DraftCheckpointStatusSchema,
  type DraftHistoryStateSummary,
  type DraftRecord,
  type DraftRedoInput,
  DraftRedoInputSchema,
  type DraftRedoOutput,
  DraftRedoOutputSchema,
  type DraftUndoInput,
  DraftUndoInputSchema,
  type DraftUndoOutput,
  DraftUndoOutputSchema,
  type HistoryAction,
  HistoryActionSchema,
  type HistoryDiffInput,
  HistoryDiffInputSchema,
  type HistoryDiffOutput,
  HistoryDiffOutputSchema,
  type HistoryRestoreInput,
  HistoryRestoreInputSchema,
  type HistoryRestoreOutput,
  HistoryRestoreOutputSchema,
  type RevisionRecord,
  SCHEMA_VERSION,
  SegmentPatchEntrySchema,
  SERVICE_PERMISSIONS,
  SafeIdSchema,
  type SegmentationPatchRecord,
  SegmentationPatchRecordSchema,
  SegmentationPayloadSchema,
  type SegmentationSegmentRecord,
  SegmentationSegmentRecordSchema,
  type WorkerHistoryApplyPatchData,
  type WorkerHistoryApplyPatchItem,
  type WorkerHistoryApplyPatchPayload,
  type WorkerHistoryCompactData,
  type WorkerHistoryCompactPayload,
  type WorkerHistoryCompactSegmentTask,
  type WorkerHistoryDiffData,
  type WorkerHistoryDiffPayload,
  type WorkerHistoryFallbackChain,
  type WorkerHistoryPatchStepInput,
  type WorkerHistorySegmentInput,
  type WorkerProgressMessage,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "./errors.js"
import {
  assertCommentGrantAuthorizedInAuthHook,
  resolveAndEnforceEditGrantScope,
} from "./comment-operations.js"
import type { OperationRegistry } from "./operation-registry.js"
import { stagingDirPath } from "./paths.js"
import { loadPinnedSegmentationForProject } from "./seg-operations.js"
import type { StagedCasFileInput, WorkspaceStore } from "./store.js"
import { hashFileStreamingSync } from "./uploads.js"

const ACTIVE_CHECKPOINT_JOB_STATUSES = new Set([
  "queued",
  "running",
  "validating",
  "cancelling",
])

export interface CheckpointPolicyOptions {
  readonly maxStrokes?: number
  readonly minPatchBytes?: number
  readonly checkpointBytesRatio?: number
  readonly maxReplayMs?: number
  readonly compactionDelayMs?: number
  readonly faultMode?: CheckpointFaultMode
  readonly autoTrigger?: boolean
  readonly getFaultMode?: () => CheckpointFaultMode | undefined
  readonly getObservedReplayMsOverride?: (draftId: string) => number | undefined
}

export interface ResolvedCheckpointPolicy {
  readonly maxStrokes: number
  readonly minPatchBytes: number
  readonly checkpointBytesRatio: number
  readonly maxReplayMs: number
  readonly compactionDelayMs: number
  readonly faultMode: CheckpointFaultMode
  readonly autoTrigger: boolean
  readonly getFaultMode?: () => CheckpointFaultMode | undefined
  readonly getObservedReplayMsOverride?: (draftId: string) => number | undefined
}

export function resolveCheckpointPolicy(
  options?: CheckpointPolicyOptions,
): ResolvedCheckpointPolicy {
  return {
    maxStrokes: options?.maxStrokes ?? DEFAULT_CHECKPOINT_MAX_STROKES,
    minPatchBytes: options?.minPatchBytes ?? DEFAULT_CHECKPOINT_MIN_PATCH_BYTES,
    checkpointBytesRatio:
      options?.checkpointBytesRatio ?? DEFAULT_CHECKPOINT_BYTES_RATIO,
    maxReplayMs: options?.maxReplayMs ?? DEFAULT_CHECKPOINT_MAX_REPLAY_MS,
    compactionDelayMs: options?.compactionDelayMs ?? 0,
    faultMode: options?.faultMode ?? "none",
    autoTrigger: options?.autoTrigger ?? true,
    getFaultMode: options?.getFaultMode,
    getObservedReplayMsOverride: options?.getObservedReplayMsOverride,
  }
}

export function computeCheckpointPatchBytesThreshold(
  lastCheckpointBytes: number,
  policy: Pick<
    ResolvedCheckpointPolicy,
    "minPatchBytes" | "checkpointBytesRatio"
  >,
): number {
  return Math.max(
    policy.minPatchBytes,
    Math.ceil(lastCheckpointBytes * policy.checkpointBytesRatio),
  )
}

type OmitSchemaVersion<T> = {
  [K in keyof T as K extends "schemaVersion"
    ? never
    : string extends K
      ? never
      : K]: T[K]
}

export type HistoryApplyPatchWorkerRequest =
  OmitSchemaVersion<WorkerHistoryApplyPatchPayload>
export type HistoryApplyPatchWorkerResult =
  | { readonly ok: true; readonly result: WorkerHistoryApplyPatchData }
  | { readonly ok: false; readonly error: ApiError }

export type HistoryDiffWorkerRequest =
  OmitSchemaVersion<WorkerHistoryDiffPayload>
export type HistoryDiffWorkerResult =
  | { readonly ok: true; readonly result: WorkerHistoryDiffData }
  | { readonly ok: false; readonly error: ApiError }

export type HistoryCompactCheckpointWorkerRequest =
  OmitSchemaVersion<WorkerHistoryCompactPayload>
export type HistoryCompactCheckpointWorkerResult =
  | { readonly ok: true; readonly result: WorkerHistoryCompactData }
  | { readonly ok: false; readonly error: ApiError }

export interface HistoryWorkerAdapter {
  executeHistoryApplyPatch(
    request: HistoryApplyPatchWorkerRequest,
    options?: { signal?: AbortSignal },
  ): Promise<HistoryApplyPatchWorkerResult>
  executeHistoryDiff(
    request: HistoryDiffWorkerRequest,
    options?: { signal?: AbortSignal },
  ): Promise<HistoryDiffWorkerResult>
  executeHistoryCompactCheckpoint(
    request: HistoryCompactCheckpointWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<HistoryCompactCheckpointWorkerResult>
}

export interface DraftRevisionCommittedHookEvent {
  readonly store: WorkspaceStore
  readonly principal: AuthPrincipal
  readonly workspaceId: string
  readonly projectId: string
  readonly draftId: string
  readonly resultingRevision: ArtifactRef
  readonly patches: readonly SegmentationPatchRecord[]
  readonly measuredReplayMs?: number
}

export interface HistoryOperationsOptions {
  readonly historyWorkerAdapter?: HistoryWorkerAdapter
  readonly checkpointPolicy?: CheckpointPolicyOptions
  readonly now?: () => string
}

function checkpointMetaKey(draftId: string): string {
  return `draft.checkpoint_state.${draftId}`
}

function parseHistoryAction(rev: RevisionRecord): HistoryAction {
  const raw = (rev.payload as { historyAction?: unknown }).historyAction
  const parsed = HistoryActionSchema.safeParse(raw)
  return parsed.success ? parsed.data : "stroke"
}

export function extractRevisionPatches(
  rev: RevisionRecord,
): SegmentationPatchRecord[] {
  const payload = rev.payload as {
    historyPatches?: unknown
    restorePatches?: unknown
    lastPatch?: unknown
    segmentPatches?: unknown
  }
  const rawList = Array.isArray(payload.historyPatches)
    ? payload.historyPatches
    : Array.isArray(payload.restorePatches)
      ? payload.restorePatches
      : payload.lastPatch !== undefined && payload.lastPatch !== null
        ? [payload.lastPatch]
        : []

  const patches: SegmentationPatchRecord[] = []
  for (const item of rawList) {
    const parsed = SegmentationPatchRecordSchema.safeParse(item)
    if (parsed.success && !parsed.data.noChange) {
      patches.push(parsed.data)
    }
  }

  if (patches.length === 0 && Array.isArray(payload.segmentPatches)) {
    for (const item of payload.segmentPatches) {
      const parsed = SegmentPatchEntrySchema.safeParse(item)
      if (!parsed.success || parsed.data.noChange) continue
      const entry = parsed.data
      const normalized = SegmentationPatchRecordSchema.safeParse({
        schemaVersion: SCHEMA_VERSION,
        commandId: entry.commandId,
        draftId: entry.draftId,
        segmentId: entry.segmentId,
        operation:
          entry.operation.includes("erase") || entry.operation.includes("cut")
            ? "erase"
            : "paint",
        plane: entry.plane ?? "axial",
        sliceIndex: entry.sliceIndex ?? 0,
        radiusMm: 1,
        unit: "mm",
        sourceRevision: entry.sourceRevision,
        resultingRevision: entry.resultingRevision,
        bboxIjk: entry.bboxIjk,
        beforeDigestSha256: entry.beforeDigestSha256,
        afterDigestSha256: entry.afterDigestSha256,
        beforeObjectDigestSha256: entry.beforeObjectDigestSha256,
        afterObjectDigestSha256: entry.afterObjectDigestSha256,
        changedSlices: entry.changedSlices,
        recomputedSlices: entry.recomputedSlices,
        encoding: entry.encoding,
        patchByteLength: entry.patchByteLength,
        rleXorByteLength: entry.rleXorByteLength,
        bitmapXorByteLength: entry.bitmapXorByteLength,
        patchAssetRef: entry.patchAssetRef,
        addedVoxels: entry.addedVoxels,
        removedVoxels: entry.removedVoxels,
        netDeltaVoxels: entry.netDeltaVoxels,
        voxelCountBefore: entry.voxelCountBefore,
        voxelCountAfter: entry.voxelCountAfter,
        noChange: false,
        authoritativeAppliedOnce: true,
        clientPatchSuperseded: false,
        inputDigestSha256: entry.afterDigestSha256,
        roiIjk: entry.roiIjk,
        actorId: entry.actorId,
        createdAt: entry.createdAt,
      })
      if (normalized.success) {
        patches.push(normalized.data)
      }
    }
  }

  return patches
}

export function collectDraftRevisionChain(
  store: WorkspaceStore,
  base: ArtifactRef,
  head: ArtifactRef,
): RevisionRecord[] {
  const chainReversed: RevisionRecord[] = []
  const visited = new Set<number>()
  let cursor: number | null = head.revision

  while (cursor !== null && cursor !== base.revision && !visited.has(cursor)) {
    visited.add(cursor)
    const rev = store.getRevision({ id: head.id, revision: cursor })
    if (!rev) break
    chainReversed.push(rev)
    cursor = rev.parentRevision
  }

  chainReversed.reverse()
  return chainReversed
}

export interface DerivedDraftHistoryStack {
  readonly undoStack: RevisionRecord[]
  readonly redoStack: RevisionRecord[]
  readonly redoInvalidated: boolean
  readonly invalidatedAtRevision: number | null
  readonly invalidatedRedoRevisions: number[]
}

export function deriveDraftHistoryStack(
  store: WorkspaceStore,
  draft: DraftRecord,
): DerivedDraftHistoryStack {
  const revisions = collectDraftRevisionChain(store, draft.base, draft.head)
  const undoStack: RevisionRecord[] = []
  let redoStack: RevisionRecord[] = []
  let redoInvalidated = false
  let invalidatedAtRevision: number | null = null
  let invalidatedRedoRevisions: number[] = []

  for (const rev of revisions) {
    const action = parseHistoryAction(rev)
    if (action === "stroke" || action === "restore") {
      if (redoStack.length > 0) {
        redoInvalidated = true
        invalidatedAtRevision = rev.revision
        invalidatedRedoRevisions = redoStack.map((r) => r.revision)
        redoStack = []
      }
      undoStack.push(rev)
    } else if (action === "undo") {
      const popped = undoStack.pop()
      if (popped) {
        redoStack.push(popped)
      }
      redoInvalidated = false
      invalidatedAtRevision = null
      invalidatedRedoRevisions = []
    } else if (action === "redo") {
      const popped = redoStack.pop()
      if (popped) {
        undoStack.push(popped)
      }
    }
  }

  return {
    undoStack,
    redoStack,
    redoInvalidated,
    invalidatedAtRevision,
    invalidatedRedoRevisions,
  }
}

function getPrincipalAllowedSegments(
  principal: AuthPrincipal,
): string[] | null {
  const raw = (principal as { allowedSegments?: unknown }).allowedSegments
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string")
  }
  return null
}

function assertPrincipalSegmentsAuthorized(
  principal: AuthPrincipal,
  segmentIds: readonly string[],
): void {
  const allowed = getPrincipalAllowedSegments(principal)
  if (allowed === null) return
  for (const segId of segmentIds) {
    if (!allowed.includes(segId)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" is not authorized to access or mutate segment "${segId}".`,
        {
          details: {
            reason: "SEGMENT_NOT_AUTHORIZED",
            segmentId: segId,
          },
        },
      )
    }
  }
}

function resolveOptionalAssetDiskPath(
  store: WorkspaceStore,
  assetId: string | null | undefined,
): string | null {
  if (!assetId) return null
  const info = store.getAssetDiskPath(assetId)
  return info ? info.diskPath : null
}

function computeTotalCheckpointBytes(
  segments: readonly SegmentationSegmentRecord[],
): number {
  let total = 0
  for (const seg of segments) {
    total +=
      seg.checkpointAsset?.byteLength ??
      seg.checkpointIndex.payloadByteLength ??
      0
  }
  return total
}

function buildWorkerSegmentInput(
  store: WorkspaceStore,
  projectId: string,
  segRef: ArtifactRef,
  seg: SegmentationSegmentRecord,
  includeFallbacks: boolean,
): WorkerHistorySegmentInput {
  const ckptPath = seg.checkpointIndex.empty
    ? null
    : resolveOptionalAssetDiskPath(store, seg.checkpointAssetId)
  const fallbackChains = includeFallbacks
    ? buildSegmentFallbackChains(store, projectId, segRef, seg.segmentId)
    : []

  return {
    segmentId: seg.segmentId,
    segmentNumber: seg.segmentNumber,
    label: seg.label,
    ...(seg.description ? { description: seg.description } : {}),
    ...(seg.algorithmType ? { algorithmType: seg.algorithmType } : {}),
    ...(seg.algorithmName ? { algorithmName: seg.algorithmName } : {}),
    ...(seg.segmentedPropertyCategory
      ? { segmentedPropertyCategory: seg.segmentedPropertyCategory }
      : {}),
    ...(seg.segmentedPropertyType
      ? { segmentedPropertyType: seg.segmentedPropertyType }
      : {}),
    voxelCount: seg.voxelCount,
    sliceDigestsSha256: seg.sliceDigestsSha256,
    logicalMaskSha256: seg.logicalMaskSha256,
    objectDigestSha256: seg.objectDigestSha256,
    checkpointAssetId: seg.checkpointAssetId,
    checkpointIndex: seg.checkpointIndex,
    checkpointPayloadPath: ckptPath,
    referencedFrameCount: seg.referencedFrameCount,
    zeroFilledSliceCount: seg.zeroFilledSliceCount,
    sourceFrameCount: seg.sourceFrameCount,
    sourceSopReferences: seg.sourceSopReferences,
    ...(fallbackChains.length > 0 ? { fallbackChains } : {}),
  }
}

function buildSegmentFallbackChains(
  store: WorkspaceStore,
  projectId: string,
  targetRef: ArtifactRef,
  segmentId: string,
): WorkerHistoryFallbackChain[] {
  const targetLoaded = loadPinnedSegmentationForProject(
    store,
    projectId,
    targetRef,
  )
  const targetSeg = targetLoaded.segPayload.segments.find(
    (s) => s.segmentId === segmentId,
  )
  if (!targetSeg) return []

  const targetCkptId = targetSeg.checkpointAssetId
  const chains: WorkerHistoryFallbackChain[] = []
  const patchesReversed: WorkerHistoryPatchStepInput[] = []
  const visited = new Set<number>()
  let cursorRev = targetLoaded.revision

  while (cursorRev && !visited.has(cursorRev.revision)) {
    visited.add(cursorRev.revision)
    const revPatches = extractRevisionPatches(cursorRev).filter(
      (p) => p.segmentId === segmentId,
    )
    if (revPatches.length > 0) {
      let broken = false
      for (let i = revPatches.length - 1; i >= 0; i -= 1) {
        const p = revPatches[i]
        if (!p.bboxIjk || !p.patchAssetRef) {
          broken = true
          break
        }
        const patchPath = resolveOptionalAssetDiskPath(
          store,
          p.patchAssetRef.assetId,
        )
        if (!patchPath || !existsSync(patchPath)) {
          broken = true
          break
        }
        patchesReversed.push({
          revision: cursorRev.revision,
          segmentId: p.segmentId,
          bboxIjk: p.bboxIjk,
          beforeDigestSha256: p.beforeDigestSha256,
          afterDigestSha256: p.afterDigestSha256,
          beforeObjectDigestSha256: p.beforeObjectDigestSha256,
          afterObjectDigestSha256: p.afterObjectDigestSha256,
          encoding: p.encoding,
          patchByteLength: p.patchByteLength,
          patchSha256: p.patchAssetRef.sha256,
          patchPayloadPath: patchPath,
        })
      }
      if (broken) break
    }

    if (cursorRev.parentRevision === null) break
    const parentRef: ArtifactRef = {
      id: targetRef.id,
      revision: cursorRev.parentRevision,
    }
    const parentLoaded = loadPinnedSegmentationForProject(
      store,
      projectId,
      parentRef,
    )
    const parentSeg = parentLoaded.segPayload.segments.find(
      (s) => s.segmentId === segmentId,
    )
    if (!parentSeg) break

    const parentCkptPath = parentSeg.checkpointIndex.empty
      ? null
      : resolveOptionalAssetDiskPath(store, parentSeg.checkpointAssetId)
    const anchorAssetDistinct =
      parentSeg.checkpointIndex.empty ||
      (parentSeg.checkpointAssetId !== targetCkptId &&
        parentCkptPath !== null &&
        existsSync(parentCkptPath))

    if (anchorAssetDistinct) {
      chains.push({
        anchorRevision: parentLoaded.revision.revision,
        anchorCheckpointAssetId: parentSeg.checkpointAssetId,
        anchorCheckpointIndex: parentSeg.checkpointIndex,
        anchorCheckpointPayloadPath: parentCkptPath,
        anchorSliceDigestsSha256: parentSeg.sliceDigestsSha256,
        anchorLogicalMaskSha256: parentSeg.logicalMaskSha256,
        anchorObjectDigestSha256: parentSeg.objectDigestSha256,
        patches: [...patchesReversed].reverse(),
      })
    }

    cursorRev = parentLoaded.revision
  }

  return chains
}

function collectPatchStepsBetweenRevisions(
  store: WorkspaceStore,
  anchorRef: ArtifactRef,
  targetRef: ArtifactRef,
): Map<string, WorkerHistoryPatchStepInput[]> {
  const revisions = collectDraftRevisionChain(store, anchorRef, targetRef)
  const bySegment = new Map<string, WorkerHistoryPatchStepInput[]>()

  for (const rev of revisions) {
    const revPatches = extractRevisionPatches(rev)
    for (const p of revPatches) {
      if (!p.bboxIjk || !p.patchAssetRef) continue
      const patchPath = resolveOptionalAssetDiskPath(
        store,
        p.patchAssetRef.assetId,
      )
      if (!patchPath || !existsSync(patchPath)) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `XOR patch asset "${p.patchAssetRef.assetId}" at revision ${rev.revision} is missing from immutable storage.`,
          {
            details: {
              reason: "MISSING_PATCH_ASSET",
              revision: rev.revision,
              segmentId: p.segmentId,
              assetId: p.patchAssetRef.assetId,
            },
          },
        )
      }
      const list = bySegment.get(p.segmentId) ?? []
      list.push({
        revision: rev.revision,
        segmentId: p.segmentId,
        bboxIjk: p.bboxIjk,
        beforeDigestSha256: p.beforeDigestSha256,
        afterDigestSha256: p.afterDigestSha256,
        beforeObjectDigestSha256: p.beforeObjectDigestSha256,
        afterObjectDigestSha256: p.afterObjectDigestSha256,
        encoding: p.encoding,
        patchByteLength: p.patchByteLength,
        patchSha256: p.patchAssetRef.sha256,
        patchPayloadPath: patchPath,
      })
      bySegment.set(p.segmentId, list)
    }
  }
  return bySegment
}

function computePatchStatsSinceAnchor(
  store: WorkspaceStore,
  artifactId: string,
  anchorRevision: number,
  headRevision: number,
): { patchesSinceCheckpoint: number; patchBytesSinceCheckpoint: number } {
  const revisions = collectDraftRevisionChain(
    store,
    { id: artifactId, revision: anchorRevision },
    { id: artifactId, revision: headRevision },
  )
  let patchBytes = 0
  for (const rev of revisions) {
    const patches = extractRevisionPatches(rev)
    for (const p of patches) {
      patchBytes += p.patchByteLength
    }
  }
  return {
    patchesSinceCheckpoint: revisions.length,
    patchBytesSinceCheckpoint: patchBytes,
  }
}

export class DraftCheckpointCoordinator {
  private readonly policy: ResolvedCheckpointPolicy
  private readonly historyWorkerAdapter?: HistoryWorkerAdapter
  private readonly nowFn: () => string

  constructor(options?: HistoryOperationsOptions) {
    this.policy = resolveCheckpointPolicy(options?.checkpointPolicy)
    this.historyWorkerAdapter = options?.historyWorkerAdapter
    this.nowFn = options?.now ?? (() => new Date().toISOString())
  }

  getPolicy(): ResolvedCheckpointPolicy {
    return this.policy
  }

  readOrInitStatus(
    store: WorkspaceStore,
    projectId: string,
    draft: DraftRecord,
  ): DraftCheckpointStatus {
    const raw = store.getWorkspaceMetaJson<unknown>(
      checkpointMetaKey(draft.draftId),
    )
    const parsed = DraftCheckpointStatusSchema.safeParse(raw)
    let status: DraftCheckpointStatus

    if (parsed.success) {
      status = parsed.data
    } else {
      const baseLoaded = loadPinnedSegmentationForProject(
        store,
        projectId,
        draft.base,
      )
      const baseBytes = computeTotalCheckpointBytes(
        baseLoaded.segPayload.segments,
      )
      const stats = computePatchStatsSinceAnchor(
        store,
        draft.artifactId,
        draft.base.revision,
        draft.head.revision,
      )
      status = DraftCheckpointStatusSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        draftId: draft.draftId,
        checkpointAnchorRevision: draft.base.revision,
        lastCheckpointBytes: baseBytes,
        patchesSinceCheckpoint: stats.patchesSinceCheckpoint,
        patchBytesSinceCheckpoint: stats.patchBytesSinceCheckpoint,
        patchBytesThreshold: computeCheckpointPatchBytesThreshold(
          baseBytes,
          this.policy,
        ),
        lastReplayMs: 0,
        activeCheckpointJobId: null,
        pendingTargetRevision: null,
        compactionCount: 0,
        lastCompactedAt: null,
        lastTriggerReasons: [],
        lastError: null,
      })
    }

    // Reconcile live job status against SQLite jobs table
    if (status.activeCheckpointJobId) {
      const job = store.getJob(status.activeCheckpointJobId)
      if (!job || !ACTIVE_CHECKPOINT_JOB_STATUSES.has(job.status)) {
        let lastError = status.lastError
        if (
          job &&
          (job.status === "failed" || job.status === "cancelled") &&
          !lastError
        ) {
          lastError = DraftCheckpointDiagnosticSchema.parse({
            code: job.error?.code ?? "CANCELLED",
            reason:
              typeof job.error?.details?.reason === "string"
                ? job.error.details.reason
                : job.status === "cancelled"
                  ? "CHECKPOINT_CANCELLED"
                  : "CHECKPOINT_FAILED",
            message:
              job.error?.message ??
              `Checkpoint compaction job "${job.jobId}" ended with status "${job.status}".`,
            recoveredFromOldChain: false,
            fallbackAnchorRevision: status.checkpointAnchorRevision,
            occurredAt: job.completedAt ?? this.nowFn(),
          })
        }
        status = DraftCheckpointStatusSchema.parse({
          ...status,
          patchBytesThreshold: computeCheckpointPatchBytesThreshold(
            status.lastCheckpointBytes,
            this.policy,
          ),
          activeCheckpointJobId: null,
          pendingTargetRevision: null,
          lastError,
        })
        store.setWorkspaceMetaJson(checkpointMetaKey(draft.draftId), status)
      }
    } else {
      // Ensure patchBytesThreshold reflects active policy
      const threshold = computeCheckpointPatchBytesThreshold(
        status.lastCheckpointBytes,
        this.policy,
      )
      if (threshold !== status.patchBytesThreshold) {
        status = { ...status, patchBytesThreshold: threshold }
      }
    }

    return status
  }

  saveStatus(store: WorkspaceStore, status: DraftCheckpointStatus): void {
    const validated = DraftCheckpointStatusSchema.parse(status)
    store.setWorkspaceMetaJson(checkpointMetaKey(validated.draftId), validated)
  }

  findActiveCheckpointJobIdForDraft(
    store: WorkspaceStore,
    projectId: string,
    draftId: string,
  ): string | null {
    return store.findActiveJobIdByOperationInput(
      projectId,
      "checkpoint.compact",
      "draftId",
      draftId,
    )
  }

  evaluateTriggers(status: DraftCheckpointStatus): CheckpointTriggerReason[] {
    const reasons: CheckpointTriggerReason[] = []
    if (status.patchesSinceCheckpoint >= this.policy.maxStrokes) {
      reasons.push("stroke_count")
    }
    const byteThreshold = computeCheckpointPatchBytesThreshold(
      status.lastCheckpointBytes,
      this.policy,
    )
    if (status.patchBytesSinceCheckpoint >= byteThreshold) {
      reasons.push("patch_bytes")
    }
    if (status.lastReplayMs > this.policy.maxReplayMs) {
      reasons.push("replay_latency")
    }
    return reasons
  }

  async onDraftRevisionCommitted(
    registry: OperationRegistry,
    event: DraftRevisionCommittedHookEvent,
  ): Promise<{
    readonly status: DraftCheckpointStatus
    readonly triggeredReasons: CheckpointTriggerReason[]
    readonly enqueuedJobId: string | null
  }> {
    const draft = event.store.getDraft(event.draftId)
    if (!draft) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Draft "${event.draftId}" does not exist.`,
      )
    }

    const prev = this.readOrInitStatus(event.store, event.projectId, draft)
    const exactStats = computePatchStatsSinceAnchor(
      event.store,
      draft.artifactId,
      prev.checkpointAnchorRevision,
      draft.head.revision,
    )

    const overrideReplayMs = this.policy.getObservedReplayMsOverride?.(
      event.draftId,
    )
    const effectiveReplayMs =
      overrideReplayMs ?? event.measuredReplayMs ?? prev.lastReplayMs

    const byteThreshold = computeCheckpointPatchBytesThreshold(
      prev.lastCheckpointBytes,
      this.policy,
    )

    const updated: DraftCheckpointStatus = DraftCheckpointStatusSchema.parse({
      ...prev,
      patchesSinceCheckpoint: exactStats.patchesSinceCheckpoint,
      patchBytesSinceCheckpoint: exactStats.patchBytesSinceCheckpoint,
      patchBytesThreshold: byteThreshold,
      lastReplayMs: effectiveReplayMs,
    })
    this.saveStatus(event.store, updated)

    const triggeredReasons = this.evaluateTriggers(updated)
    if (
      triggeredReasons.length === 0 ||
      !this.policy.autoTrigger ||
      !this.historyWorkerAdapter
    ) {
      return { status: updated, triggeredReasons, enqueuedJobId: null }
    }

    // Single-Queue Invariant: at most ONE pending/running checkpoint job per draftId!
    const existingActiveJobId =
      updated.activeCheckpointJobId ??
      this.findActiveCheckpointJobIdForDraft(
        event.store,
        event.projectId,
        event.draftId,
      )
    if (existingActiveJobId) {
      const synced = DraftCheckpointStatusSchema.parse({
        ...updated,
        activeCheckpointJobId: existingActiveJobId,
      })
      this.saveStatus(event.store, synced)
      return { status: synced, triggeredReasons, enqueuedJobId: null }
    }

    try {
      const execRes = await registry.execute({
        operationId: "checkpoint.compact",
        principal: event.principal,
        workspaceId: event.workspaceId,
        projectId: event.projectId,
        idempotencyKey: `auto-ckpt-${event.draftId}-r${event.resultingRevision.revision}`,
        input: {
          draftId: event.draftId,
          targetRevision: event.resultingRevision,
          triggerReasons: triggeredReasons,
        },
      })
      if (execRes.kind === "job") {
        const queuedStatus = DraftCheckpointStatusSchema.parse({
          ...updated,
          activeCheckpointJobId: execRes.job.jobId,
          pendingTargetRevision: event.resultingRevision.revision,
          lastTriggerReasons: triggeredReasons,
        })
        this.saveStatus(event.store, queuedStatus)
        return {
          status: queuedStatus,
          triggeredReasons,
          enqueuedJobId: execRes.job.jobId,
        }
      }
    } catch (err) {
      // If another concurrent compaction already queued, preserve the single-queue invariant cleanly
      if (
        err instanceof CoreStoreError &&
        err.code === "REVISION_CONFLICT" &&
        err.details?.reason === "CHECKPOINT_ALREADY_QUEUED"
      ) {
        return { status: updated, triggeredReasons, enqueuedJobId: null }
      }
      // Do not fail the already-committed stroke/undo/redo/restore if background checkpoint enqueue fails
    }

    return { status: updated, triggeredReasons, enqueuedJobId: null }
  }

  inspectHistoryStateSummary(
    store: WorkspaceStore,
    projectId: string,
    draft: DraftRecord,
  ): DraftHistoryStateSummary {
    const stack = deriveDraftHistoryStack(store, draft)
    const checkpointStatus = this.readOrInitStatus(store, projectId, draft)
    return {
      undoDepth: stack.undoStack.length,
      redoDepth: stack.redoStack.length,
      redoInvalidated: stack.redoInvalidated,
      invalidatedAtRevision: stack.invalidatedAtRevision,
      invalidatedRedoRevisions: stack.invalidatedRedoRevisions,
      checkpointStatus,
    }
  }
}

function assertDraftOwnedByProject(
  resolveStore: (workspaceId: string) => WorkspaceStore,
  workspaceId: string,
  projectId: string | undefined,
  rawDraftId: unknown,
): DraftRecord | null {
  if (projectId === undefined) return null
  const parsed = SafeIdSchema.safeParse(rawDraftId)
  if (!parsed.success) return null
  const store = resolveStore(workspaceId)
  const draft = store.getDraft(parsed.data)
  if (draft && draft.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Draft "${parsed.data}" does not belong to project "${projectId}".`,
      { details: { draftId: parsed.data, projectId } },
    )
  }
  return draft
}

function assertRevisionOwnedByProject(
  resolveStore: (workspaceId: string) => WorkspaceStore,
  workspaceId: string,
  projectId: string | undefined,
  rawRef: unknown,
  label: string,
): void {
  if (projectId === undefined) return
  const parsed = ArtifactRefSchema.safeParse(rawRef)
  if (!parsed.success) return
  const store = resolveStore(workspaceId)
  const rev = store.getRevision(parsed.data)
  if (rev && rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${label} ${parsed.data.id}@${parsed.data.revision} does not belong to project "${projectId}".`,
      {
        details: {
          projectId,
          artifactId: parsed.data.id,
          revision: parsed.data.revision,
        },
      },
    )
  }
}

function assertOpenDraftAtExpectedHead(
  store: WorkspaceStore,
  projectId: string,
  draftId: string,
  expectedHead: ArtifactRef,
): DraftRecord {
  const draft = store.getDraft(draftId)
  if (!draft) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Draft "${draftId}" does not exist.`,
      { details: { draftId } },
    )
  }
  if (draft.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Draft "${draftId}" does not belong to project "${projectId}".`,
      { details: { draftId, projectId } },
    )
  }
  if (draft.status !== "open") {
    throw new CoreStoreError(
      "REVISION_CONFLICT",
      `Draft "${draft.draftId}" has status "${draft.status}" and is no longer open for edits.`,
      {
        details: {
          reason: "DRAFT_NOT_OPEN",
          draftId: draft.draftId,
          status: draft.status,
        },
      },
    )
  }
  if (
    draft.artifactId !== expectedHead.id ||
    draft.head.revision !== expectedHead.revision
  ) {
    throw new CoreStoreError(
      "REVISION_CONFLICT",
      `Draft "${draft.draftId}" head is ${draft.head.id}@${draft.head.revision}, expected ${expectedHead.id}@${expectedHead.revision}.`,
      {
        details: {
          reason: "STALE_DRAFT_HEAD",
          draftId: draft.draftId,
          artifactId: draft.artifactId,
          expectedRevision: expectedHead.revision,
          currentHeadRevision: draft.head.revision,
        },
      },
    )
  }
  return draft
}

export function registerBuiltinHistoryOperations(
  registry: OperationRegistry,
  coordinator: DraftCheckpointCoordinator,
  options?: HistoryOperationsOptions,
): OperationRegistry {
  const nowFn = options?.now ?? (() => new Date().toISOString())

  // --- 1. draft.undo ---
  registry.register<DraftUndoInput, DraftUndoOutput>({
    id: "draft.undo",
    version: "1.0.0",
    description:
      "Auditably undoes the active top edit step in an open draft after verifying pre-value digests, applying the inverse XOR patch via Spatial Worker and committing a NEW child revision without deleting prior revisions.",
    inputSchema: DraftUndoInputSchema,
    outputSchema: DraftUndoOutputSchema,
    mode: "sync",
    effect: "draft-write",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as {
        draftId?: unknown
        expectedHead?: unknown
        commentGrantId?: unknown
      }
      assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "draft.undo",
        operationKind: "write",
        rawCommentGrantId: rawObj.commentGrantId,
        rawDraftId: rawObj.draftId,
      })
      const draft = assertDraftOwnedByProject(
        resolveStore,
        workspaceId,
        projectId,
        rawObj.draftId,
      )
      if (draft && getPrincipalAllowedSegments(principal) !== null) {
        const store = resolveStore(workspaceId)
        let effectiveHead = draft.head
        const parsedHead = ArtifactRefSchema.safeParse(rawObj.expectedHead)
        if (
          parsedHead.success &&
          parsedHead.data.id === draft.artifactId &&
          projectId !== undefined
        ) {
          const headRev = store.getRevision(parsedHead.data)
          if (headRev && headRev.projectId === projectId) {
            effectiveHead = parsedHead.data
          }
        }
        const stack = deriveDraftHistoryStack(store, {
          ...draft,
          head: effectiveHead,
        })
        const top = stack.undoStack[stack.undoStack.length - 1]
        if (top) {
          const segIds = extractRevisionPatches(top).map((p) => p.segmentId)
          assertPrincipalSegmentsAuthorized(principal, segIds)
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "draft.undo" requires projectId and idempotencyKey.',
        )
      }
      if (!options?.historyWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker history adapter is not configured for draft.undo.",
          { retryable: true },
        )
      }

      const projectId = ctx.projectId
      const actorId = ctx.principal.actorId
      const idempotencyKey = ctx.idempotencyKey
      const draft = assertOpenDraftAtExpectedHead(
        ctx.store,
        projectId,
        input.draftId,
        input.expectedHead,
      )
      resolveAndEnforceEditGrantScope({
        store: ctx.store,
        principal: ctx.principal,
        projectId,
        operationId: "draft.undo",
        inputCommentGrantId: input.commentGrantId,
        draftCommentGrantId: draft.commentGrantId ?? undefined,
        targetArtifactId: draft.artifactId,
      })

      const { revision: headRev, segPayload } =
        loadPinnedSegmentationForProject(ctx.store, projectId, input.expectedHead)
      const approvedHead = ctx.store.getApprovedHead(draft.artifactId)
      const stack = deriveDraftHistoryStack(ctx.store, draft)
      const commandId =
        input.commandId ?? `undo-${randomUUID().replaceAll("-", "").slice(0, 14)}`

      // Nothing to undo -> clean structured no-op receipt without advancing head
      if (stack.undoStack.length === 0) {
        const recorded = ctx.store.recordDraftNoOpReceipt({
          projectId,
          draftId: draft.draftId,
          expectedHead: input.expectedHead,
          actorId,
          operationName: "draft.undo",
          operationVersion: "1.0.0",
          idempotencyKey,
          inputHash: ctx.inputHash,
          eventType: "draft.undo.noop",
          buildOutput: () => {
            const output = DraftUndoOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              draftId: draft.draftId,
              commandId,
              authorId: actorId,
              historyAction: "undo",
              changed: false,
              noChange: true,
              reason: "NOTHING_TO_UNDO",
              previousHead: input.expectedHead,
              head: input.expectedHead,
              approvedHead,
              revertedRevision: null,
              revertedAction: null,
              preValueVerified: true,
              affectedSegmentIds: [],
              patches: [],
              addedVoxels: 0,
              removedVoxels: 0,
              netDeltaVoxels: 0,
              undoDepthRemaining: 0,
              redoDepthAvailable: stack.redoStack.length,
              contentDigestSha256: segPayload.contentDigestSha256,
              segmentationLogicalDigestSha256:
                segPayload.segmentationLogicalDigestSha256,
              replayDurationMs: 0,
              recoveryDiagnostics: [],
            })
            return {
              output: output as Record<string, unknown>,
              eventPayload: {
                draftId: draft.draftId,
                commandId,
                reason: "NOTHING_TO_UNDO",
                head: input.expectedHead,
              },
            }
          },
        })
        return {
          kind: "sync-with-receipt",
          output: DraftUndoOutputSchema.parse(recorded.output),
          receipt: recorded.receipt,
          replayed: recorded.replayed,
        }
      }

      const targetStepRev = stack.undoStack[stack.undoStack.length - 1]
      const targetStepAction = parseHistoryAction(targetStepRev)
      const stepPatches = extractRevisionPatches(targetStepRev)
      if (stepPatches.length === 0) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Undo target revision ${targetStepRev.id}@${targetStepRev.revision} contains no reversible XOR patch records.`,
          { details: { targetRevision: targetStepRev.revision } },
        )
      }

      assertPrincipalSegmentsAuthorized(
        ctx.principal,
        stepPatches.map((p) => p.segmentId),
      )

      // Pre-check metadata digests before invoking Worker (Worker also verifies decoded mask bytes!)
      const workerPatches: WorkerHistoryApplyPatchItem[] = []
      const patchRecordBySegId = new Map<string, SegmentationPatchRecord>()
      for (const p of stepPatches) {
        const seg = segPayload.segments.find((s) => s.segmentId === p.segmentId)
        if (!seg) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Segment "${p.segmentId}" referenced by undo step ${targetStepRev.revision} is missing from head.`,
          )
        }
        if (seg.logicalMaskSha256 !== p.afterDigestSha256) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Pre-value verification failed for draft.undo on segment "${p.segmentId}": head logical digest does not match expected post-edit digest.`,
            {
              details: {
                reason: "PRE_VALUE_DIGEST_MISMATCH",
                segmentId: p.segmentId,
                expectedDigestSha256: p.afterDigestSha256,
                actualDigestSha256: seg.logicalMaskSha256,
              },
            },
          )
        }
        if (!p.bboxIjk || !p.patchAssetRef) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Patch record at revision ${targetStepRev.revision} for segment "${p.segmentId}" is missing bbox or patch asset.`,
          )
        }
        const patchPath = resolveOptionalAssetDiskPath(
          ctx.store,
          p.patchAssetRef.assetId,
        )
        if (!patchPath || !existsSync(patchPath)) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `XOR patch asset "${p.patchAssetRef.assetId}" is missing from immutable storage.`,
          )
        }
        patchRecordBySegId.set(p.segmentId, p)
        workerPatches.push({
          segmentId: p.segmentId,
          bboxIjk: p.bboxIjk,
          // Inverse XOR: current pre-value is step's AFTER, expected post-value is step's BEFORE!
          expectedBeforeDigestSha256: p.afterDigestSha256,
          expectedAfterDigestSha256: p.beforeDigestSha256,
          expectedBeforeObjectDigestSha256: p.afterObjectDigestSha256,
          expectedAfterObjectDigestSha256: p.beforeObjectDigestSha256,
          encoding: p.encoding,
          patchByteLength: p.patchByteLength,
          rleXorByteLength: p.rleXorByteLength,
          bitmapXorByteLength: p.bitmapXorByteLength,
          patchSha256: p.patchAssetRef.sha256,
          patchPayloadPath: patchPath,
        })
      }

      const stagingOpId = `undo-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const stagingDir = stagingDirPath(ctx.store.paths.rootDir, stagingOpId)
      mkdirSync(stagingDir, { recursive: true })

      const workerSegments = segPayload.segments.map((seg) =>
        buildWorkerSegmentInput(
          ctx.store,
          projectId,
          input.expectedHead,
          seg,
          true,
        ),
      )

      let workerRes: HistoryApplyPatchWorkerResult
      try {
        workerRes = await options.historyWorkerAdapter.executeHistoryApplyPatch(
          {
            action: "undo",
            regularGrid: segPayload.regularGrid,
            segments: workerSegments,
            existingOverlapSummary: segPayload.overlapSummary,
            patches: workerPatches,
            outputDir: stagingDir,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            allowedOutputRoot: stagingDir,
          },
          { signal: ctx.signal },
        )
      } catch (err) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }
        throw err
      }

      if (!workerRes.ok) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }
        throw new CoreStoreError(
          workerRes.error.code,
          workerRes.error.message,
          {
            retryable: workerRes.error.retryable,
            details: workerRes.error.details,
            suggestions: workerRes.error.suggestions,
          },
        )
      }

      const wr = workerRes.result
      const stagedFiles: StagedCasFileInput[] = []
      const replacedRoles = new Set<string>()
      const updatedBySegId = new Map(
        wr.updatedSegments.map((u) => [u.segmentId, u]),
      )

      for (const u of wr.updatedSegments) {
        replacedRoles.add(`mask-checkpoint.${u.segmentId}`)
        replacedRoles.add(`mask-patch.${u.segmentId}`)
        if (
          u.stagedCheckpointFileName !== null &&
          u.checkpointFileSha256 !== null &&
          u.checkpointFileByteLength > 0
        ) {
          stagedFiles.push({
            key: `ckpt-${u.segmentId}`,
            sourcePath: resolve(stagingDir, u.stagedCheckpointFileName),
            expectedSha256: u.checkpointFileSha256,
            expectedByteLength: u.checkpointFileByteLength,
            mediaType: "application/octet-stream",
            role: `mask-checkpoint.${u.segmentId}`,
            moveSource: true,
          })
        }
      }

      // Inherit untouched assets + reuse the exact self-inverse XOR patch asset bindings!
      const inheritedAssetBindings = [
        ...headRev.assetBindings
          .filter((b) => !replacedRoles.has(b.role))
          .map((b) => ({
            role: b.role,
            assetId: b.asset.assetId,
            mediaType: b.asset.mediaType,
          })),
        ...stepPatches
          .filter((p) => p.patchAssetRef !== null)
          .map((p) => ({
            role: `mask-patch.${p.segmentId}`,
            assetId: p.patchAssetRef!.assetId,
            mediaType: p.patchAssetRef!.mediaType,
          })),
      ]

      const revertedRef: ArtifactRef = {
        id: targetStepRev.id,
        revision: targetStepRev.revision,
      }
      const sourceEdges: Array<{ ref: ArtifactRef; relation: string }> = [
        { ref: segPayload.targetVolume, relation: "derived-from" },
        { ref: input.expectedHead, relation: "edited-from" },
        { ref: revertedRef, relation: "reverted-revision" },
      ]

      let committedPatches: SegmentationPatchRecord[] = []
      const committed = ctx.store.commitDraftRevision({
        projectId,
        draftId: draft.draftId,
        expectedHead: input.expectedHead,
        actorId,
        operationName: "draft.undo",
        operationVersion: "1.0.0",
        idempotencyKey,
        inputHash: ctx.inputHash,
        stagingOpId,
        stagedFiles,
        inheritedAssetBindings,
        sources: sourceEdges,
        spatial: headRev.spatial ?? segPayload.regularGrid.spatial,
        artifactName: headRev.name,
        eventType: "draft.undo.applied",
        buildRevisionPayloadAndOutput: ({
          resultingRevision,
          assetsByKey,
          committedAt,
        }) => {
          const inversePatches: SegmentationPatchRecord[] =
            wr.updatedSegments.map((u) => {
              const orig = patchRecordBySegId.get(u.segmentId)!
              return SegmentationPatchRecordSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                commandId,
                draftId: draft.draftId,
                segmentId: u.segmentId,
                operation: orig.operation === "paint" ? "erase" : "paint",
                plane: orig.plane,
                sliceIndex: orig.sliceIndex,
                radiusMm: orig.radiusMm,
                unit: "mm",
                sourceRevision: input.expectedHead,
                resultingRevision,
                bboxIjk: u.patchBboxIjk,
                beforeDigestSha256: u.beforeDigestSha256,
                afterDigestSha256: u.afterDigestSha256,
                beforeObjectDigestSha256: u.beforeObjectDigestSha256,
                afterObjectDigestSha256: u.afterObjectDigestSha256,
                changedSlices: u.changedSlices,
                recomputedSlices: u.recomputedSlices,
                encoding: orig.encoding,
                patchByteLength: orig.patchByteLength,
                rleXorByteLength: orig.rleXorByteLength,
                bitmapXorByteLength: orig.bitmapXorByteLength,
                patchAssetRef: orig.patchAssetRef,
                addedVoxels: u.addedVoxels,
                removedVoxels: u.removedVoxels,
                netDeltaVoxels: u.netDeltaVoxels,
                voxelCountBefore: u.voxelCountBefore,
                voxelCountAfter: u.voxelCountAfter,
                noChange: false,
                authoritativeAppliedOnce: true,
                clientPatchSuperseded: false,
                inputDigestSha256: ctx.inputHash,
                roiIjk: orig.roiIjk,
                actorId,
                createdAt: committedAt,
              })
            })
          committedPatches = inversePatches

          const updatedSegments: SegmentationSegmentRecord[] =
            segPayload.segments.map((seg) => {
              const u = updatedBySegId.get(seg.segmentId)
              if (!u) return seg
              const newCkpt: AssetRef | null =
                u.stagedCheckpointFileName !== null
                  ? (assetsByKey[`ckpt-${u.segmentId}`] ?? null)
                  : null
              return SegmentationSegmentRecordSchema.parse({
                ...seg,
                voxelCount: u.voxelCountAfter,
                volumeMm3: u.volumeMm3After,
                volumeMl: u.volumeMlAfter,
                bboxIjk: u.bboxIjk,
                nonEmptySlices: u.nonEmptySlices,
                nonEmptySliceCount: u.nonEmptySliceCount,
                sliceDigestsSha256: u.sliceDigestsSha256,
                logicalMaskSha256: u.logicalMaskSha256,
                objectDigestSha256: u.objectDigestSha256,
                checkpointAssetId: newCkpt?.assetId ?? null,
                checkpointAsset: newCkpt,
                checkpointIndex: u.checkpointIndex,
              })
            })

          const newPayload = SegmentationPayloadSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            kind: "segmentation",
            sourceFormat: segPayload.sourceFormat,
            targetVolume: segPayload.targetVolume,
            grid: segPayload.regularGrid,
            regularGrid: segPayload.regularGrid,
            overlapPolicy: "allow-overlap",
            approvedHead,
            referenceStatus:
              approvedHead !== null ? "approved" : "unapproved-reference",
            sourceSeg: segPayload.sourceSeg,
            ...(segPayload.sourceNifti
              ? { sourceNifti: segPayload.sourceNifti }
              : {}),
            segmentCount: updatedSegments.length,
            segments: updatedSegments,
            overlapSummary: wr.overlapSummary,
            contentDigestSha256: wr.contentDigestSha256,
            segmentationLogicalDigestSha256: wr.segmentationLogicalDigestSha256,
            draftId: draft.draftId,
            historyAction: "undo",
            revertedRevision: revertedRef,
            revertedAction: targetStepAction,
            lastPatch: inversePatches[0],
            historyPatches: inversePatches,
          })

          let totalAdded = 0
          let totalRemoved = 0
          for (const p of inversePatches) {
            totalAdded += p.addedVoxels
            totalRemoved += p.removedVoxels
          }

          const output = DraftUndoOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            draftId: draft.draftId,
            commandId,
            authorId: actorId,
            historyAction: "undo",
            changed: true,
            noChange: false,
            reason: "APPLIED",
            previousHead: input.expectedHead,
            head: resultingRevision,
            approvedHead,
            revertedRevision: revertedRef,
            revertedAction: targetStepAction,
            preValueVerified: wr.preValueVerified,
            affectedSegmentIds: inversePatches.map((p) => p.segmentId),
            patches: inversePatches,
            addedVoxels: totalAdded,
            removedVoxels: totalRemoved,
            netDeltaVoxels: totalAdded - totalRemoved,
            undoDepthRemaining: stack.undoStack.length - 1,
            redoDepthAvailable: stack.redoStack.length + 1,
            contentDigestSha256: wr.contentDigestSha256,
            segmentationLogicalDigestSha256: wr.segmentationLogicalDigestSha256,
            replayDurationMs: wr.replayDurationMs,
            recoveryDiagnostics: wr.recoveryDiagnostics,
          })

          return {
            payload: newPayload as Record<string, unknown>,
            output: output as Record<string, unknown>,
            eventPayload: {
              draftId: draft.draftId,
              commandId,
              historyAction: "undo",
              revertedRevision: revertedRef,
              previousHead: input.expectedHead,
              head: resultingRevision,
              addedVoxels: totalAdded,
              removedVoxels: totalRemoved,
            },
          }
        },
      })

      if (!committed.replayed) {
        await coordinator.onDraftRevisionCommitted(registry, {
          store: ctx.store,
          principal: ctx.principal,
          workspaceId: ctx.workspaceId,
          projectId,
          draftId: draft.draftId,
          resultingRevision: committed.draft.head,
          patches: committedPatches,
          measuredReplayMs: wr.replayDurationMs,
        })
      }

      return {
        kind: "sync-with-receipt",
        output: DraftUndoOutputSchema.parse(committed.output),
        receipt: committed.receipt,
        replayed: committed.replayed,
      }
    },
  })

  // --- 2. draft.redo ---
  registry.register<DraftRedoInput, DraftRedoOutput>({
    id: "draft.redo",
    version: "1.0.0",
    description:
      "Branch-safe redo that reapplies the most recently undone revision ONLY when no new edit has branched since the undo, verifying pre-value digests and committing a NEW auditable child revision.",
    inputSchema: DraftRedoInputSchema,
    outputSchema: DraftRedoOutputSchema,
    mode: "sync",
    effect: "draft-write",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as {
        draftId?: unknown
        expectedHead?: unknown
        commentGrantId?: unknown
      }
      assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "draft.redo",
        operationKind: "write",
        rawCommentGrantId: rawObj.commentGrantId,
        rawDraftId: rawObj.draftId,
      })
      const draft = assertDraftOwnedByProject(
        resolveStore,
        workspaceId,
        projectId,
        rawObj.draftId,
      )
      if (draft && getPrincipalAllowedSegments(principal) !== null) {
        const store = resolveStore(workspaceId)
        let effectiveHead = draft.head
        const parsedHead = ArtifactRefSchema.safeParse(rawObj.expectedHead)
        if (
          parsedHead.success &&
          parsedHead.data.id === draft.artifactId &&
          projectId !== undefined
        ) {
          const headRev = store.getRevision(parsedHead.data)
          if (headRev && headRev.projectId === projectId) {
            effectiveHead = parsedHead.data
          }
        }
        const stack = deriveDraftHistoryStack(store, {
          ...draft,
          head: effectiveHead,
        })
        const top = stack.redoStack[stack.redoStack.length - 1]
        if (top) {
          const segIds = extractRevisionPatches(top).map((p) => p.segmentId)
          assertPrincipalSegmentsAuthorized(principal, segIds)
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "draft.redo" requires projectId and idempotencyKey.',
        )
      }
      if (!options?.historyWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker history adapter is not configured for draft.redo.",
          { retryable: true },
        )
      }

      const projectId = ctx.projectId
      const actorId = ctx.principal.actorId
      const idempotencyKey = ctx.idempotencyKey
      const draft = assertOpenDraftAtExpectedHead(
        ctx.store,
        projectId,
        input.draftId,
        input.expectedHead,
      )
      resolveAndEnforceEditGrantScope({
        store: ctx.store,
        principal: ctx.principal,
        projectId,
        operationId: "draft.redo",
        inputCommentGrantId: input.commentGrantId,
        draftCommentGrantId: draft.commentGrantId ?? undefined,
        targetArtifactId: draft.artifactId,
      })

      const stack = deriveDraftHistoryStack(ctx.store, draft)
      if (stack.redoStack.length === 0) {
        if (stack.redoInvalidated) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            `Redo branch was invalidated by a newer edit at revision ${stack.invalidatedAtRevision}; cannot overwrite the new branch.`,
            {
              details: {
                reason: "REDO_BRANCH_INVALIDATED",
                draftId: draft.draftId,
                head: draft.head,
                invalidatedAtRevision: stack.invalidatedAtRevision,
                invalidatedRedoRevisions: stack.invalidatedRedoRevisions,
              },
              suggestions: [
                "Use history.restore to explicitly restore an earlier revision into a new child revision if desired.",
              ],
            },
          )
        }
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Draft "${draft.draftId}" has no undone revision available to redo.`,
          {
            details: {
              reason: "NOTHING_TO_REDO",
              draftId: draft.draftId,
              head: draft.head,
            },
          },
        )
      }

      const { revision: headRev, segPayload } =
        loadPinnedSegmentationForProject(ctx.store, projectId, input.expectedHead)
      const approvedHead = ctx.store.getApprovedHead(draft.artifactId)
      const commandId =
        input.commandId ?? `redo-${randomUUID().replaceAll("-", "").slice(0, 14)}`

      const targetStepRev = stack.redoStack[stack.redoStack.length - 1]
      const targetStepAction = parseHistoryAction(targetStepRev)
      const stepPatches = extractRevisionPatches(targetStepRev)
      if (stepPatches.length === 0) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Redo target revision ${targetStepRev.id}@${targetStepRev.revision} contains no replayable XOR patch records.`,
          { details: { targetRevision: targetStepRev.revision } },
        )
      }

      assertPrincipalSegmentsAuthorized(
        ctx.principal,
        stepPatches.map((p) => p.segmentId),
      )

      const workerPatches: WorkerHistoryApplyPatchItem[] = []
      const patchRecordBySegId = new Map<string, SegmentationPatchRecord>()
      for (const p of stepPatches) {
        const seg = segPayload.segments.find((s) => s.segmentId === p.segmentId)
        if (!seg) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Segment "${p.segmentId}" referenced by redo step ${targetStepRev.revision} is missing from head.`,
          )
        }
        if (seg.logicalMaskSha256 !== p.beforeDigestSha256) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Pre-value verification failed for draft.redo on segment "${p.segmentId}": head logical digest does not match expected pre-edit digest.`,
            {
              details: {
                reason: "PRE_VALUE_DIGEST_MISMATCH",
                segmentId: p.segmentId,
                expectedDigestSha256: p.beforeDigestSha256,
                actualDigestSha256: seg.logicalMaskSha256,
              },
            },
          )
        }
        if (!p.bboxIjk || !p.patchAssetRef) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Patch record at revision ${targetStepRev.revision} for segment "${p.segmentId}" is missing bbox or patch asset.`,
          )
        }
        const patchPath = resolveOptionalAssetDiskPath(
          ctx.store,
          p.patchAssetRef.assetId,
        )
        if (!patchPath || !existsSync(patchPath)) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `XOR patch asset "${p.patchAssetRef.assetId}" is missing from immutable storage.`,
          )
        }
        patchRecordBySegId.set(p.segmentId, p)
        workerPatches.push({
          segmentId: p.segmentId,
          bboxIjk: p.bboxIjk,
          // Forward XOR: current pre-value is step's BEFORE, expected post-value is step's AFTER!
          expectedBeforeDigestSha256: p.beforeDigestSha256,
          expectedAfterDigestSha256: p.afterDigestSha256,
          expectedBeforeObjectDigestSha256: p.beforeObjectDigestSha256,
          expectedAfterObjectDigestSha256: p.afterObjectDigestSha256,
          encoding: p.encoding,
          patchByteLength: p.patchByteLength,
          rleXorByteLength: p.rleXorByteLength,
          bitmapXorByteLength: p.bitmapXorByteLength,
          patchSha256: p.patchAssetRef.sha256,
          patchPayloadPath: patchPath,
        })
      }

      const stagingOpId = `redo-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const stagingDir = stagingDirPath(ctx.store.paths.rootDir, stagingOpId)
      mkdirSync(stagingDir, { recursive: true })

      const workerSegments = segPayload.segments.map((seg) =>
        buildWorkerSegmentInput(
          ctx.store,
          projectId,
          input.expectedHead,
          seg,
          true,
        ),
      )

      let workerRes: HistoryApplyPatchWorkerResult
      try {
        workerRes = await options.historyWorkerAdapter.executeHistoryApplyPatch(
          {
            action: "redo",
            regularGrid: segPayload.regularGrid,
            segments: workerSegments,
            existingOverlapSummary: segPayload.overlapSummary,
            patches: workerPatches,
            outputDir: stagingDir,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            allowedOutputRoot: stagingDir,
          },
          { signal: ctx.signal },
        )
      } catch (err) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }
        throw err
      }

      if (!workerRes.ok) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }
        throw new CoreStoreError(
          workerRes.error.code,
          workerRes.error.message,
          {
            retryable: workerRes.error.retryable,
            details: workerRes.error.details,
            suggestions: workerRes.error.suggestions,
          },
        )
      }

      const wr = workerRes.result
      const stagedFiles: StagedCasFileInput[] = []
      const replacedRoles = new Set<string>()
      const updatedBySegId = new Map(
        wr.updatedSegments.map((u) => [u.segmentId, u]),
      )

      for (const u of wr.updatedSegments) {
        replacedRoles.add(`mask-checkpoint.${u.segmentId}`)
        replacedRoles.add(`mask-patch.${u.segmentId}`)
        if (
          u.stagedCheckpointFileName !== null &&
          u.checkpointFileSha256 !== null &&
          u.checkpointFileByteLength > 0
        ) {
          stagedFiles.push({
            key: `ckpt-${u.segmentId}`,
            sourcePath: resolve(stagingDir, u.stagedCheckpointFileName),
            expectedSha256: u.checkpointFileSha256,
            expectedByteLength: u.checkpointFileByteLength,
            mediaType: "application/octet-stream",
            role: `mask-checkpoint.${u.segmentId}`,
            moveSource: true,
          })
        }
      }

      const inheritedAssetBindings = [
        ...headRev.assetBindings
          .filter((b) => !replacedRoles.has(b.role))
          .map((b) => ({
            role: b.role,
            assetId: b.asset.assetId,
            mediaType: b.asset.mediaType,
          })),
        ...stepPatches
          .filter((p) => p.patchAssetRef !== null)
          .map((p) => ({
            role: `mask-patch.${p.segmentId}`,
            assetId: p.patchAssetRef!.assetId,
            mediaType: p.patchAssetRef!.mediaType,
          })),
      ]

      const reappliedRef: ArtifactRef = {
        id: targetStepRev.id,
        revision: targetStepRev.revision,
      }
      const sourceEdges: Array<{ ref: ArtifactRef; relation: string }> = [
        { ref: segPayload.targetVolume, relation: "derived-from" },
        { ref: input.expectedHead, relation: "edited-from" },
        { ref: reappliedRef, relation: "reapplied-revision" },
      ]

      let committedPatches: SegmentationPatchRecord[] = []
      const committed = ctx.store.commitDraftRevision({
        projectId,
        draftId: draft.draftId,
        expectedHead: input.expectedHead,
        actorId,
        operationName: "draft.redo",
        operationVersion: "1.0.0",
        idempotencyKey,
        inputHash: ctx.inputHash,
        stagingOpId,
        stagedFiles,
        inheritedAssetBindings,
        sources: sourceEdges,
        spatial: headRev.spatial ?? segPayload.regularGrid.spatial,
        artifactName: headRev.name,
        eventType: "draft.redo.applied",
        buildRevisionPayloadAndOutput: ({
          resultingRevision,
          assetsByKey,
          committedAt,
        }) => {
          const forwardPatches: SegmentationPatchRecord[] =
            wr.updatedSegments.map((u) => {
              const orig = patchRecordBySegId.get(u.segmentId)!
              return SegmentationPatchRecordSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                commandId,
                draftId: draft.draftId,
                segmentId: u.segmentId,
                operation: orig.operation,
                plane: orig.plane,
                sliceIndex: orig.sliceIndex,
                radiusMm: orig.radiusMm,
                unit: "mm",
                sourceRevision: input.expectedHead,
                resultingRevision,
                bboxIjk: u.patchBboxIjk,
                beforeDigestSha256: u.beforeDigestSha256,
                afterDigestSha256: u.afterDigestSha256,
                beforeObjectDigestSha256: u.beforeObjectDigestSha256,
                afterObjectDigestSha256: u.afterObjectDigestSha256,
                changedSlices: u.changedSlices,
                recomputedSlices: u.recomputedSlices,
                encoding: orig.encoding,
                patchByteLength: orig.patchByteLength,
                rleXorByteLength: orig.rleXorByteLength,
                bitmapXorByteLength: orig.bitmapXorByteLength,
                patchAssetRef: orig.patchAssetRef,
                addedVoxels: u.addedVoxels,
                removedVoxels: u.removedVoxels,
                netDeltaVoxels: u.netDeltaVoxels,
                voxelCountBefore: u.voxelCountBefore,
                voxelCountAfter: u.voxelCountAfter,
                noChange: false,
                authoritativeAppliedOnce: true,
                clientPatchSuperseded: false,
                inputDigestSha256: ctx.inputHash,
                roiIjk: orig.roiIjk,
                actorId,
                createdAt: committedAt,
              })
            })
          committedPatches = forwardPatches

          const updatedSegments: SegmentationSegmentRecord[] =
            segPayload.segments.map((seg) => {
              const u = updatedBySegId.get(seg.segmentId)
              if (!u) return seg
              const newCkpt: AssetRef | null =
                u.stagedCheckpointFileName !== null
                  ? (assetsByKey[`ckpt-${u.segmentId}`] ?? null)
                  : null
              return SegmentationSegmentRecordSchema.parse({
                ...seg,
                voxelCount: u.voxelCountAfter,
                volumeMm3: u.volumeMm3After,
                volumeMl: u.volumeMlAfter,
                bboxIjk: u.bboxIjk,
                nonEmptySlices: u.nonEmptySlices,
                nonEmptySliceCount: u.nonEmptySliceCount,
                sliceDigestsSha256: u.sliceDigestsSha256,
                logicalMaskSha256: u.logicalMaskSha256,
                objectDigestSha256: u.objectDigestSha256,
                checkpointAssetId: newCkpt?.assetId ?? null,
                checkpointAsset: newCkpt,
                checkpointIndex: u.checkpointIndex,
              })
            })

          const newPayload = SegmentationPayloadSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            kind: "segmentation",
            sourceFormat: segPayload.sourceFormat,
            targetVolume: segPayload.targetVolume,
            grid: segPayload.regularGrid,
            regularGrid: segPayload.regularGrid,
            overlapPolicy: "allow-overlap",
            approvedHead,
            referenceStatus:
              approvedHead !== null ? "approved" : "unapproved-reference",
            sourceSeg: segPayload.sourceSeg,
            ...(segPayload.sourceNifti
              ? { sourceNifti: segPayload.sourceNifti }
              : {}),
            segmentCount: updatedSegments.length,
            segments: updatedSegments,
            overlapSummary: wr.overlapSummary,
            contentDigestSha256: wr.contentDigestSha256,
            segmentationLogicalDigestSha256: wr.segmentationLogicalDigestSha256,
            draftId: draft.draftId,
            historyAction: "redo",
            reappliedRevision: reappliedRef,
            reappliedAction: targetStepAction,
            lastPatch: forwardPatches[0],
            historyPatches: forwardPatches,
          })

          let totalAdded = 0
          let totalRemoved = 0
          for (const p of forwardPatches) {
            totalAdded += p.addedVoxels
            totalRemoved += p.removedVoxels
          }

          const output = DraftRedoOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            draftId: draft.draftId,
            commandId,
            authorId: actorId,
            historyAction: "redo",
            changed: true,
            noChange: false,
            previousHead: input.expectedHead,
            head: resultingRevision,
            approvedHead,
            reappliedRevision: reappliedRef,
            reappliedAction: targetStepAction,
            preValueVerified: wr.preValueVerified,
            affectedSegmentIds: forwardPatches.map((p) => p.segmentId),
            patches: forwardPatches,
            addedVoxels: totalAdded,
            removedVoxels: totalRemoved,
            netDeltaVoxels: totalAdded - totalRemoved,
            undoDepthRemaining: stack.undoStack.length + 1,
            redoDepthAvailable: stack.redoStack.length - 1,
            contentDigestSha256: wr.contentDigestSha256,
            segmentationLogicalDigestSha256: wr.segmentationLogicalDigestSha256,
            replayDurationMs: wr.replayDurationMs,
            recoveryDiagnostics: wr.recoveryDiagnostics,
          })

          return {
            payload: newPayload as Record<string, unknown>,
            output: output as Record<string, unknown>,
            eventPayload: {
              draftId: draft.draftId,
              commandId,
              historyAction: "redo",
              reappliedRevision: reappliedRef,
              previousHead: input.expectedHead,
              head: resultingRevision,
              addedVoxels: totalAdded,
              removedVoxels: totalRemoved,
            },
          }
        },
      })

      if (!committed.replayed) {
        await coordinator.onDraftRevisionCommitted(registry, {
          store: ctx.store,
          principal: ctx.principal,
          workspaceId: ctx.workspaceId,
          projectId,
          draftId: draft.draftId,
          resultingRevision: committed.draft.head,
          patches: committedPatches,
          measuredReplayMs: wr.replayDurationMs,
        })
      }

      return {
        kind: "sync-with-receipt",
        output: DraftRedoOutputSchema.parse(committed.output),
        receipt: committed.receipt,
        replayed: committed.replayed,
      }
    },
  })

  // --- 3. history.diff ---
  registry.register<HistoryDiffInput, HistoryDiffOutput>({
    id: "history.diff",
    version: "1.0.0",
    description:
      "Computes exact per-segment voxel and physical volume diffs (added/removed voxels, volume delta in mm3/mL, changed slices, changed half-open bbox, and before/after digests) between two pinned revisions of the same segmentation.",
    inputSchema: HistoryDiffInputSchema,
    outputSchema: HistoryDiffOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as {
        from?: unknown
        to?: unknown
        segmentIds?: unknown
      }
      assertRevisionOwnedByProject(
        resolveStore,
        workspaceId,
        projectId,
        rawObj.from,
        "Source segmentation",
      )
      assertRevisionOwnedByProject(
        resolveStore,
        workspaceId,
        projectId,
        rawObj.to,
        "Target segmentation",
      )
      const explicitSegIds = Array.isArray(rawObj.segmentIds)
        ? rawObj.segmentIds.filter((v): v is string => typeof v === "string")
        : []
      if (explicitSegIds.length > 0) {
        assertPrincipalSegmentsAuthorized(principal, explicitSegIds)
      } else if (
        projectId !== undefined &&
        getPrincipalAllowedSegments(principal) !== null
      ) {
        const store = resolveStore(workspaceId)
        const allSegIds = new Set<string>()
        for (const rawRef of [rawObj.from, rawObj.to]) {
          const parsedRef = ArtifactRefSchema.safeParse(rawRef)
          if (!parsedRef.success) continue
          const rev = store.getRevision(parsedRef.data)
          if (
            rev &&
            rev.kind === "segmentation" &&
            rev.projectId === projectId
          ) {
            const loaded = loadPinnedSegmentationForProject(
              store,
              projectId,
              parsedRef.data,
            )
            for (const seg of loaded.segPayload.segments) {
              allSegIds.add(seg.segmentId)
            }
          }
        }
        if (allSegIds.size > 0) {
          assertPrincipalSegmentsAuthorized(principal, [...allSegIds])
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "history.diff" requires a projectId.',
        )
      }
      if (!options?.historyWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker history adapter is not configured for history.diff.",
          { retryable: true },
        )
      }
      if (input.from.id !== input.to.id) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `history.diff requires "from" and "to" to reference the same segmentation artifact (got "${input.from.id}" vs "${input.to.id}").`,
          {
            details: {
              reason: "ARTIFACT_ID_MISMATCH",
              fromArtifactId: input.from.id,
              toArtifactId: input.to.id,
            },
          },
        )
      }

      const projectId = ctx.projectId
      const fromLoaded = loadPinnedSegmentationForProject(
        ctx.store,
        projectId,
        input.from,
      )
      const toLoaded = loadPinnedSegmentationForProject(
        ctx.store,
        projectId,
        input.to,
      )

      const fromWorkerSegs = fromLoaded.segPayload.segments.map((seg) =>
        buildWorkerSegmentInput(ctx.store, projectId, input.from, seg, true),
      )
      const toWorkerSegs = toLoaded.segPayload.segments.map((seg) =>
        buildWorkerSegmentInput(ctx.store, projectId, input.to, seg, true),
      )

      const workerRes = await options.historyWorkerAdapter.executeHistoryDiff(
        {
          regularGrid: toLoaded.segPayload.regularGrid,
          fromSegments: fromWorkerSegs,
          toSegments: toWorkerSegs,
          ...(input.segmentIds ? { segmentIds: input.segmentIds } : {}),
          emitPatches: false,
          allowedInputRoot: ctx.store.paths.assetsRootDir,
        },
        { signal: ctx.signal },
      )

      if (!workerRes.ok) {
        throw new CoreStoreError(
          workerRes.error.code,
          workerRes.error.message,
          {
            retryable: workerRes.error.retryable,
            details: workerRes.error.details,
            suggestions: workerRes.error.suggestions,
          },
        )
      }

      const wr = workerRes.result
      return HistoryDiffOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId,
        from: input.from,
        to: input.to,
        unchanged: wr.unchanged,
        fromContentDigestSha256: fromLoaded.segPayload.contentDigestSha256,
        toContentDigestSha256: toLoaded.segPayload.contentDigestSha256,
        totals: wr.totals,
        segments: wr.segments,
        recoveryDiagnostics: wr.recoveryDiagnostics,
      })
    },
  })

  // --- 4. history.restore ---
  registry.register<HistoryRestoreInput, HistoryRestoreOutput>({
    id: "history.restore",
    version: "1.0.0",
    description:
      "Restores an earlier pinned revision's mask content into an open draft as a NEW child revision recording restoredFrom provenance, preserving all historical revisions, or returns clean no-change when logical content is identical.",
    inputSchema: HistoryRestoreInputSchema,
    outputSchema: HistoryRestoreOutputSchema,
    mode: "sync",
    effect: "draft-write",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as {
        draftId?: unknown
        expectedHead?: unknown
        restoreFrom?: unknown
        commentGrantId?: unknown
      }
      assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "history.restore",
        operationKind: "write",
        rawCommentGrantId: rawObj.commentGrantId,
        rawDraftId: rawObj.draftId,
      })
      const draft = assertDraftOwnedByProject(
        resolveStore,
        workspaceId,
        projectId,
        rawObj.draftId,
      )
      assertRevisionOwnedByProject(
        resolveStore,
        workspaceId,
        projectId,
        rawObj.restoreFrom,
        "Restore source segmentation",
      )
      if (
        draft &&
        projectId !== undefined &&
        getPrincipalAllowedSegments(principal) !== null
      ) {
        const parsedFrom = ArtifactRefSchema.safeParse(rawObj.restoreFrom)
        if (parsedFrom.success) {
          const store = resolveStore(workspaceId)
          let effectiveHead = draft.head
          const parsedHead = ArtifactRefSchema.safeParse(rawObj.expectedHead)
          if (
            parsedHead.success &&
            parsedHead.data.id === draft.artifactId
          ) {
            const candidateHeadRev = store.getRevision(parsedHead.data)
            if (candidateHeadRev && candidateHeadRev.projectId === projectId) {
              effectiveHead = parsedHead.data
            }
          }
          const headRev = store.getRevision(effectiveHead)
          const srcRev = store.getRevision(parsedFrom.data)
          if (
            headRev &&
            srcRev &&
            headRev.kind === "segmentation" &&
            srcRev.kind === "segmentation" &&
            headRev.projectId === projectId &&
            srcRev.projectId === projectId
          ) {
            const headLoaded = loadPinnedSegmentationForProject(
              store,
              projectId,
              effectiveHead,
            )
            const srcLoaded = loadPinnedSegmentationForProject(
              store,
              projectId,
              parsedFrom.data,
            )
            const changedSegIds = new Set<string>()
            for (const hSeg of headLoaded.segPayload.segments) {
              const sSeg = srcLoaded.segPayload.segments.find(
                (x) => x.segmentId === hSeg.segmentId,
              )
              if (!sSeg || sSeg.logicalMaskSha256 !== hSeg.logicalMaskSha256) {
                changedSegIds.add(hSeg.segmentId)
              }
            }
            for (const sSeg of srcLoaded.segPayload.segments) {
              const hSeg = headLoaded.segPayload.segments.find(
                (x) => x.segmentId === sSeg.segmentId,
              )
              if (!hSeg) {
                changedSegIds.add(sSeg.segmentId)
              }
            }
            assertPrincipalSegmentsAuthorized(principal, [...changedSegIds])
          }
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "history.restore" requires projectId and idempotencyKey.',
        )
      }
      if (!options?.historyWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker history adapter is not configured for history.restore.",
          { retryable: true },
        )
      }

      const projectId = ctx.projectId
      const actorId = ctx.principal.actorId
      const idempotencyKey = ctx.idempotencyKey
      const draft = assertOpenDraftAtExpectedHead(
        ctx.store,
        projectId,
        input.draftId,
        input.expectedHead,
      )
      const activeGrantId =
        ctx.principal.commentGrantId ??
        input.commentGrantId ??
        draft.commentGrantId
      if (activeGrantId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Operation "history.restore" is forbidden under comment grant "${activeGrantId}"; full-revision restores cannot bypass per-voxel ROI and segment bounds.`,
          {
            details: {
              reason: "COMMENT_GRANT_OPERATION_FORBIDDEN",
              grantId: activeGrantId,
              operationId: "history.restore",
            },
          },
        )
      }

      if (input.restoreFrom.id !== draft.artifactId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `restoreFrom artifact "${input.restoreFrom.id}" does not match draft artifact "${draft.artifactId}".`,
          {
            details: {
              reason: "ARTIFACT_ID_MISMATCH",
              draftArtifactId: draft.artifactId,
              restoreFromArtifactId: input.restoreFrom.id,
            },
          },
        )
      }

      const { revision: headRev, segPayload: headSegPayload } =
        loadPinnedSegmentationForProject(ctx.store, projectId, input.expectedHead)
      const { segPayload: targetSegPayload } = loadPinnedSegmentationForProject(
        ctx.store,
        projectId,
        input.restoreFrom,
      )
      const approvedHead = ctx.store.getApprovedHead(draft.artifactId)
      const commandId =
        input.commandId ??
        `restore-${randomUUID().replaceAll("-", "").slice(0, 14)}`

      // Check segment-level authorization for any segment that differs
      const differingSegIds = headSegPayload.segments
        .filter((hSeg) => {
          const tSeg = targetSegPayload.segments.find(
            (s) => s.segmentId === hSeg.segmentId,
          )
          return tSeg && tSeg.logicalMaskSha256 !== hSeg.logicalMaskSha256
        })
        .map((s) => s.segmentId)
      assertPrincipalSegmentsAuthorized(ctx.principal, differingSegIds)

      // Compute diff & emit reversible XOR patches via Spatial Worker
      const stagingOpId = `restore-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const stagingDir = stagingDirPath(ctx.store.paths.rootDir, stagingOpId)
      mkdirSync(stagingDir, { recursive: true })

      const fromWorkerSegs = headSegPayload.segments.map((seg) =>
        buildWorkerSegmentInput(
          ctx.store,
          projectId,
          input.expectedHead,
          seg,
          true,
        ),
      )
      const toWorkerSegs = targetSegPayload.segments.map((seg) =>
        buildWorkerSegmentInput(
          ctx.store,
          projectId,
          input.restoreFrom,
          seg,
          true,
        ),
      )

      let workerRes: HistoryDiffWorkerResult
      try {
        workerRes = await options.historyWorkerAdapter.executeHistoryDiff(
          {
            regularGrid: headSegPayload.regularGrid,
            fromSegments: fromWorkerSegs,
            toSegments: toWorkerSegs,
            emitPatches: true,
            outputDir: stagingDir,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            allowedOutputRoot: stagingDir,
          },
          { signal: ctx.signal },
        )
      } catch (err) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }
        throw err
      }

      if (!workerRes.ok) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }
        throw new CoreStoreError(
          workerRes.error.code,
          workerRes.error.message,
          {
            retryable: workerRes.error.retryable,
            details: workerRes.error.details,
            suggestions: workerRes.error.suggestions,
          },
        )
      }

      const wr = workerRes.result
      const diffOutput = HistoryDiffOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId,
        from: input.expectedHead,
        to: input.restoreFrom,
        unchanged: wr.unchanged,
        fromContentDigestSha256: headSegPayload.contentDigestSha256,
        toContentDigestSha256:
          wr.contentDigestSha256 ?? targetSegPayload.contentDigestSha256,
        totals: wr.totals,
        segments: wr.segments,
        recoveryDiagnostics: wr.recoveryDiagnostics,
      })

      // Identical logical content -> clean no-change receipt WITHOUT creating a redundant revision!
      if (wr.unchanged || wr.emittedPatches.length === 0) {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }
        const recorded = ctx.store.recordDraftNoOpReceipt({
          projectId,
          draftId: draft.draftId,
          expectedHead: input.expectedHead,
          actorId,
          operationName: "history.restore",
          operationVersion: "1.0.0",
          idempotencyKey,
          inputHash: ctx.inputHash,
          eventType: "draft.restore.noop",
          buildOutput: () => {
            const output = HistoryRestoreOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              draftId: draft.draftId,
              commandId,
              authorId: actorId,
              historyAction: "restore",
              changed: false,
              noChange: true,
              reason: "CONTENT_IDENTICAL",
              previousHead: input.expectedHead,
              head: input.expectedHead,
              restoredFrom: input.restoreFrom,
              approvedHead,
              affectedSegmentIds: [],
              diff: diffOutput,
              patches: [],
              contentDigestSha256: headSegPayload.contentDigestSha256,
              segmentationLogicalDigestSha256:
                headSegPayload.segmentationLogicalDigestSha256,
              recoveryDiagnostics: wr.recoveryDiagnostics,
            })
            return {
              output: output as Record<string, unknown>,
              eventPayload: {
                draftId: draft.draftId,
                commandId,
                restoredFrom: input.restoreFrom,
                noChange: true,
                head: input.expectedHead,
              },
            }
          },
        })
        return {
          kind: "sync-with-receipt",
          output: HistoryRestoreOutputSchema.parse(recorded.output),
          receipt: recorded.receipt,
          replayed: recorded.replayed,
        }
      }

      // Stage new XOR patches & updated D05 checkpoints for every changed segment
      const stagedFiles: StagedCasFileInput[] = []
      const replacedRoles = new Set<string>()
      const emittedBySegId = new Map(
        wr.emittedPatches.map((ep) => [ep.segmentId, ep]),
      )

      for (const ep of wr.emittedPatches) {
        replacedRoles.add(`mask-checkpoint.${ep.segmentId}`)
        replacedRoles.add(`mask-patch.${ep.segmentId}`)
        stagedFiles.push({
          key: `patch-${ep.segmentId}`,
          sourcePath: resolve(stagingDir, ep.stagedPatchFileName),
          expectedSha256: ep.patchFileSha256,
          expectedByteLength: ep.patchByteLength,
          mediaType: "application/octet-stream",
          role: `mask-patch.${ep.segmentId}`,
          moveSource: true,
        })
        const u = ep.updatedSegment
        if (
          u.stagedCheckpointFileName !== null &&
          u.checkpointFileSha256 !== null &&
          u.checkpointFileByteLength > 0
        ) {
          stagedFiles.push({
            key: `ckpt-${ep.segmentId}`,
            sourcePath: resolve(stagingDir, u.stagedCheckpointFileName),
            expectedSha256: u.checkpointFileSha256,
            expectedByteLength: u.checkpointFileByteLength,
            mediaType: "application/octet-stream",
            role: `mask-checkpoint.${ep.segmentId}`,
            moveSource: true,
          })
        }
      }

      const inheritedAssetBindings = headRev.assetBindings
        .filter((b) => !replacedRoles.has(b.role))
        .map((b) => ({
          role: b.role,
          assetId: b.asset.assetId,
          mediaType: b.asset.mediaType,
        }))

      const sourceEdges: Array<{ ref: ArtifactRef; relation: string }> = [
        { ref: headSegPayload.targetVolume, relation: "derived-from" },
        { ref: input.expectedHead, relation: "edited-from" },
        { ref: input.restoreFrom, relation: "restored-from" },
      ]

      let committedPatches: SegmentationPatchRecord[] = []
      const committed = ctx.store.commitDraftRevision({
        projectId,
        draftId: draft.draftId,
        expectedHead: input.expectedHead,
        actorId,
        operationName: "history.restore",
        operationVersion: "1.0.0",
        idempotencyKey,
        inputHash: ctx.inputHash,
        stagingOpId,
        stagedFiles,
        inheritedAssetBindings,
        sources: sourceEdges,
        spatial: headRev.spatial ?? headSegPayload.regularGrid.spatial,
        artifactName: headRev.name,
        restoredFrom: input.restoreFrom,
        eventType: "draft.restore.applied",
        buildRevisionPayloadAndOutput: ({
          resultingRevision,
          assetsByKey,
          committedAt,
        }) => {
          const restorePatches: SegmentationPatchRecord[] =
            wr.emittedPatches.map((ep) => {
              const u = ep.updatedSegment
              const patchAsset = assetsByKey[`patch-${ep.segmentId}`] ?? null
              return SegmentationPatchRecordSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                commandId,
                draftId: draft.draftId,
                segmentId: ep.segmentId,
                operation: u.removedVoxels > u.addedVoxels ? "erase" : "paint",
                plane: "axial",
                sliceIndex: u.changedSlices[0] ?? 0,
                radiusMm: 1.0,
                unit: "mm",
                sourceRevision: input.expectedHead,
                resultingRevision,
                bboxIjk: ep.patchBboxIjk,
                beforeDigestSha256: u.beforeDigestSha256,
                afterDigestSha256: u.afterDigestSha256,
                beforeObjectDigestSha256: u.beforeObjectDigestSha256,
                afterObjectDigestSha256: u.afterObjectDigestSha256,
                changedSlices: u.changedSlices,
                recomputedSlices: u.recomputedSlices,
                encoding: ep.encoding,
                patchByteLength: ep.patchByteLength,
                rleXorByteLength: ep.rleXorByteLength,
                bitmapXorByteLength: ep.bitmapXorByteLength,
                patchAssetRef: patchAsset,
                addedVoxels: u.addedVoxels,
                removedVoxels: u.removedVoxels,
                netDeltaVoxels: u.netDeltaVoxels,
                voxelCountBefore: u.voxelCountBefore,
                voxelCountAfter: u.voxelCountAfter,
                noChange: false,
                authoritativeAppliedOnce: true,
                clientPatchSuperseded: false,
                inputDigestSha256: ctx.inputHash,
                roiIjk: null,
                actorId,
                createdAt: committedAt,
              })
            })
          committedPatches = restorePatches

          const updatedSegments: SegmentationSegmentRecord[] =
            headSegPayload.segments.map((seg) => {
              const ep = emittedBySegId.get(seg.segmentId)
              if (!ep) return seg
              const u = ep.updatedSegment
              const newCkpt: AssetRef | null =
                u.stagedCheckpointFileName !== null
                  ? (assetsByKey[`ckpt-${ep.segmentId}`] ?? null)
                  : null
              return SegmentationSegmentRecordSchema.parse({
                ...seg,
                voxelCount: u.voxelCountAfter,
                volumeMm3: u.volumeMm3After,
                volumeMl: u.volumeMlAfter,
                bboxIjk: u.bboxIjk,
                nonEmptySlices: u.nonEmptySlices,
                nonEmptySliceCount: u.nonEmptySliceCount,
                sliceDigestsSha256: u.sliceDigestsSha256,
                logicalMaskSha256: u.logicalMaskSha256,
                objectDigestSha256: u.objectDigestSha256,
                checkpointAssetId: newCkpt?.assetId ?? null,
                checkpointAsset: newCkpt,
                checkpointIndex: u.checkpointIndex,
              })
            })

          const newContentDigest =
            wr.contentDigestSha256 ?? targetSegPayload.contentDigestSha256
          const newSegLogicalDigest =
            wr.segmentationLogicalDigestSha256 ??
            targetSegPayload.segmentationLogicalDigestSha256

          const newPayload = SegmentationPayloadSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            kind: "segmentation",
            sourceFormat: headSegPayload.sourceFormat,
            targetVolume: headSegPayload.targetVolume,
            grid: headSegPayload.regularGrid,
            regularGrid: headSegPayload.regularGrid,
            overlapPolicy: "allow-overlap",
            approvedHead,
            referenceStatus:
              approvedHead !== null ? "approved" : "unapproved-reference",
            sourceSeg: headSegPayload.sourceSeg,
            ...(headSegPayload.sourceNifti
              ? { sourceNifti: headSegPayload.sourceNifti }
              : {}),
            segmentCount: updatedSegments.length,
            segments: updatedSegments,
            overlapSummary: wr.overlapSummary ?? targetSegPayload.overlapSummary,
            contentDigestSha256: newContentDigest,
            segmentationLogicalDigestSha256: newSegLogicalDigest,
            draftId: draft.draftId,
            historyAction: "restore",
            restoredFrom: input.restoreFrom,
            lastPatch: restorePatches[0],
            restorePatches,
            historyPatches: restorePatches,
          })

          const output = HistoryRestoreOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            draftId: draft.draftId,
            commandId,
            authorId: actorId,
            historyAction: "restore",
            changed: true,
            noChange: false,
            reason: "RESTORED",
            previousHead: input.expectedHead,
            head: resultingRevision,
            restoredFrom: input.restoreFrom,
            approvedHead,
            affectedSegmentIds: restorePatches.map((p) => p.segmentId),
            diff: diffOutput,
            patches: restorePatches,
            contentDigestSha256: newContentDigest,
            segmentationLogicalDigestSha256: newSegLogicalDigest,
            recoveryDiagnostics: wr.recoveryDiagnostics,
          })

          return {
            payload: newPayload as Record<string, unknown>,
            output: output as Record<string, unknown>,
            eventPayload: {
              draftId: draft.draftId,
              commandId,
              historyAction: "restore",
              restoredFrom: input.restoreFrom,
              previousHead: input.expectedHead,
              head: resultingRevision,
              addedVoxels: diffOutput.totals.addedVoxels,
              removedVoxels: diffOutput.totals.removedVoxels,
            },
          }
        },
      })

      if (!committed.replayed) {
        await coordinator.onDraftRevisionCommitted(registry, {
          store: ctx.store,
          principal: ctx.principal,
          workspaceId: ctx.workspaceId,
          projectId,
          draftId: draft.draftId,
          resultingRevision: committed.draft.head,
          patches: committedPatches,
        })
      }

      return {
        kind: "sync-with-receipt",
        output: HistoryRestoreOutputSchema.parse(committed.output),
        receipt: committed.receipt,
        replayed: committed.replayed,
      }
    },
  })

  // --- 5. checkpoint.compact (async background compaction job with single-queue invariant & fault-tolerant recovery) ---
  registry.register<CheckpointCompactInput, CheckpointCompactOutput>({
    id: "checkpoint.compact",
    version: "1.0.0",
    description:
      "Replays XOR patch chains from the draft's intact checkpoint anchor to a pinned target revision in the background, verifies per-slice and object digests, and atomically promotes a new compacted D05 checkpoint while continuing to accept strokes and preserving all original revisions.",
    inputSchema: CheckpointCompactInputSchema,
    outputSchema: CheckpointCompactOutputSchema,
    mode: "job",
    effect: "draft-write",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as { draftId?: unknown; targetRevision?: unknown }
      const draft = assertDraftOwnedByProject(
        resolveStore,
        workspaceId,
        projectId,
        rawObj.draftId,
      )
      assertRevisionOwnedByProject(
        resolveStore,
        workspaceId,
        projectId,
        rawObj.targetRevision,
        "Compaction target segmentation",
      )
      if (
        draft &&
        projectId !== undefined &&
        getPrincipalAllowedSegments(principal) !== null
      ) {
        const store = resolveStore(workspaceId)
        let targetRef = draft.head
        const parsedTarget = ArtifactRefSchema.safeParse(rawObj.targetRevision)
        if (
          parsedTarget.success &&
          parsedTarget.data.id === draft.artifactId
        ) {
          targetRef = parsedTarget.data
        }
        const targetRev = store.getRevision(targetRef)
        if (
          targetRev &&
          targetRev.kind === "segmentation" &&
          targetRev.projectId === projectId
        ) {
          const loaded = loadPinnedSegmentationForProject(
            store,
            projectId,
            targetRef,
          )
          assertPrincipalSegmentsAuthorized(
            principal,
            loaded.segPayload.segments.map((s) => s.segmentId),
          )
        }
      }
    },
    validateBeforeEnqueue: (input, ctx) => {
      const draft = ctx.store.getDraft(input.draftId)
      if (!draft) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Draft "${input.draftId}" does not exist.`,
          { details: { draftId: input.draftId } },
        )
      }
      if (draft.projectId !== ctx.projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Draft "${input.draftId}" does not belong to project "${ctx.projectId}".`,
          { details: { draftId: input.draftId, projectId: ctx.projectId } },
        )
      }
      if (input.targetRevision && input.targetRevision.id !== draft.artifactId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Compaction targetRevision "${input.targetRevision.id}@${input.targetRevision.revision}" does not match draft artifact "${draft.artifactId}".`,
        )
      }
      // Single-Queue Invariant enforced atomically inside enqueueOperationJob SQLite transaction!
      const activeJobId = coordinator.findActiveCheckpointJobIdForDraft(
        ctx.store,
        ctx.projectId,
        draft.draftId,
      )
      if (activeJobId) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Draft "${draft.draftId}" already has an active checkpoint compaction job "${activeJobId}" (max 1 queued checkpoint per draft).`,
          {
            details: {
              reason: "CHECKPOINT_ALREADY_QUEUED",
              draftId: draft.draftId,
              activeCheckpointJobId: activeJobId,
            },
            suggestions: [
              "Wait for the active checkpoint compaction job to complete before enqueuing another.",
            ],
          },
        )
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.stagingDir || !ctx.jobId) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Missing job context for checkpoint.compact.",
        )
      }
      if (!options?.historyWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker history adapter is not configured for checkpoint.compact.",
          { retryable: true },
        )
      }

      const projectId = ctx.projectId
      const draft = ctx.store.getDraft(input.draftId)
      if (!draft) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Draft "${input.draftId}" does not exist.`,
        )
      }

      const currentStatus = coordinator.readOrInitStatus(
        ctx.store,
        projectId,
        draft,
      )
      const targetRef: ArtifactRef = input.targetRevision ?? draft.head
      const anchorRef: ArtifactRef = {
        id: draft.artifactId,
        revision: currentStatus.checkpointAnchorRevision,
      }
      const triggerReasons: CheckpointTriggerReason[] =
        input.triggerReasons && input.triggerReasons.length > 0
          ? [...input.triggerReasons]
          : ["explicit"]

      // Mark active job in persisted status immediately
      coordinator.saveStatus(ctx.store, {
        ...currentStatus,
        activeCheckpointJobId: ctx.jobId,
        pendingTargetRevision: targetRef.revision,
        lastTriggerReasons: triggerReasons,
      })

      const recordCompactionFailure = (
        code: string,
        reason: string,
        message: string,
        extra?: Partial<DraftCheckpointDiagnostic>,
      ): void => {
        const diag = DraftCheckpointDiagnosticSchema.parse({
          code,
          reason,
          message,
          recoveredFromOldChain: false,
          fallbackAnchorRevision: currentStatus.checkpointAnchorRevision,
          occurredAt: nowFn(),
          ...extra,
        })
        const latestDraft = ctx.store.getDraft(draft.draftId) ?? draft
        const stats = computePatchStatsSinceAnchor(
          ctx.store,
          latestDraft.artifactId,
          currentStatus.checkpointAnchorRevision,
          latestDraft.head.revision,
        )
        coordinator.saveStatus(ctx.store, {
          ...currentStatus,
          patchesSinceCheckpoint: stats.patchesSinceCheckpoint,
          patchBytesSinceCheckpoint: stats.patchBytesSinceCheckpoint,
          activeCheckpointJobId: null,
          pendingTargetRevision: null,
          lastError: diag,
        })
        try {
          ctx.store.recordWorkspaceEvent({
            projectId,
            eventType: "draft.checkpoint.failed",
            actorId: ctx.principal.actorId,
            artifactRef: targetRef,
            operationId: ctx.jobId,
            payload: {
              draftId: draft.draftId,
              anchorRevision: anchorRef,
              targetRevision: targetRef,
              intactOldChainPreserved: true,
              diagnostic: diag,
            },
          })
        } catch {
          // ignore if store closing
        }
      }

      try {
        const anchorLoaded = loadPinnedSegmentationForProject(
          ctx.store,
          projectId,
          anchorRef,
        )
        const targetLoaded = loadPinnedSegmentationForProject(
          ctx.store,
          projectId,
          targetRef,
        )

        const patchesBySegId = collectPatchStepsBetweenRevisions(
          ctx.store,
          anchorRef,
          targetRef,
        )

        const segmentTasks: WorkerHistoryCompactSegmentTask[] =
          targetLoaded.segPayload.segments.map((targetSeg) => {
            const anchorSeg = anchorLoaded.segPayload.segments.find(
              (s) => s.segmentId === targetSeg.segmentId,
            )
            if (!anchorSeg) {
              throw new CoreStoreError(
                "CORRUPT_ASSET",
                `Anchor revision ${anchorRef.id}@${anchorRef.revision} is missing segment "${targetSeg.segmentId}".`,
              )
            }
            const fallbackChains = buildSegmentFallbackChains(
              ctx.store,
              projectId,
              targetRef,
              targetSeg.segmentId,
            )
            return {
              anchorSegment: buildWorkerSegmentInput(
                ctx.store,
                projectId,
                anchorRef,
                anchorSeg,
                false,
              ),
              patches: patchesBySegId.get(targetSeg.segmentId) ?? [],
              expectedTargetSegment: {
                segmentId: targetSeg.segmentId,
                segmentNumber: targetSeg.segmentNumber,
                label: targetSeg.label,
                voxelCount: targetSeg.voxelCount,
                bboxIjk: targetSeg.bboxIjk,
                sliceDigestsSha256: targetSeg.sliceDigestsSha256,
                logicalMaskSha256: targetSeg.logicalMaskSha256,
                objectDigestSha256: targetSeg.objectDigestSha256,
              },
              ...(fallbackChains.length > 0 ? { fallbackChains } : {}),
            }
          })

        const policy = coordinator.getPolicy()
        const activeFaultMode =
          policy.getFaultMode?.() ?? policy.faultMode ?? "none"

        const workerRes =
          await options.historyWorkerAdapter.executeHistoryCompactCheckpoint(
            {
              regularGrid: targetLoaded.segPayload.regularGrid,
              anchorRevision: anchorRef.revision,
              targetRevision: targetRef.revision,
              segments: segmentTasks,
              outputDir: ctx.stagingDir,
              delayMs: policy.compactionDelayMs,
              faultMode: activeFaultMode,
              allowedInputRoot: ctx.store.paths.assetsRootDir,
              allowedOutputRoot: ctx.stagingDir,
            },
            {
              signal: ctx.signal,
              onProgress: (msg) => {
                ctx.reportProgress({
                  percent: msg.progress,
                  phase: msg.phase,
                  ...(msg.message ? { message: msg.message } : {}),
                })
              },
            },
          )

        if (ctx.isCancellationRequested()) {
          recordCompactionFailure(
            "CANCELLED",
            "CHECKPOINT_WRITE_CANCELLED",
            `Checkpoint compaction for draft "${draft.draftId}" was cancelled before promotion; old anchor r${anchorRef.revision} and patch chain preserved.`,
          )
          try {
            rmSync(ctx.stagingDir, { recursive: true, force: true })
          } catch {
            // ignore
          }
          throw new CoreStoreError(
            "CANCELLED",
            `Checkpoint compaction job "${ctx.jobId}" was cancelled.`,
          )
        }

        if (!workerRes.ok) {
          const reason =
            typeof workerRes.error.details?.reason === "string"
              ? workerRes.error.details.reason
              : "COMPACTION_WORKER_FAILED"
          const chunkIndex =
            typeof workerRes.error.details?.chunkIndex === "number"
              ? workerRes.error.details.chunkIndex
              : undefined
          recordCompactionFailure(
            workerRes.error.code,
            reason,
            workerRes.error.message,
            { ...(chunkIndex !== undefined ? { chunkIndex } : {}) },
          )
          try {
            rmSync(ctx.stagingDir, { recursive: true, force: true })
          } catch {
            // ignore
          }
          throw new CoreStoreError(
            workerRes.error.code,
            workerRes.error.message,
            {
              retryable: workerRes.error.retryable,
              details: {
                ...(workerRes.error.details ?? {}),
                intactOldChainPreserved: true,
                preservedAnchorRevision: anchorRef.revision,
              },
              suggestions: workerRes.error.suggestions,
            },
          )
        }

        const wr = workerRes.result

        // Independent Core verification of every staged compacted checkpoint file BEFORE promoting!
        const segmentResults = wr.segments.map((seg) => {
          const targetSeg = targetLoaded.segPayload.segments.find(
            (s) => s.segmentId === seg.segmentId,
          )
          if (
            !seg.sliceDigestsVerified ||
            !targetSeg ||
            seg.logicalMaskSha256 !== targetSeg.logicalMaskSha256
          ) {
            throw new CoreStoreError(
              "CORRUPT_ASSET",
              `Compacted checkpoint digest verification failed for segment "${seg.segmentId}"; preserving intact old checkpoint chain.`,
              {
                details: {
                  reason: "COMPACTION_VERIFICATION_FAILED",
                  segmentId: seg.segmentId,
                  intactOldChainPreserved: true,
                  preservedAnchorRevision: anchorRef.revision,
                },
              },
            )
          }
          let promotedAssetId: string | null = null
          if (
            seg.stagedCheckpointFileName !== null &&
            seg.checkpointFileSha256 !== null &&
            seg.checkpointFileByteLength > 0
          ) {
            const stagedPath = resolve(
              ctx.stagingDir!,
              seg.stagedCheckpointFileName,
            )
            if (!existsSync(stagedPath)) {
              throw new CoreStoreError(
                "CORRUPT_ASSET",
                `Staged compacted checkpoint file for segment "${seg.segmentId}" is missing.`,
                {
                  details: {
                    reason: "MISSING_STAGED_CHECKPOINT",
                    segmentId: seg.segmentId,
                    intactOldChainPreserved: true,
                  },
                },
              )
            }
            const verified = hashFileStreamingSync(stagedPath)
            if (
              verified.sha256 !== seg.checkpointFileSha256 ||
              verified.byteLength !== seg.checkpointFileByteLength
            ) {
              throw new CoreStoreError(
                "CORRUPT_ASSET",
                `Staged compacted checkpoint for segment "${seg.segmentId}" failed SHA-256 verification; refusing promotion.`,
                {
                  details: {
                    reason: "STAGED_CHECKPOINT_CHECKSUM_MISMATCH",
                    segmentId: seg.segmentId,
                    intactOldChainPreserved: true,
                  },
                },
              )
            }
            const promotedAsset = ctx.store.promoteVerifiedStagedAssetToCas({
              stagedPath,
              sha256: seg.checkpointFileSha256,
              byteLength: seg.checkpointFileByteLength,
              mediaType: "application/vnd.medical-spatial.mask-checkpoint+bin",
              bindToRevision: {
                ref: targetRef,
                role: `mask-checkpoint.${seg.segmentId}`,
              },
            })
            promotedAssetId = promotedAsset.assetId
          }

          return {
            segmentId: seg.segmentId,
            segmentNumber: seg.segmentNumber,
            label: seg.label,
            patchesReplayed: seg.patchesReplayed,
            patchBytesReplayed: seg.patchBytesReplayed,
            checkpointByteLength: seg.checkpointFileByteLength,
            checkpointAssetId: promotedAssetId,
            logicalMaskSha256: seg.logicalMaskSha256,
            objectDigestSha256: seg.objectDigestSha256,
            sliceDigestsVerified: seg.sliceDigestsVerified,
            recoveredFromOldChain: seg.recoveredFromOldChain,
          }
        })

        // Promote compacted checkpoint anchor atomically while preserving any strokes committed AFTER targetRef!
        const latestDraft = ctx.store.getDraft(draft.draftId) ?? draft
        const postTargetStats = computePatchStatsSinceAnchor(
          ctx.store,
          latestDraft.artifactId,
          targetRef.revision,
          latestDraft.head.revision,
        )
        const compactedAt = nowFn()
        const promotedStatus = DraftCheckpointStatusSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          draftId: draft.draftId,
          checkpointAnchorRevision: targetRef.revision,
          lastCheckpointBytes: wr.newCheckpointBytes,
          patchesSinceCheckpoint: postTargetStats.patchesSinceCheckpoint,
          patchBytesSinceCheckpoint: postTargetStats.patchBytesSinceCheckpoint,
          patchBytesThreshold: computeCheckpointPatchBytesThreshold(
            wr.newCheckpointBytes,
            policy,
          ),
          lastReplayMs: wr.replayDurationMs,
          activeCheckpointJobId: null,
          pendingTargetRevision: null,
          compactionCount: currentStatus.compactionCount + 1,
          lastCompactedAt: compactedAt,
          lastTriggerReasons: triggerReasons,
          lastError: null,
        })
        coordinator.saveStatus(ctx.store, promotedStatus)

        try {
          rmSync(ctx.stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }

        ctx.store.recordWorkspaceEvent({
          projectId,
          eventType: "draft.checkpoint.compacted",
          actorId: ctx.principal.actorId,
          artifactRef: targetRef,
          operationId: ctx.jobId,
          payload: {
            draftId: draft.draftId,
            anchorRevision: anchorRef,
            compactedRevision: targetRef,
            triggerReasons,
            totalPatchesReplayed: wr.totalPatchesReplayed,
            replayDurationMs: wr.replayDurationMs,
            newCheckpointBytes: wr.newCheckpointBytes,
            concurrentPatchesRemaining: postTargetStats.patchesSinceCheckpoint,
          },
        })

        return CheckpointCompactOutputSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId,
          draftId: draft.draftId,
          anchorRevision: anchorRef,
          compactedRevision: targetRef,
          triggerReasons,
          totalPatchesReplayed: wr.totalPatchesReplayed,
          totalPatchBytesReplayed: wr.totalPatchBytesReplayed,
          previousCheckpointBytes: currentStatus.lastCheckpointBytes,
          newCheckpointBytes: wr.newCheckpointBytes,
          replayDurationMs: wr.replayDurationMs,
          encodeDurationMs: wr.encodeDurationMs,
          contentDigestSha256: wr.contentDigestSha256,
          segmentationLogicalDigestSha256: wr.segmentationLogicalDigestSha256,
          segments: segmentResults,
          recoveryDiagnostics: wr.recoveryDiagnostics,
          checkpointStatus: promotedStatus,
        })
      } catch (err) {
        if (err instanceof CoreStoreError) {
          // Ensure failure diagnostic is persisted if not already recorded
          const latest = coordinator.readOrInitStatus(
            ctx.store,
            projectId,
            draft,
          )
          if (latest.activeCheckpointJobId === ctx.jobId) {
            recordCompactionFailure(
              err.code,
              typeof err.details?.reason === "string"
                ? err.details.reason
                : "COMPACTION_FAILED",
              err.message,
            )
          }
          throw err
        }
        const msg =
          err instanceof Error
            ? err.message
            : "Unexpected failure during checkpoint compaction."
        recordCompactionFailure("WORKER_FAILED", "COMPACTION_FAILED", msg)
        throw new CoreStoreError("WORKER_FAILED", msg, {
          details: {
            intactOldChainPreserved: true,
            preservedAnchorRevision: anchorRef.revision,
          },
        })
      }
    },
  })

  return registry
}
