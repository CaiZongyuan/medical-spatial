import type { ArtifactRef, RegularGrid } from "@medical-spatial/contracts"
import type {
  EmbedApplyStrokeReceipt,
  EmbedApplyStrokeRequest,
  EmbedCreateDraftReceipt,
  EmbedDraftInspectReceipt,
  EmbedDraftRedoReceipt,
  EmbedDraftUndoReceipt,
  EmbedEditorAdapter,
} from "@medical-spatial/imaging/embed-editor"
import type { ProjectClient } from "@medical-spatial/sdk"
import {
  createCoreViewerDataSource,
  createSyntheticViewerDataSource,
} from "./core-data-source.js"

export interface ControllableEmbedAdapter {
  readonly adapter: EmbedEditorAdapter
  setCommitDelayMs(ms: number): void
  setDisconnectMode(disconnected: boolean): void
  getCommitCallCount(): number
  getLastAppliedRequest(): EmbedApplyStrokeRequest | null
  getAppliedRequests(): readonly EmbedApplyStrokeRequest[]
}

export interface CoreEmbedAdapterOptions {
  readonly commitDelayMs?: number
  readonly disconnectMode?: boolean
  readonly readOnly?: boolean
  readonly permissions?: readonly string[]
  readonly ignoreAbortOnDelay?: boolean
}

function sleepWithAbort(
  ms: number,
  signal?: AbortSignal,
  ignoreAbort = false,
): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (ignoreAbort) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Aborted")
      err.name = "AbortError"
      reject(err)
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      const err = new Error("Aborted")
      err.name = "AbortError"
      reject(err)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * Wraps an authorized `@medical-spatial/sdk` ProjectClient into the minimal
 * `EmbedEditorAdapter` capability interface injected into `EmbedAnnotationEditor`.
 */
export function createCoreEmbedEditorAdapter(
  project: ProjectClient,
  options: CoreEmbedAdapterOptions = {},
): ControllableEmbedAdapter {
  const viewerSource = createCoreViewerDataSource(project, {
    permissions: options.permissions,
    enableBatchRangeHydration: false,
  })

  let commitDelayMs = Math.max(0, options.commitDelayMs ?? 0)
  let disconnected = Boolean(options.disconnectMode)
  const ignoreAbortOnDelay = Boolean(options.ignoreAbortOnDelay)
  const appliedRequests: EmbedApplyStrokeRequest[] = []

  const adapter: EmbedEditorAdapter = {
    id: `core-embed:${project.workspaceId}/${project.projectId}`,
    workspaceId: project.workspaceId,
    projectId: project.projectId,
    readOnly: Boolean(options.readOnly),
    permissions: options.permissions,

    readVolumeMetadata(volume, opts) {
      return viewerSource.getVolumeMetadata(volume, opts)
    },

    readAxialSlice(volume, sliceIndex, opts) {
      return viewerSource.readAxialSlice(volume, sliceIndex, opts)
    },

    readSegmentationMetadata(segmentation, opts) {
      return viewerSource.getSegmentationMetadata!(segmentation, opts)
    },

    readSegmentMaskSlice(segmentation, segmentId, sliceIndex, opts) {
      return viewerSource.readSegmentMaskSlice!(
        segmentation,
        segmentId,
        sliceIndex,
        opts,
      )
    },

    async createDraft(input, opts): Promise<EmbedCreateDraftReceipt> {
      const res = await project.drafts.create({
        base: input.base,
        ...(input.draftId ? { draftId: input.draftId } : {}),
        idempotencyKey: input.idempotencyKey,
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
        base: res.base,
        baseApproved: res.baseApproved,
        head: res.head,
        replayed: res.replayed,
      }
    },

    async applyStroke(input, opts): Promise<EmbedApplyStrokeReceipt> {
      appliedRequests.push(input)
      if (commitDelayMs > 0) {
        await sleepWithAbort(commitDelayMs, opts?.signal, ignoreAbortOnDelay)
      }
      if (disconnected) {
        throw new TypeError(
          "Failed to fetch: simulated host network disconnect.",
        )
      }

      const res = await project.drafts.applyStroke({
        commandId: input.commandId,
        draftId: input.draftId,
        expectedHead: input.expectedHead,
        segmentId: input.segmentId,
        operation: input.operation,
        plane: input.plane,
        sliceIndex: input.sliceIndex,
        pointsLPS: input.pointsLPS,
        ...(input.observation ? { observation: input.observation } : {}),
        radiusMm: input.radiusMm,
        unit: "mm",
        ...(input.expectedFrameId
          ? { expectedFrameId: input.expectedFrameId }
          : {}),
        idempotencyKey: input.idempotencyKey,
        signal: ignoreAbortOnDelay ? undefined : opts?.signal,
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

    async undo(input, opts): Promise<EmbedDraftUndoReceipt> {
      const res = await project.drafts.undo({
        draftId: input.draftId,
        expectedHead: input.expectedHead,
        ...(input.commandId ? { commandId: input.commandId } : {}),
        idempotencyKey: input.idempotencyKey,
        signal: opts?.signal,
      })
      return {
        draftId: res.draftId,
        commandId: res.commandId,
        changed: res.changed,
        noChange: res.noChange,
        reason: res.reason,
        previousHead: res.previousHead,
        head: res.head,
        addedVoxels: res.addedVoxels,
        removedVoxels: res.removedVoxels,
        netDeltaVoxels: res.netDeltaVoxels,
        undoDepthRemaining: res.undoDepthRemaining,
        redoDepthAvailable: res.redoDepthAvailable,
        contentDigestSha256: res.contentDigestSha256,
        segmentationLogicalDigestSha256: res.segmentationLogicalDigestSha256,
      }
    },

    async redo(input, opts): Promise<EmbedDraftRedoReceipt> {
      const res = await project.drafts.redo({
        draftId: input.draftId,
        expectedHead: input.expectedHead,
        ...(input.commandId ? { commandId: input.commandId } : {}),
        idempotencyKey: input.idempotencyKey,
        signal: opts?.signal,
      })
      return {
        draftId: res.draftId,
        commandId: res.commandId,
        changed: res.changed,
        noChange: res.noChange,
        previousHead: res.previousHead,
        head: res.head,
        addedVoxels: res.addedVoxels,
        removedVoxels: res.removedVoxels,
        netDeltaVoxels: res.netDeltaVoxels,
        undoDepthRemaining: res.undoDepthRemaining,
        redoDepthAvailable: res.redoDepthAvailable,
        contentDigestSha256: res.contentDigestSha256,
        segmentationLogicalDigestSha256: res.segmentationLogicalDigestSha256,
      }
    },

    async inspectDraft(draftId, opts): Promise<EmbedDraftInspectReceipt> {
      const res = await project.drafts.inspect(draftId, {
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
  }

  return {
    adapter,
    setCommitDelayMs(ms: number) {
      commitDelayMs = Math.max(0, ms)
    },
    setDisconnectMode(next: boolean) {
      disconnected = next
    },
    getCommitCallCount() {
      return appliedRequests.length
    },
    getLastAppliedRequest() {
      return appliedRequests.length > 0
        ? appliedRequests[appliedRequests.length - 1]
        : null
    },
    getAppliedRequests() {
      return [...appliedRequests]
    },
  }
}

export interface SyntheticEmbedAdapterOptions {
  readonly volumeRef?: ArtifactRef
  readonly segmentationRef?: ArtifactRef
  readonly name?: string
  readonly projectId?: string
  readonly workspaceId?: string
  readonly commitDelayMs?: number
  readonly disconnectMode?: boolean
  readonly readOnly?: boolean
}

/**
 * Deterministic offline synthetic adapter implementing `EmbedEditorAdapter`
 * for zero-server demoing and fast host unit testing.
 */
export function createSyntheticEmbedEditorAdapter(
  options: SyntheticEmbedAdapterOptions = {},
): ControllableEmbedAdapter & {
  readonly volumeRef: ArtifactRef
  readonly segmentationRef: ArtifactRef
  readonly advanceHeadExternally: (draftId: string) => ArtifactRef
} {
  const synth = createSyntheticViewerDataSource({
    volumeRef: options.volumeRef,
    segmentationRef: options.segmentationRef,
    name: options.name,
    projectId: options.projectId,
    workspaceId: options.workspaceId,
    permissions: options.readOnly
      ? ["artifact:read"]
      : ["artifact:read", "artifact:write"],
  })

  let commitDelayMs = Math.max(0, options.commitDelayMs ?? 0)
  let disconnected = Boolean(options.disconnectMode)
  const appliedRequests: EmbedApplyStrokeRequest[] = []
  const draftHeads = new Map<string, ArtifactRef>()
  const receiptsByIdemKey = new Map<string, EmbedApplyStrokeReceipt>()
  const masksByRev = new Map<string, Uint8Array>()
  const undoStackByDraft = new Map<string, ArtifactRef[]>()
  const redoStackByDraft = new Map<string, ArtifactRef[]>()
  let revCounter = synth.segmentationRef.revision
  let cachedGrid: RegularGrid | null = null

  const revMaskKey = (ref: ArtifactRef, segId: string, z: number) =>
    `${ref.id}@${ref.revision}:${segId}:${z}`

  const loadMaskFor = async (
    ref: ArtifactRef,
    segId: string,
    z: number,
  ): Promise<Uint8Array> => {
    const existing = masksByRev.get(revMaskKey(ref, segId, z))
    if (existing) return existing.slice()
    const baseSlice = await synth.dataSource.readSegmentMaskSlice!(
      synth.segmentationRef,
      segId,
      z,
    )
    return baseSlice.maskU8.slice()
  }

  const adapter: EmbedEditorAdapter = {
    id: `synthetic-embed:${synth.volumeRef.id}`,
    workspaceId: options.workspaceId ?? "ws-synthetic",
    projectId: options.projectId ?? "proj-synthetic",
    readOnly: Boolean(options.readOnly),
    permissions: options.readOnly
      ? ["artifact:read"]
      : ["artifact:read", "artifact:write"],

    async readVolumeMetadata(vol, opts) {
      const desc = await synth.dataSource.getVolumeMetadata(vol, opts)
      if (desc.grid) cachedGrid = desc.grid
      return desc
    },

    readAxialSlice(vol, z, opts) {
      return synth.dataSource.readAxialSlice(vol, z, opts)
    },

    readSegmentationMetadata(seg, opts) {
      return synth.dataSource.getSegmentationMetadata!(seg, opts)
    },

    async readSegmentMaskSlice(seg, segId, z) {
      const maskU8 = await loadMaskFor(seg, segId, z)
      return {
        segmentId: segId,
        segmentNumber: segId.includes("liver") ? 1 : 5,
        sliceIndex: z,
        width: 64,
        height: 64,
        maskU8,
      }
    },

    async createDraft(input): Promise<EmbedCreateDraftReceipt> {
      const draftId = input.draftId ?? `draft-synth-${synth.volumeRef.id}`
      draftHeads.set(draftId, { ...input.base })
      return {
        draft: {
          draftId,
          base: { ...input.base },
          baseApproved: null,
          head: { ...input.base },
          status: "open",
        },
        base: { ...input.base },
        baseApproved: null,
        head: { ...input.base },
      }
    },

    async applyStroke(input, opts): Promise<EmbedApplyStrokeReceipt> {
      appliedRequests.push(input)
      if (commitDelayMs > 0) {
        await sleepWithAbort(commitDelayMs, opts?.signal, false)
      }
      if (disconnected) {
        throw new TypeError("Failed to fetch: simulated offline disconnect.")
      }
      if (options.readOnly) {
        const err = new Error(
          "Read-only principal lacks artifact:write permission.",
        ) as Error & { code: string; httpStatus: number; retryable: boolean }
        err.code = "PERMISSION_DENIED"
        err.httpStatus = 403
        err.retryable = false
        throw err
      }

      const replayed = receiptsByIdemKey.get(input.idempotencyKey)
      if (replayed) {
        return { ...replayed, replayed: true }
      }

      const currentHead = draftHeads.get(input.draftId) ?? synth.segmentationRef
      if (
        currentHead.id !== input.expectedHead.id ||
        currentHead.revision !== input.expectedHead.revision
      ) {
        const err = new Error(
          `Draft head conflict: expected ${input.expectedHead.id}@${input.expectedHead.revision}, actual ${currentHead.id}@${currentHead.revision}`,
        ) as Error & {
          code: string
          httpStatus: number
          retryable: boolean
          details: Record<string, unknown>
        }
        err.code = "REVISION_CONFLICT"
        err.httpStatus = 409
        err.retryable = false
        err.details = { currentHead: { ...currentHead } }
        throw err
      }

      const prevMask = await loadMaskFor(
        currentHead,
        input.segmentId,
        input.sliceIndex,
      )
      const nextMask = prevMask.slice()
      const nx = cachedGrid?.dimensionsXYZ[0] ?? 64
      const ny = cachedGrid?.dimensionsXYZ[1] ?? 64
      const ox = cachedGrid?.voxelToWorld[3] ?? -160
      const oy = cachedGrid?.voxelToWorld[7] ?? -150
      const rSq = input.radiusMm * input.radiusMm
      const rCeil = Math.ceil(input.radiusMm)
      let added = 0
      let removed = 0

      for (const [lx, ly] of input.pointsLPS) {
        const cx = Math.round(lx - ox)
        const cy = Math.round(ly - oy)
        for (
          let y = Math.max(0, cy - rCeil);
          y <= Math.min(ny - 1, cy + rCeil);
          y += 1
        ) {
          for (
            let x = Math.max(0, cx - rCeil);
            x <= Math.min(nx - 1, cx + rCeil);
            x += 1
          ) {
            if ((x - cx) * (x - cx) + (y - cy) * (y - cy) <= rSq) {
              const idx = x + nx * y
              if (input.operation === "paint" && nextMask[idx] === 0) {
                nextMask[idx] = 1
                added += 1
              } else if (input.operation === "erase" && nextMask[idx] === 1) {
                nextMask[idx] = 0
                removed += 1
              }
            }
          }
        }
      }

      let beforeCount = 0
      let afterCount = 0
      for (let i = 0; i < prevMask.length; i += 1) {
        if (prevMask[i]) beforeCount += 1
        if (nextMask[i]) afterCount += 1
      }

      revCounter += 1
      const nextHead: ArtifactRef = { id: currentHead.id, revision: revCounter }
      const uStack = undoStackByDraft.get(input.draftId) ?? []
      uStack.push({ ...currentHead })
      undoStackByDraft.set(input.draftId, uStack)
      redoStackByDraft.set(input.draftId, [])
      draftHeads.set(input.draftId, nextHead)
      masksByRev.set(
        revMaskKey(nextHead, input.segmentId, input.sliceIndex),
        nextMask,
      )

      const hex = (revCounter % 16).toString(16)
      const receipt: EmbedApplyStrokeReceipt = {
        draftId: input.draftId,
        commandId: input.commandId,
        changed: added > 0 || removed > 0,
        noChange: added === 0 && removed === 0,
        previousHead: { ...currentHead },
        head: { ...nextHead },
        approvedHead: null,
        segmentId: input.segmentId,
        addedVoxels: added,
        removedVoxels: removed,
        netDeltaVoxels: added - removed,
        voxelCountBefore: beforeCount,
        voxelCountAfter: afterCount,
        contentDigestSha256: hex.repeat(64),
        segmentationLogicalDigestSha256: hex.repeat(64),
        recomputedSlices: [input.sliceIndex],
        receiptId: `synth-rcpt-${revCounter}`,
        replayed: false,
      }
      receiptsByIdemKey.set(input.idempotencyKey, receipt)
      return receipt
    },

    async undo(input): Promise<EmbedDraftUndoReceipt> {
      const currentHead = draftHeads.get(input.draftId) ?? synth.segmentationRef
      const uStack = undoStackByDraft.get(input.draftId) ?? []
      const target = uStack.pop() ?? synth.segmentationRef
      const rStack = redoStackByDraft.get(input.draftId) ?? []
      rStack.push({ ...currentHead })
      redoStackByDraft.set(input.draftId, rStack)

      revCounter += 1
      const nextHead: ArtifactRef = { id: currentHead.id, revision: revCounter }
      draftHeads.set(input.draftId, nextHead)
      for (const segId of ["seg-1-liver", "seg-5-tumor"]) {
        const m = await loadMaskFor(target, segId, 24)
        masksByRev.set(revMaskKey(nextHead, segId, 24), m)
      }
      return {
        draftId: input.draftId,
        commandId: input.commandId ?? "synth-undo",
        changed: true,
        noChange: false,
        reason: "APPLIED",
        previousHead: { ...currentHead },
        head: { ...nextHead },
        addedVoxels: 0,
        removedVoxels: 1,
        netDeltaVoxels: -1,
      }
    },

    async redo(input): Promise<EmbedDraftRedoReceipt> {
      const currentHead = draftHeads.get(input.draftId) ?? synth.segmentationRef
      const rStack = redoStackByDraft.get(input.draftId) ?? []
      const target = rStack.pop() ?? currentHead
      const uStack = undoStackByDraft.get(input.draftId) ?? []
      uStack.push({ ...currentHead })
      undoStackByDraft.set(input.draftId, uStack)

      revCounter += 1
      const nextHead: ArtifactRef = { id: currentHead.id, revision: revCounter }
      draftHeads.set(input.draftId, nextHead)
      for (const segId of ["seg-1-liver", "seg-5-tumor"]) {
        const m = await loadMaskFor(target, segId, 24)
        masksByRev.set(revMaskKey(nextHead, segId, 24), m)
      }
      return {
        draftId: input.draftId,
        commandId: input.commandId ?? "synth-redo",
        changed: true,
        noChange: false,
        previousHead: { ...currentHead },
        head: { ...nextHead },
        addedVoxels: 1,
        removedVoxels: 0,
        netDeltaVoxels: 1,
      }
    },

    async inspectDraft(draftId): Promise<EmbedDraftInspectReceipt> {
      const head = draftHeads.get(draftId) ?? synth.segmentationRef
      return {
        draft: {
          draftId,
          base: { ...synth.segmentationRef },
          baseApproved: null,
          head: { ...head },
          status: "open",
        },
      }
    },
  }

  return {
    volumeRef: synth.volumeRef,
    segmentationRef: synth.segmentationRef,
    adapter,
    setCommitDelayMs(ms: number) {
      commitDelayMs = Math.max(0, ms)
    },
    setDisconnectMode(next: boolean) {
      disconnected = next
    },
    getCommitCallCount() {
      return appliedRequests.length
    },
    getLastAppliedRequest() {
      return appliedRequests.length > 0
        ? appliedRequests[appliedRequests.length - 1]
        : null
    },
    getAppliedRequests() {
      return [...appliedRequests]
    },
    advanceHeadExternally(draftId: string): ArtifactRef {
      const cur = draftHeads.get(draftId) ?? synth.segmentationRef
      revCounter += 1
      const next: ArtifactRef = { id: cur.id, revision: revCounter }
      draftHeads.set(draftId, next)
      return next
    },
  }
}
