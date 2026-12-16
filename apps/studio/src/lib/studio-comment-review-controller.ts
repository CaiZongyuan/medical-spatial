import type {
  ArtifactRef,
  CommentDeliveryRecord,
  CommentGrantRecord,
  CommentIntent,
  CommentObservationRef,
  CommentReassignDeliveryOutput,
  CommentReplyRecord,
  CommentStatus,
  CommentTargetBaselineStatus,
  HistoryDiffOutput,
  PhysicalBoundsLPS,
  RegularGrid,
  ResearchRunRecord,
  ReviewEventRecord,
  ReviewRequestRecord,
  SpatialAnchor,
  SpatialCommentRecord,
  Vec2,
  Vec3,
} from "@medical-spatial/contracts"
import type { MedicalSpatialClient } from "@medical-spatial/sdk"
import { MedicalSpatialApiError } from "@medical-spatial/sdk"
import { isAbortError, toStudioDiagnosticError } from "./studio-core"
import type { MprPlane } from "./studio-mpr-geometry"
import { validateSliceRoiPolygonLPS } from "./studio-mpr-geometry"
import type { StudioDiagnosticError } from "./studio-types"

export interface StagedPointSpatialAnchor {
  readonly kind: "point"
  readonly plane: MprPlane
  readonly sliceIndex: number
  readonly pointPixel: Vec2
  readonly pointLPS: Vec3
  readonly voxelIjk: readonly [number, number, number]
  readonly observation: CommentObservationRef
  readonly derivedRoiBoundsLPS: PhysicalBoundsLPS
}

export interface StagedSliceRoiSpatialAnchor {
  readonly kind: "sliceROI"
  readonly plane: MprPlane
  readonly sliceIndex: number
  readonly polygonPixel: readonly Vec2[]
  readonly polygonLPS: readonly Vec3[]
  readonly normalLPS: Vec3
  readonly planeOriginLPS: Vec3
  readonly observation: CommentObservationRef
  readonly derivedRoiBoundsLPS: PhysicalBoundsLPS
}

export type StagedSpatialAnchor =
  | StagedPointSpatialAnchor
  | StagedSliceRoiSpatialAnchor

export interface StudioCitationChain {
  readonly commentId: string | null
  readonly deliveryId: string | null
  readonly grantId: string | null
  readonly runId: string | null
  readonly candidateRef: ArtifactRef | null
  readonly reviewId: string | null
}

export type ReviewValidationPillarStatus = "passed" | "failed" | "missing"

export interface ReviewValidationSummary {
  readonly passed: boolean
  readonly verificationStatus: "complete" | "incomplete" | "stale" | "missing"
  readonly pillars: {
    readonly changeScope: ReviewValidationPillarStatus
    readonly spatialMapping: ReviewValidationPillarStatus
    readonly integrity: ReviewValidationPillarStatus
    readonly boundaryCheck: ReviewValidationPillarStatus
  }
  readonly outOfRoiVoxelCount: number | null
  readonly passedCheckCount: number
  readonly totalCheckCount: number
  readonly checks: readonly {
    readonly checkId: string
    readonly kind: string
    readonly passed: boolean
    readonly message: string
  }[]
  readonly missingPillars: readonly string[]
}

export interface ReviewTargetSegmentSummary {
  readonly segmentId: string
  readonly label: string
  readonly addedVoxels: number
  readonly removedVoxels: number
  readonly netDeltaVoxels: number
  readonly volumeDeltaMm3: number
  readonly volumeDeltaMl: number
  readonly changedSlices: readonly number[]
  readonly changedBboxIjk: readonly [number, number, number, number, number, number] | null
}

export interface StudioCommentThreadItem {
  readonly comment: SpatialCommentRecord
  readonly baselineStatus: CommentTargetBaselineStatus
  readonly sideEffects: {
    readonly dispatchCount: number
    readonly activeGrantCount: number
    readonly modelCallCount: number
    readonly maskWriteCount: number
    readonly replyCount: number
  }
  readonly grants: readonly CommentGrantRecord[]
  readonly deliveries: readonly CommentDeliveryRecord[]
  readonly replies: readonly CommentReplyRecord[]
  readonly linkedRuns: readonly ResearchRunRecord[]
  readonly citationChain: StudioCitationChain
  readonly unreadReplyCount: number
  readonly belongsToActiveVolume: boolean
}

export interface StudioReviewQueueItem {
  readonly review: ReviewRequestRecord
  readonly currentApprovedHead: ArtifactRef | null
  readonly isBaselineStale: boolean
  readonly isCurrentApprovedHead: boolean
  readonly events: readonly ReviewEventRecord[]
  readonly firstChangedSlice: number | null
  readonly changedSlices: readonly number[]
  readonly targetSegments: readonly ReviewTargetSegmentSummary[]
  readonly validationSummary: ReviewValidationSummary
  readonly citationChain: StudioCitationChain
  readonly liveRecompareDiff: HistoryDiffOutput | null
}

export interface SavedReturnViewportSnapshot {
  readonly plane: MprPlane
  readonly sliceIndex: number
  readonly crosshairVoxel: readonly [number, number, number]
  readonly windowWidth: number
  readonly windowLevel: number
  readonly zoom: number
  readonly pan: readonly [number, number]
}

export type ReviewDiffOverlayMode = "candidate" | "baseline" | "diff"

export interface ActiveReviewDiffState {
  readonly reviewId: string
  readonly item: StudioReviewQueueItem
  readonly overlayMode: ReviewDiffOverlayMode
  readonly activeChangedSlice: number | null
  readonly savedReturnView: SavedReturnViewportSnapshot | null
}

export interface ActiveRelocatedAnchorState {
  readonly commentId: string
  readonly anchor: SpatialAnchor
  readonly voxelParityVerified: boolean
  readonly recomputedVoxelSetSha256: string
  readonly baselineStatus: CommentTargetBaselineStatus
  readonly targetPlane: MprPlane
  readonly targetSlice: number
  readonly targetVoxel: readonly [number, number, number]
  readonly savedReturnView: SavedReturnViewportSnapshot | null
}

export interface StudioCommentReviewState {
  readonly workspaceId: string
  readonly projectId: string
  readonly volumeId: string
  readonly loading: boolean
  readonly submitting: boolean
  readonly busyActionKey: string | null
  readonly error: StudioDiagnosticError | null
  readonly feedbackMessage: string | null
  readonly comments: readonly StudioCommentThreadItem[]
  readonly reviews: readonly StudioReviewQueueItem[]
  readonly pendingReviewCount: number
  readonly unreadReplyCount: number
  readonly activeCommentId: string | null
  readonly activeReviewDiff: ActiveReviewDiffState | null
  readonly relocatedAnchor: ActiveRelocatedAnchorState | null
  readonly lastSyncedAt: string | null
}

export interface ReviewDecisionFallbackTarget {
  readonly candidateRef: ArtifactRef
  readonly baseApprovedRef: ArtifactRef | null
  readonly contentHash: string
  readonly validationId: string
  readonly isBaselineStale: boolean
}

export interface StudioCommentReviewControllerOptions {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly projectId: string
  readonly volumeRef: ArtifactRef
  readonly grid: RegularGrid
  readonly onReviewsSynced?: (items: readonly StudioReviewQueueItem[]) => void
  readonly onApprovedHeadAdvanced?: (approvedHead: ArtifactRef) => void
  readonly onReviewResolved?: (
    reviewId: string,
    status: "approved" | "rejected",
  ) => void
  readonly onReviewMarkedStale?: (reviewId: string, reason: string) => void
}

function genKey(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`
  return `${prefix}-${rand}`
}

async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIdx = 0
  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), items.length) },
    async () => {
      while (true) {
        const idx = nextIdx
        nextIdx += 1
        if (idx >= items.length) return
        results[idx] = await worker(items[idx], idx)
      }
    },
  )
  await Promise.all(workers)
  return results
}

function mapVerificationPillarStatus(
  raw: "ok" | "failed" | "missing" | undefined,
): ReviewValidationPillarStatus {
  if (raw === "ok") return "passed"
  if (raw === "failed") return "failed"
  return "missing"
}

export function extractReviewValidationSummary(
  review: ReviewRequestRecord,
): ReviewValidationSummary {
  const checks = review.validationReport.checks.map((c) => ({
    checkId: c.checkId,
    kind: c.kind,
    passed: c.passed,
    message: c.message,
  }))
  const passedCheckCount = checks.filter((c) => c.passed).length
  const totalCheckCount = checks.length

  const evidence = review.verificationEvidence
  if (evidence) {
    const changeScope = mapVerificationPillarStatus(
      evidence.pillars.changeScope?.status,
    )
    const spatialMapping = mapVerificationPillarStatus(
      evidence.pillars.spatialMapping?.status,
    )
    const integrity = mapVerificationPillarStatus(
      evidence.pillars.integrity?.status,
    )
    const boundaryCheck = mapVerificationPillarStatus(
      evidence.pillars.boundaryCheck?.status,
    )
    const missingPillars: string[] = []
    if (changeScope === "missing") missingPillars.push("changeScope")
    if (spatialMapping === "missing") missingPillars.push("spatialMapping")
    if (integrity === "missing") missingPillars.push("integrity")
    if (boundaryCheck === "missing") missingPillars.push("boundaryCheck")

    const outOfRoiRaw = evidence.pillars.boundaryCheck?.outOfRoiVoxelCount
    return {
      passed:
        review.validationReport.passed &&
        changeScope === "passed" &&
        spatialMapping === "passed" &&
        integrity === "passed" &&
        boundaryCheck === "passed",
      verificationStatus:
        evidence.status === "complete"
          ? "complete"
          : evidence.status === "failed"
            ? "incomplete"
            : "incomplete",
      pillars: {
        changeScope,
        spatialMapping,
        integrity,
        boundaryCheck,
      },
      outOfRoiVoxelCount:
        typeof outOfRoiRaw === "number" && Number.isFinite(outOfRoiRaw)
          ? outOfRoiRaw
          : null,
      passedCheckCount,
      totalCheckCount,
      checks,
      missingPillars,
    }
  }

  // Derive 4-pillar summary directly from Core validationReport + diff summary when verificationEvidence is omitted
  const hasSpatialCheck = checks.find((c) => c.kind === "spatial-grid")
  const hasIntegrityCheck = checks.find(
    (c) => c.kind === "asset-integrity" || c.kind === "mask-digest",
  )
  const hasBoundsCheck = checks.find((c) => c.kind === "bounds")

  const changeScope: ReviewValidationPillarStatus =
    review.summary.totalSegmentCount > 0 ? "passed" : "missing"
  const spatialMapping: ReviewValidationPillarStatus = hasSpatialCheck
    ? hasSpatialCheck.passed
      ? "passed"
      : "failed"
    : "missing"
  const integrity: ReviewValidationPillarStatus = hasIntegrityCheck
    ? hasIntegrityCheck.passed
      ? "passed"
      : "failed"
    : "missing"
  const boundaryCheck: ReviewValidationPillarStatus = hasBoundsCheck
    ? hasBoundsCheck.passed
      ? "passed"
      : "failed"
    : "missing"

  const missingPillars: string[] = []
  if (changeScope === "missing") missingPillars.push("changeScope")
  if (spatialMapping === "missing") missingPillars.push("spatialMapping")
  if (integrity === "missing") missingPillars.push("integrity")
  if (boundaryCheck === "missing") missingPillars.push("boundaryCheck")

  return {
    passed: review.validationReport.passed,
    verificationStatus:
      missingPillars.length === 0 && review.validationReport.passed
        ? "complete"
        : "incomplete",
    pillars: {
      changeScope,
      spatialMapping,
      integrity,
      boundaryCheck,
    },
    outOfRoiVoxelCount: null,
    passedCheckCount,
    totalCheckCount,
    checks,
    missingPillars,
  }
}

export function extractChangedSlicesAndFirstSlice(
  review: ReviewRequestRecord,
): {
  readonly changedSlices: readonly number[]
  readonly firstChangedSlice: number | null
  readonly targetSegments: readonly ReviewTargetSegmentSummary[]
} {
  const sliceSet = new Set<number>()
  for (const z of review.summary.changedSlices) {
    sliceSet.add(z)
  }

  const changedSegs = review.perSegmentDiffs.filter((seg) => !seg.unchanged)
  const segListSource =
    changedSegs.length > 0 ? changedSegs : review.perSegmentDiffs
  const targetSegments: ReviewTargetSegmentSummary[] = segListSource.map(
    (seg) => {
      for (const z of seg.changedSlices) {
        sliceSet.add(z)
      }
      return {
        segmentId: seg.segmentId,
        label: seg.label,
        addedVoxels: seg.addedVoxels,
        removedVoxels: seg.removedVoxels,
        netDeltaVoxels: seg.netDeltaVoxels,
        volumeDeltaMm3: seg.volumeDeltaMm3,
        volumeDeltaMl: seg.volumeDeltaMl,
        changedSlices: [...seg.changedSlices].sort((a, b) => a - b),
        changedBboxIjk: seg.changedBboxIjk
          ? ([...seg.changedBboxIjk] as [
              number,
              number,
              number,
              number,
              number,
              number,
            ])
          : null,
      }
    },
  )

  const changedSlices = [...sliceSet].sort((a, b) => a - b)
  const firstChangedSlice =
    changedSlices.length > 0 ? changedSlices[0] : null

  return {
    changedSlices,
    firstChangedSlice,
    targetSegments,
  }
}

export function computeTargetVoxelForReview(
  grid: RegularGrid,
  item: StudioReviewQueueItem,
  sliceOverride?: number | null,
): readonly [number, number, number] {
  const [nx, ny, nz] = grid.dimensionsXYZ
  const targetSlice =
    sliceOverride !== undefined && sliceOverride !== null
      ? Math.max(0, Math.min(nz - 1, Math.trunc(sliceOverride)))
      : item.firstChangedSlice !== null
        ? Math.max(0, Math.min(nz - 1, Math.trunc(item.firstChangedSlice)))
        : Math.floor(nz / 2)

  const firstBbox = item.targetSegments.find((s) => s.changedBboxIjk !== null)
    ?.changedBboxIjk
  if (firstBbox) {
    const cx = Math.max(
      0,
      Math.min(nx - 1, Math.floor((firstBbox[0] + firstBbox[1] - 1) / 2)),
    )
    const cy = Math.max(
      0,
      Math.min(ny - 1, Math.floor((firstBbox[2] + firstBbox[3] - 1) / 2)),
    )
    return [cx, cy, targetSlice]
  }
  return [Math.floor(nx / 2), Math.floor(ny / 2), targetSlice]
}

export function computeTargetVoxelForAnchor(
  grid: RegularGrid,
  anchor: SpatialAnchor,
): {
  readonly plane: MprPlane
  readonly sliceIndex: number
  readonly voxel: readonly [number, number, number]
} {
  const [nx, ny, nz] = grid.dimensionsXYZ
  const clamp = (v: readonly [number, number, number]): [number, number, number] => [
    Math.max(0, Math.min(nx - 1, Math.round(v[0]))),
    Math.max(0, Math.min(ny - 1, Math.round(v[1]))),
    Math.max(0, Math.min(nz - 1, Math.round(v[2]))),
  ]

  if (anchor.kind === "point") {
    const voxel = clamp(anchor.voxelIjk)
    return {
      plane: "axial",
      sliceIndex: voxel[2],
      voxel,
    }
  }

  const [x0, x1, y0, y1, z0, z1] = anchor.bboxIjk
  const plane: MprPlane = anchor.plane ?? "axial"
  const cx = Math.floor((x0 + Math.max(x0, x1 - 1)) / 2)
  const cy = Math.floor((y0 + Math.max(y0, y1 - 1)) / 2)
  const cz = Math.floor((z0 + Math.max(z0, z1 - 1)) / 2)
  const voxel = clamp([cx, cy, cz])
  const sliceIndex =
    anchor.sliceIndex !== undefined
      ? anchor.sliceIndex
      : plane === "axial"
        ? voxel[2]
        : plane === "coronal"
          ? voxel[1]
          : voxel[0]
  return { plane, sliceIndex, voxel }
}

export class StudioCommentReviewController {
  private readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly projectId: string
  readonly volumeRef: ArtifactRef
  readonly grid: RegularGrid
  private readonly onReviewsSynced?: (
    items: readonly StudioReviewQueueItem[],
  ) => void
  private readonly onApprovedHeadAdvanced?: (approvedHead: ArtifactRef) => void
  private readonly onReviewResolved?: (
    reviewId: string,
    status: "approved" | "rejected",
  ) => void
  private readonly onReviewMarkedStale?: (reviewId: string, reason: string) => void

  private state: StudioCommentReviewState
  private readonly listeners = new Set<() => void>()
  private disposed = false
  private fetchGen = 0
  private activeAbort: AbortController | null = null
  private readonly seenReplyIds = new Set<string>()
  private initialSyncCompleted = false
  private readonly liveRecompareByReviewId = new Map<string, HistoryDiffOutput>()
  private isSubmittingComment = false
  private readonly inFlightActions = new Set<string>()
  private readonly inFlightReviewOps = new Set<string>()

  constructor(options: StudioCommentReviewControllerOptions) {
    this.client = options.client
    this.workspaceId = options.workspaceId
    this.projectId = options.projectId
    this.volumeRef = options.volumeRef
    this.grid = options.grid
    this.onReviewsSynced = options.onReviewsSynced
    this.onApprovedHeadAdvanced = options.onApprovedHeadAdvanced
    this.onReviewResolved = options.onReviewResolved
    this.onReviewMarkedStale = options.onReviewMarkedStale

    this.state = {
      workspaceId: options.workspaceId,
      projectId: options.projectId,
      volumeId: options.volumeRef.id,
      loading: false,
      submitting: false,
      busyActionKey: null,
      error: null,
      feedbackMessage: null,
      comments: [],
      reviews: [],
      pendingReviewCount: 0,
      unreadReplyCount: 0,
      activeCommentId: null,
      activeReviewDiff: null,
      relocatedAnchor: null,
      lastSyncedAt: null,
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getState(): StudioCommentReviewState {
    return this.state
  }

  dispose(): void {
    this.disposed = true
    this.fetchGen += 1
    this.activeAbort?.abort()
    this.activeAbort = null
    this.listeners.clear()
  }

  private emit(next: StudioCommentReviewState): void {
    if (this.disposed) return
    this.state = next
    for (const listener of this.listeners) {
      listener()
    }
  }

  private projectClient() {
    return this.client.projects.open(this.projectId, {
      workspaceId: this.workspaceId,
    })
  }

  setActiveCommentId(commentId: string | null): void {
    if (commentId) {
      const target = this.state.comments.find(
        (c) => c.comment.commentId === commentId,
      )
      if (target) {
        for (const r of target.replies) {
          this.seenReplyIds.add(r.replyId)
        }
      }
    }
    const nextComments = this.state.comments.map((c) => {
      const unread = c.replies.filter((r) => !this.seenReplyIds.has(r.replyId)).length
      return unread === c.unreadReplyCount ? c : { ...c, unreadReplyCount: unread }
    })
    const totalUnread = nextComments.reduce((acc, c) => acc + c.unreadReplyCount, 0)
    this.emit({
      ...this.state,
      activeCommentId: commentId,
      comments: nextComments,
      unreadReplyCount: totalUnread,
    })
  }

  clearFeedback(): void {
    if (!this.state.feedbackMessage && !this.state.error) return
    this.emit({
      ...this.state,
      error: null,
      feedbackMessage: null,
    })
  }

  reportClientError(message: string, code = "INVALID_ARGUMENT"): void {
    if (this.disposed) return
    this.emit({
      ...this.state,
      error: {
        code,
        message,
        retryable: false,
      },
      feedbackMessage: null,
    })
  }

  /**
   * Synchronizes comments, deliveries, replies, runs, and review requests from Core.
   * Strictly project-scoped with monotonic generation guard — NEVER mutates user viewport slice!
   */
  async refresh(options?: { readonly silent?: boolean }): Promise<void> {
    if (this.disposed) return
    const gen = ++this.fetchGen
    this.activeAbort?.abort()
    const controller = new AbortController()
    this.activeAbort = controller
    const signal = controller.signal

    if (!options?.silent) {
      this.emit({
        ...this.state,
        loading: true,
        error: null,
      })
    }

    try {
      const pc = this.projectClient()
      const [commentListRes, deliveriesRes, reviewListRes, runsRes] =
        await Promise.all([
          pc.comments.list({ signal }).catch((err: unknown) => {
            if (err instanceof MedicalSpatialApiError && err.httpStatus === 404) {
              return {
                schemaVersion: 1 as const,
                workspaceId: this.workspaceId,
                projectId: this.projectId,
                totalCount: 0,
                items: [],
              }
            }
            throw err
          }),
          pc.comments.listDeliveries({ signal }).catch(() => null),
          pc.reviews.list({ signal }).catch((err: unknown) => {
            if (err instanceof MedicalSpatialApiError && err.httpStatus === 404) {
              return {
                schemaVersion: 1 as const,
                workspaceId: this.workspaceId,
                projectId: this.projectId,
                totalCount: 0,
                items: [],
              }
            }
            throw err
          }),
          pc.runs.list({ signal }).catch(() => null),
        ])

      if (this.disposed || gen !== this.fetchGen || signal.aborted) return

      // Strict project isolation guard (AC3): reject any mismatched project payload
      if (
        commentListRes.projectId !== this.projectId ||
        reviewListRes.projectId !== this.projectId
      ) {
        return
      }

      const inspectedComments = await mapBounded(
        commentListRes.items,
        4,
        async (item) => {
          try {
            return await pc.comments.inspect(item.comment.commentId, {
              includeReplies: true,
              includeGrants: true,
              signal,
            })
          } catch {
            return null
          }
        },
      )

      if (this.disposed || gen !== this.fetchGen || signal.aborted) return

      const inspectedReviews = await mapBounded(
        reviewListRes.items,
        4,
        async (rev) => {
          try {
            return await pc.reviews.inspect(rev.reviewId, {
              includeSliceBreakdown: true,
              signal,
            })
          } catch {
            return null
          }
        },
      )

      if (this.disposed || gen !== this.fetchGen || signal.aborted) return

      const allDeliveries: readonly CommentDeliveryRecord[] = (
        deliveriesRes?.items ?? []
      )
        .filter((d) => d.delivery.projectId === this.projectId)
        .map((d) => d.delivery)

      const allRuns: readonly ResearchRunRecord[] = (runsRes?.items ?? []).filter(
        (r) => r.projectId === this.projectId,
      )

      const deliveriesByCommentId = new Map<string, CommentDeliveryRecord[]>()
      for (const del of allDeliveries) {
        const list = deliveriesByCommentId.get(del.commentId) ?? []
        list.push(del)
        deliveriesByCommentId.set(del.commentId, list)
      }

      // Build review-to-comment/delivery/run correlation indices
      const reviewLinkByReviewId = new Map<
        string,
        {
          readonly commentId: string
          readonly deliveryId: string | null
          readonly grantId: string | null
        }
      >()
      const runByReviewId = new Map<string, ResearchRunRecord>()
      for (const run of allRuns) {
        for (const revId of run.linkedReviewIds) {
          if (!runByReviewId.has(revId)) {
            runByReviewId.set(revId, run)
          }
        }
      }

      const commentItems: StudioCommentThreadItem[] = []
      for (let i = 0; i < commentListRes.items.length; i += 1) {
        const listItem = commentListRes.items[i]
        const inspected = inspectedComments[i]
        const comment = inspected?.comment ?? listItem.comment
        if (comment.projectId !== this.projectId) continue

        const grants = inspected?.grants ?? []
        const replies = inspected?.replies ?? []
        const deliveries = (
          deliveriesByCommentId.get(comment.commentId) ?? []
        ).sort((a, b) => b.createdAt.localeCompare(a.createdAt))

        if (!this.initialSyncCompleted) {
          for (const r of replies) {
            this.seenReplyIds.add(r.replyId)
          }
        }

        const deliveryIds = new Set(deliveries.map((d) => d.deliveryId))
        const replyReviewIds = new Set(
          replies
            .map((r) => r.reviewId)
            .filter((v): v is string => typeof v === "string" && v.length > 0),
        )
        const linkedRuns = allRuns.filter(
          (run) =>
            run.commentId === comment.commentId ||
            (run.deliveryId !== null && deliveryIds.has(run.deliveryId)) ||
            run.linkedReviewIds.some((rid) => replyReviewIds.has(rid)),
        )

        const latestDelivery = deliveries[0] ?? null
        const latestGrant = grants[grants.length - 1] ?? null
        const latestCandidateReply =
          [...replies]
            .reverse()
            .find((r) => r.reviewId !== null || r.candidate !== null) ?? null

        const linkedReviewId =
          latestCandidateReply?.reviewId ??
          latestDelivery?.linkedReviewId ??
          linkedRuns.find((r) => r.linkedReviewIds.length > 0)
            ?.linkedReviewIds[0] ??
          null
        const linkedCandidateRef =
          latestCandidateReply?.candidate ??
          latestDelivery?.linkedCandidate ??
          null
        const linkedRunId =
          linkedRuns[0]?.runId ??
          (linkedReviewId ? runByReviewId.get(linkedReviewId)?.runId ?? null : null)

        if (linkedReviewId) {
          reviewLinkByReviewId.set(linkedReviewId, {
            commentId: comment.commentId,
            deliveryId: latestDelivery?.deliveryId ?? latestGrant?.deliveryId ?? null,
            grantId: latestDelivery?.grantId ?? latestGrant?.grantId ?? null,
          })
        }
        for (const r of replies) {
          if (r.reviewId && !reviewLinkByReviewId.has(r.reviewId)) {
            reviewLinkByReviewId.set(r.reviewId, {
              commentId: comment.commentId,
              deliveryId: r.deliveryId ?? latestDelivery?.deliveryId ?? null,
              grantId: r.grantId ?? latestGrant?.grantId ?? null,
            })
          }
        }

        const unreadCount = replies.filter(
          (r) => !this.seenReplyIds.has(r.replyId),
        ).length

        commentItems.push({
          comment,
          baselineStatus: inspected?.baselineStatus ?? listItem.baselineStatus,
          sideEffects: inspected?.sideEffects ?? listItem.sideEffects,
          grants,
          deliveries,
          replies,
          linkedRuns,
          citationChain: {
            commentId: comment.commentId,
            deliveryId: latestDelivery?.deliveryId ?? latestGrant?.deliveryId ?? null,
            grantId: latestDelivery?.grantId ?? latestGrant?.grantId ?? null,
            runId: linkedRunId,
            candidateRef: linkedCandidateRef,
            reviewId: linkedReviewId,
          },
          unreadReplyCount: unreadCount,
          belongsToActiveVolume: comment.volume.id === this.volumeRef.id,
        })
      }

      // Sort comments newest-first
      commentItems.sort((a, b) =>
        b.comment.createdAt.localeCompare(a.comment.createdAt),
      )

      // Build authoritative Review Queue items STRICTLY from real Core ReviewRequestRecords
      // (No-change replies NEVER appear here!)
      const reviewItems: StudioReviewQueueItem[] = []
      for (let i = 0; i < reviewListRes.items.length; i += 1) {
        const rawRev = reviewListRes.items[i]
        const inspected = inspectedReviews[i]
        const review = inspected?.review ?? rawRev
        if (review.projectId !== this.projectId) continue

        const { changedSlices, firstChangedSlice, targetSegments } =
          extractChangedSlicesAndFirstSlice(review)
        const validationSummary = extractReviewValidationSummary(review)

        const commentLink = reviewLinkByReviewId.get(review.reviewId) ?? null
        const matchedRun =
          runByReviewId.get(review.reviewId) ??
          (commentLink
            ? allRuns.find(
                (r) =>
                  r.commentId === commentLink.commentId ||
                  (commentLink.deliveryId !== null &&
                    r.deliveryId === commentLink.deliveryId),
              ) ?? null
            : null)

        reviewItems.push({
          review,
          currentApprovedHead: inspected?.currentApprovedHead ?? null,
          isBaselineStale: inspected?.isBaselineStale ?? false,
          isCurrentApprovedHead: inspected?.isCurrentApprovedHead ?? false,
          events: inspected?.events ?? [],
          firstChangedSlice,
          changedSlices,
          targetSegments,
          validationSummary,
          citationChain: {
            commentId: commentLink?.commentId ?? matchedRun?.commentId ?? null,
            deliveryId:
              commentLink?.deliveryId ?? matchedRun?.deliveryId ?? null,
            grantId:
              commentLink?.grantId ?? matchedRun?.commentGrantId ?? null,
            runId: matchedRun?.runId ?? null,
            candidateRef: review.candidate,
            reviewId: review.reviewId,
          },
          liveRecompareDiff:
            this.liveRecompareByReviewId.get(review.reviewId) ?? null,
        })
      }

      // Pending reviews first, then newest submittedAt
      reviewItems.sort((a, b) => {
        if (a.review.status === "pending" && b.review.status !== "pending") {
          return -1
        }
        if (a.review.status !== "pending" && b.review.status === "pending") {
          return 1
        }
        return b.review.submittedAt.localeCompare(a.review.submittedAt)
      })

      this.initialSyncCompleted = true

      const pendingReviewCount = reviewItems.filter(
        (r) => r.review.status === "pending",
      ).length
      const unreadReplyCount = commentItems.reduce(
        (acc, c) => acc + c.unreadReplyCount,
        0,
      )

      // Keep activeReviewDiff hydrated with fresh server state without hijacking slice!
      let nextActiveDiff = this.state.activeReviewDiff
      if (nextActiveDiff) {
        const refreshedItem = reviewItems.find(
          (r) => r.review.reviewId === nextActiveDiff!.reviewId,
        )
        if (refreshedItem) {
          nextActiveDiff = {
            ...nextActiveDiff,
            item: refreshedItem,
          }
        }
      }

      if (
        options?.silent &&
        !this.state.loading &&
        this.state.error === null &&
        commentItems.length === 0 &&
        reviewItems.length === 0 &&
        this.state.comments.length === 0 &&
        this.state.reviews.length === 0 &&
        this.state.activeReviewDiff === null
      ) {
        return
      }

      this.emit({
        ...this.state,
        loading: false,
        error: null,
        comments: commentItems,
        reviews: reviewItems,
        pendingReviewCount,
        unreadReplyCount,
        activeReviewDiff: nextActiveDiff,
        lastSyncedAt: new Date().toISOString(),
      })

      this.onReviewsSynced?.(reviewItems)
    } catch (err) {
      if (
        this.disposed ||
        gen !== this.fetchGen ||
        signal.aborted ||
        isAbortError(err)
      ) {
        return
      }
      this.emit({
        ...this.state,
        loading: false,
        error: toStudioDiagnosticError(err, "同步空间评论与审核队列失败。"),
      })
    }
  }

  /**
   * AC1: Explicit 3-action spatial comment submission:
   * - 'note': comment.create ONLY (zero delivery, zero run, zero mask edit)
   * - 'ask': comment.create + comment.send(intent='ask') (read-only observe & reply)
   * - 'edit': comment.create + comment.send(intent='edit') (pinned volume/seg/segmentId/roiBoundsLPS)
   */
  async submitSpatialComment(params: {
    readonly action: CommentIntent
    readonly anchor: StagedSpatialAnchor
    readonly message: string
    readonly targetSegmentation: ArtifactRef | null
    readonly segmentId: string | null
    readonly targetSessionId?: string | null
    readonly note?: string
  }): Promise<{
    readonly comment: SpatialCommentRecord
    readonly delivery: CommentDeliveryRecord | null
    readonly grant: CommentGrantRecord | null
  } | null> {
    if (this.disposed || this.isSubmittingComment || this.state.submitting) {
      return null
    }
    const trimmedMessage = params.message.trim()
    if (!trimmedMessage) {
      this.emit({
        ...this.state,
        error: {
          code: "INVALID_ARGUMENT",
          message: "请输入评论或请求说明。",
          retryable: false,
        },
      })
      return null
    }

    if (params.anchor.kind === "sliceROI") {
      const roiCheck = validateSliceRoiPolygonLPS(params.anchor.polygonLPS)
      if (!roiCheck.ok) {
        this.emit({
          ...this.state,
          error: {
            code: "INVALID_ARGUMENT",
            message: roiCheck.message,
            retryable: false,
          },
        })
        return null
      }
    }

    if (params.action === "edit") {
      if (!params.targetSegmentation || !params.segmentId) {
        this.emit({
          ...this.state,
          error: {
            code: "INVALID_ARGUMENT",
            message: "「请求修改」必须固定目标分割修订与具体分割对象（segmentId）。",
            retryable: false,
          },
        })
        return null
      }
    }

    this.isSubmittingComment = true
    this.emit({
      ...this.state,
      submitting: true,
      error: null,
      feedbackMessage: null,
    })

    try {
      const pc = this.projectClient()
      const anchorInput =
        params.anchor.kind === "point"
          ? {
              kind: "point" as const,
              pointPixel: params.anchor.pointPixel,
              pointLPS: params.anchor.pointLPS,
            }
          : {
              kind: "sliceROI" as const,
              planeOriginLPS: params.anchor.planeOriginLPS,
              normalLPS: params.anchor.normalLPS,
              polygonPixel: [...params.anchor.polygonPixel],
              polygonLPS: [...params.anchor.polygonLPS],
            }

      const created = await pc.comments.create({
        volume: this.volumeRef,
        ...(params.targetSegmentation ? { target: params.targetSegmentation } : {}),
        ...(params.segmentId
          ? { segmentId: params.segmentId, segmentIds: [params.segmentId] }
          : {}),
        frameId: this.grid.spatial.frameId,
        anchor: anchorInput,
        observation: params.anchor.observation,
        message: trimmedMessage,
        idempotencyKey: genKey(`studio-cmt-create-${this.projectId}`),
      })

      if (this.disposed) return null

      let delivery: CommentDeliveryRecord | null = null
      let grant: CommentGrantRecord | null = null

      const trimmedSession = params.targetSessionId?.trim() || null

      if (params.action === "ask") {
        const sent = await pc.comments.send({
          commentId: created.comment.commentId,
          intent: "ask",
          targetSessionId: trimmedSession,
          ...(params.note ? { note: params.note } : {}),
          idempotencyKey: genKey(`studio-cmt-ask-${created.comment.commentId}`),
        })
        delivery = sent.delivery
        grant = sent.grant
      } else if (params.action === "edit") {
        const sent = await pc.comments.send({
          commentId: created.comment.commentId,
          intent: "edit",
          targetSessionId: trimmedSession,
          allowedSegments: [params.segmentId!],
          roi:
            params.anchor.kind === "sliceROI"
              ? {
                  roiBoundsLPS: params.anchor.derivedRoiBoundsLPS,
                  useAnchorRoi: true,
                }
              : {
                  roiBoundsLPS: params.anchor.derivedRoiBoundsLPS,
                },
          ...(params.note ? { note: params.note } : {}),
          idempotencyKey: genKey(`studio-cmt-edit-${created.comment.commentId}`),
        })
        delivery = sent.delivery
        grant = sent.grant
      }

      if (this.disposed) return null

      const feedback =
        params.action === "note"
          ? `已留下空间评论 ${created.comment.commentId}（仅项目讨论：零投递、零运行、零掩膜修改）。`
          : params.action === "ask"
            ? `已发送只读询问 ${created.comment.commentId} → 投递 ${delivery?.deliveryId ?? "—"}（仅允许观察与回复，草稿写入已禁止）。`
            : `已发送限定 ROI 修改请求 ${created.comment.commentId} → 投递 ${delivery?.deliveryId ?? "—"}（固定对象 ${params.segmentId}，批准权归人）。`

      this.emit({
        ...this.state,
        submitting: false,
        activeCommentId: created.comment.commentId,
        feedbackMessage: feedback,
        error: null,
      })

      await this.refresh({ silent: true })

      return {
        comment: created.comment,
        delivery,
        grant,
      }
    } catch (err) {
      if (this.disposed) return null
      this.emit({
        ...this.state,
        submitting: false,
        error: toStudioDiagnosticError(err, "提交空间评论失败。"),
      })
      return null
    } finally {
      this.isSubmittingComment = false
    }
  }

  async replyToComment(params: {
    readonly commentId: string
    readonly message: string
    readonly noChangeNeeded?: boolean
  }): Promise<CommentReplyRecord | null> {
    if (this.disposed) return null
    const trimmed = params.message.trim()
    if (!trimmed) return null
    const busyKey = `reply:${params.commentId}`
    if (this.inFlightActions.has(busyKey)) return null
    this.inFlightActions.add(busyKey)
    this.emit({ ...this.state, busyActionKey: busyKey, error: null })
    try {
      const res = await this.projectClient().comments.reply({
        commentId: params.commentId,
        message: trimmed,
        noChangeNeeded: params.noChangeNeeded ?? false,
        idempotencyKey: genKey(`studio-cmt-reply-${params.commentId}`),
      })
      if (this.disposed) return null
      this.seenReplyIds.add(res.reply.replyId)
      this.emit({
        ...this.state,
        busyActionKey: null,
        feedbackMessage: `已回复评论 ${params.commentId} (${res.reply.replyId})。`,
      })
      await this.refresh({ silent: true })
      return res.reply
    } catch (err) {
      if (this.disposed) return null
      this.emit({
        ...this.state,
        busyActionKey: null,
        error: toStudioDiagnosticError(err, "提交评论回复失败。"),
      })
      return null
    } finally {
      this.inFlightActions.delete(busyKey)
    }
  }

  async reassignDelivery(params: {
    readonly deliveryId: string
    readonly targetSessionId: string | null
    readonly expectedTargetSessionId?: string | null
    readonly reason?: string
  }): Promise<CommentReassignDeliveryOutput | null> {
    if (this.disposed) return null
    const busyKey = `reassign:${params.deliveryId}`
    if (this.inFlightActions.has(busyKey)) return null
    this.inFlightActions.add(busyKey)
    this.emit({ ...this.state, busyActionKey: busyKey, error: null })
    try {
      const res = await this.projectClient().comments.reassignDelivery({
        deliveryId: params.deliveryId,
        targetSessionId: params.targetSessionId,
        ...(params.expectedTargetSessionId !== undefined
          ? { expectedTargetSessionId: params.expectedTargetSessionId }
          : {}),
        ...(params.reason ? { reason: params.reason } : {}),
        idempotencyKey: genKey(`studio-reassign-${params.deliveryId}`),
      })
      if (this.disposed) return null

      let msg: string
      if (res.outcome === "reassigned") {
        msg = `已原子改派投递 ${params.deliveryId} → 会话 ${res.delivery.targetSessionId ?? "未指定"}（原会话 ${res.previousTargetSessionId ?? "无"} 已禁止认领）。`
      } else if (res.outcome === "already_claimed") {
        msg = `投递 ${params.deliveryId} 已被会话 ${res.existingProgress?.claimedBySessionId ?? "—"} 认领，已保留原进度与回执 (${res.existingProgress?.claimOperationId ?? "—"})，未覆盖。`
      } else {
        msg = `投递 ${params.deliveryId} 已完成回复 (${res.existingProgress?.replyId ?? "—"})，保留原回执，未改派。`
      }

      this.emit({
        ...this.state,
        busyActionKey: null,
        feedbackMessage: msg,
      })
      await this.refresh({ silent: true })
      return res
    } catch (err) {
      if (this.disposed) return null
      this.emit({
        ...this.state,
        busyActionKey: null,
        error: toStudioDiagnosticError(err, "改派投递会话失败。"),
      })
      return null
    } finally {
      this.inFlightActions.delete(busyKey)
    }
  }

  async recoverOrRetryDelivery(params: {
    readonly commentId: string
    readonly delivery: CommentDeliveryRecord
    readonly grant: CommentGrantRecord | null
    readonly originalSessionId: string | null
  }): Promise<void> {
    if (this.disposed) return
    const busyKey = `recover:${params.delivery.deliveryId}`
    if (this.inFlightActions.has(busyKey)) return
    this.inFlightActions.add(busyKey)
    this.emit({ ...this.state, busyActionKey: busyKey, error: null })
    try {
      const pc = this.projectClient()
      if (params.delivery.deliveryStatus === "pending") {
        const inspected = await pc.comments.inspectDelivery(
          params.delivery.deliveryId,
        )
        if (this.disposed) return
        if (inspected.delivery.deliveryStatus !== "pending") {
          this.emit({
            ...this.state,
            busyActionKey: null,
            feedbackMessage: `投递 ${params.delivery.deliveryId} 当前状态已更新为 ${inspected.delivery.deliveryStatus}（保留原回执）。`,
          })
          await this.refresh({ silent: true })
          return
        }
        if (
          params.originalSessionId &&
          inspected.delivery.targetSessionId !== params.originalSessionId
        ) {
          await pc.comments.reassignDelivery({
            deliveryId: params.delivery.deliveryId,
            targetSessionId: params.originalSessionId,
            expectedTargetSessionId: inspected.delivery.targetSessionId,
            reason: "恢复投递至原目标会话",
            idempotencyKey: genKey(`studio-recover-${params.delivery.deliveryId}`),
          })
        }
        this.emit({
          ...this.state,
          busyActionKey: null,
          feedbackMessage: `已核验并恢复原会话投递 ${params.delivery.deliveryId}（目标会话：${params.originalSessionId ?? inspected.delivery.targetSessionId ?? "待认领队列"}）。`,
        })
        await this.refresh({ silent: true })
        return
      }

      if (params.delivery.deliveryStatus === "cancelled") {
        // Re-dispatch cleanly with preserved scope
        const intent = params.delivery.intent
        const targetSession =
          params.originalSessionId ?? params.delivery.targetSessionId ?? null
        const sent = await pc.comments.send({
          commentId: params.commentId,
          intent,
          targetSessionId: targetSession,
          ...(intent === "edit" && params.grant
            ? {
                allowedSegments: [...params.grant.allowedSegments],
                roi: params.grant.roiBoundsLPS
                  ? { roiBoundsLPS: params.grant.roiBoundsLPS }
                  : params.grant.roiIjk
                    ? { roiIjk: params.grant.roiIjk }
                    : { useAnchorRoi: true },
              }
            : {}),
          note: `恢复原会话重试（来源投递 ${params.delivery.deliveryId}）`,
          idempotencyKey: genKey(`studio-retry-send-${params.commentId}`),
        })
        if (this.disposed) return
        this.emit({
          ...this.state,
          busyActionKey: null,
          feedbackMessage: `已重新发起投递 ${sent.delivery.deliveryId} → 会话 ${sent.delivery.targetSessionId ?? "待认领"}。`,
        })
        await this.refresh({ silent: true })
        return
      }

      this.emit({
        ...this.state,
        busyActionKey: null,
        feedbackMessage: `投递 ${params.delivery.deliveryId} 状态为 ${params.delivery.deliveryStatus}，保留原进度。`,
      })
    } catch (err) {
      if (this.disposed) return
      this.emit({
        ...this.state,
        busyActionKey: null,
        error: toStudioDiagnosticError(err, "恢复或重试投递失败。"),
      })
    } finally {
      this.inFlightActions.delete(busyKey)
    }
  }

  async cancelDelivery(params: {
    readonly deliveryId: string
    readonly reason?: string
  }): Promise<void> {
    if (this.disposed) return
    const busyKey = `cancel:${params.deliveryId}`
    if (this.inFlightActions.has(busyKey)) return
    this.inFlightActions.add(busyKey)
    this.emit({ ...this.state, busyActionKey: busyKey, error: null })
    try {
      const res = await this.projectClient().comments.cancelDelivery({
        deliveryId: params.deliveryId,
        reason: params.reason ?? "研究人员在 Studio 取消投递",
        idempotencyKey: genKey(`studio-cancel-del-${params.deliveryId}`),
      })
      if (this.disposed) return
      this.emit({
        ...this.state,
        busyActionKey: null,
        feedbackMessage: `已取消投递 ${res.delivery.deliveryId} 并撤销对应授权。`,
      })
      await this.refresh({ silent: true })
    } catch (err) {
      if (this.disposed) return
      this.emit({
        ...this.state,
        busyActionKey: null,
        error: toStudioDiagnosticError(err, "取消投递失败。"),
      })
    } finally {
      this.inFlightActions.delete(busyKey)
    }
  }

  async resolveComment(params: {
    readonly commentId: string
    readonly status: CommentStatus
    readonly resolutionNote?: string
  }): Promise<void> {
    if (this.disposed) return
    const busyKey = `resolve:${params.commentId}`
    if (this.inFlightActions.has(busyKey)) return
    this.inFlightActions.add(busyKey)
    this.emit({ ...this.state, busyActionKey: busyKey, error: null })
    try {
      await this.projectClient().comments.resolve({
        commentId: params.commentId,
        status: params.status,
        ...(params.resolutionNote ? { resolutionNote: params.resolutionNote } : {}),
        idempotencyKey: genKey(`studio-resolve-${params.commentId}`),
      })
      if (this.disposed) return
      this.emit({
        ...this.state,
        busyActionKey: null,
        feedbackMessage:
          params.status === "resolved"
            ? `已标记评论 ${params.commentId} 为已解决。`
            : `已重新打开评论 ${params.commentId}。`,
      })
      await this.refresh({ silent: true })
    } catch (err) {
      if (this.disposed) return
      this.emit({
        ...this.state,
        busyActionKey: null,
        error: toStudioDiagnosticError(err, "更新评论状态失败。"),
      })
    } finally {
      this.inFlightActions.delete(busyKey)
    }
  }

  /**
   * AC3: Relocates a persisted spatial comment via Core `comment.relocate`, verifying
   * exact LPS -> IJK voxel parity (`voxelParityVerified === true`) across refresh & restart.
   */
  async relocateComment(params: {
    readonly commentId: string
    readonly observation?: CommentObservationRef
    readonly currentViewSnapshot: SavedReturnViewportSnapshot
  }): Promise<ActiveRelocatedAnchorState | null> {
    if (this.disposed) return null
    const busyKey = `relocate:${params.commentId}`
    if (this.inFlightActions.has(busyKey)) return null
    this.inFlightActions.add(busyKey)
    this.emit({ ...this.state, busyActionKey: busyKey, error: null })
    try {
      const res = await this.projectClient().comments.relocate({
        commentId: params.commentId,
        ...(params.observation ? { observation: params.observation } : {}),
      })
      if (this.disposed) return null

      const { plane, sliceIndex, voxel } = computeTargetVoxelForAnchor(
        this.grid,
        res.anchor,
      )
      const savedReturnView =
        this.state.relocatedAnchor?.savedReturnView ??
        this.state.activeReviewDiff?.savedReturnView ??
        params.currentViewSnapshot

      const relocated: ActiveRelocatedAnchorState = {
        commentId: res.commentId,
        anchor: res.anchor,
        voxelParityVerified: res.voxelParityVerified,
        recomputedVoxelSetSha256: res.recomputedVoxelSetSha256,
        baselineStatus: res.baselineStatus,
        targetPlane: plane,
        targetSlice: sliceIndex,
        targetVoxel: voxel,
        savedReturnView,
      }

      this.emit({
        ...this.state,
        busyActionKey: null,
        activeCommentId: res.commentId,
        relocatedAnchor: relocated,
        feedbackMessage: `已定位锚点 ${res.commentId} → ${plane} z=${sliceIndex} · 体素 [${voxel.join(", ")}] · 体素一致=${res.voxelParityVerified ? "✓" : "✕"}`,
      })
      return relocated
    } catch (err) {
      if (this.disposed) return null
      this.emit({
        ...this.state,
        busyActionKey: null,
        error: toStudioDiagnosticError(err, "定位空间锚点失败。"),
      })
      return null
    } finally {
      this.inFlightActions.delete(busyKey)
    }
  }

  clearRelocatedAnchor(): SavedReturnViewportSnapshot | null {
    const ret = this.state.relocatedAnchor?.savedReturnView ?? null
    if (!this.state.relocatedAnchor) return null
    this.emit({
      ...this.state,
      relocatedAnchor: null,
    })
    return ret
  }

  /**
   * AC2: Explicitly opens a Review Request diff (from Reply "查看差异" or Review Queue)
   * and returns the authoritative first changed slice + target voxel to jump the viewport,
   * while preserving the user's pre-jump viewport (e.g. slice 22) for "返回原视图".
   */
  async openReviewDiff(params: {
    readonly reviewId: string
    readonly currentViewSnapshot: SavedReturnViewportSnapshot
  }): Promise<{
    readonly item: StudioReviewQueueItem
    readonly firstChangedSlice: number | null
    readonly targetVoxel: readonly [number, number, number]
  } | null> {
    if (this.disposed) return null
    const busyKey = `inspect-review:${params.reviewId}`
    if (this.inFlightActions.has(busyKey)) return null
    this.inFlightActions.add(busyKey)
    this.emit({ ...this.state, busyActionKey: busyKey, error: null })
    try {
      const inspected = await this.projectClient().reviews.inspect(
        params.reviewId,
        { includeSliceBreakdown: true },
      )
      if (this.disposed) return null

      const existing = this.state.reviews.find(
        (r) => r.review.reviewId === params.reviewId,
      )
      const { changedSlices, firstChangedSlice, targetSegments } =
        extractChangedSlicesAndFirstSlice(inspected.review)
      const validationSummary = extractReviewValidationSummary(inspected.review)

      const item: StudioReviewQueueItem = {
        review: inspected.review,
        currentApprovedHead: inspected.currentApprovedHead,
        isBaselineStale: inspected.isBaselineStale,
        isCurrentApprovedHead: inspected.isCurrentApprovedHead,
        events: inspected.events,
        firstChangedSlice,
        changedSlices,
        targetSegments,
        validationSummary,
        citationChain: existing?.citationChain ?? {
          commentId: null,
          deliveryId: null,
          grantId: null,
          runId: null,
          candidateRef: inspected.review.candidate,
          reviewId: inspected.review.reviewId,
        },
        liveRecompareDiff:
          this.liveRecompareByReviewId.get(params.reviewId) ??
          existing?.liveRecompareDiff ??
          null,
      }

      const savedReturnView =
        this.state.activeReviewDiff?.savedReturnView ??
        this.state.relocatedAnchor?.savedReturnView ??
        params.currentViewSnapshot

      const nextReviews = existing
        ? this.state.reviews.map((r) =>
            r.review.reviewId === params.reviewId ? item : r,
          )
        : [item, ...this.state.reviews]

      const nextActiveDiff: ActiveReviewDiffState = {
        reviewId: item.review.reviewId,
        item,
        overlayMode: "diff",
        activeChangedSlice: firstChangedSlice,
        savedReturnView,
      }

      const targetVoxel = computeTargetVoxelForReview(
        this.grid,
        item,
        firstChangedSlice,
      )

      this.emit({
        ...this.state,
        busyActionKey: null,
        reviews: nextReviews,
        pendingReviewCount: nextReviews.filter(
          (r) => r.review.status === "pending",
        ).length,
        activeReviewDiff: nextActiveDiff,
        feedbackMessage: `已打开审核差异 ${item.review.reviewId} → 首处变化第 ${firstChangedSlice !== null ? firstChangedSlice + 1 : "—"} 层 (z=${firstChangedSlice ?? "—"})。`,
      })

      this.onReviewsSynced?.(nextReviews)

      return {
        item,
        firstChangedSlice,
        targetVoxel,
      }
    } catch (err) {
      if (this.disposed) return null
      this.emit({
        ...this.state,
        busyActionKey: null,
        error: toStudioDiagnosticError(err, "加载审核差异失败。"),
      })
      return null
    } finally {
      this.inFlightActions.delete(busyKey)
    }
  }

  setDiffOverlayMode(mode: ReviewDiffOverlayMode): void {
    if (!this.state.activeReviewDiff) return
    this.emit({
      ...this.state,
      activeReviewDiff: {
        ...this.state.activeReviewDiff,
        overlayMode: mode,
      },
    })
  }

  setActiveDiffSlice(sliceIndex: number): void {
    if (!this.state.activeReviewDiff) return
    this.emit({
      ...this.state,
      activeReviewDiff: {
        ...this.state.activeReviewDiff,
        activeChangedSlice: sliceIndex,
      },
    })
  }

  closeReviewDiff(): SavedReturnViewportSnapshot | null {
    const ret = this.state.activeReviewDiff?.savedReturnView ?? null
    if (!this.state.activeReviewDiff) return null
    this.emit({
      ...this.state,
      activeReviewDiff: null,
      feedbackMessage: ret
        ? `已返回原视图（${ret.plane} z=${ret.sliceIndex}）。`
        : "已退出差异核对视图。",
    })
    return ret
  }

  /**
   * AC3: Explicit "重新比较" for stale candidate reviews where approvedHead advanced.
   * Re-inspects live baseline status and computes live history.diff(currentApprovedHead -> candidate).
   * Never swallows history.diff errors; surfaces failures cleanly via state.error.
   */
  async recompareStaleReview(
    reviewId: string,
    options?: {
      readonly preserveError?: boolean
      readonly onError?: (err: unknown) => void
    },
  ): Promise<StudioReviewQueueItem | null> {
    if (this.disposed) return null
    const busyKey = `recompare:${reviewId}`
    if (this.inFlightActions.has(busyKey) || this.inFlightReviewOps.has(reviewId)) {
      return null
    }
    this.inFlightActions.add(busyKey)
    this.inFlightReviewOps.add(reviewId)
    const preservedError = options?.preserveError ? this.state.error : null
    this.emit({
      ...this.state,
      busyActionKey: busyKey,
      error: preservedError,
      feedbackMessage: null,
    })
    try {
      const pc = this.projectClient()
      const inspected = await pc.reviews.inspect(reviewId, {
        includeSliceBreakdown: true,
      })
      if (this.disposed) return null

      let liveDiff: HistoryDiffOutput | null = null
      if (inspected.currentApprovedHead) {
        liveDiff = await pc.history.diff({
          from: inspected.currentApprovedHead,
          to: inspected.review.candidate,
        })
        if (this.disposed) return null
        this.liveRecompareByReviewId.set(reviewId, liveDiff)
      }

      const existing = this.state.reviews.find(
        (r) => r.review.reviewId === reviewId,
      )
      const { changedSlices, firstChangedSlice, targetSegments } =
        extractChangedSlicesAndFirstSlice(inspected.review)
      const validationSummary = extractReviewValidationSummary(inspected.review)

      const updated: StudioReviewQueueItem = {
        review: inspected.review,
        currentApprovedHead: inspected.currentApprovedHead,
        isBaselineStale: inspected.isBaselineStale,
        isCurrentApprovedHead: inspected.isCurrentApprovedHead,
        events: inspected.events,
        firstChangedSlice,
        changedSlices,
        targetSegments,
        validationSummary,
        citationChain: existing?.citationChain ?? {
          commentId: null,
          deliveryId: null,
          grantId: null,
          runId: null,
          candidateRef: inspected.review.candidate,
          reviewId: inspected.review.reviewId,
        },
        liveRecompareDiff: liveDiff,
      }

      const nextReviews = existing
        ? this.state.reviews.map((r) =>
            r.review.reviewId === reviewId ? updated : r,
          )
        : [updated, ...this.state.reviews]

      const nextActiveDiff =
        this.state.activeReviewDiff?.reviewId === reviewId
          ? {
              ...this.state.activeReviewDiff,
              item: updated,
            }
          : this.state.activeReviewDiff

      const diffNotice = liveDiff
        ? `相对最新认可版 ${inspected.currentApprovedHead!.id}@${inspected.currentApprovedHead!.revision}：+${liveDiff.totals.addedVoxels}/-${liveDiff.totals.removedVoxels} 体素。`
        : inspected.isBaselineStale
          ? "基线仍落后于当前认可版本，请基于最新认可版重新开稿并提审。"
          : "当前基线已对齐，可继续裁决。"

      this.emit({
        ...this.state,
        busyActionKey: null,
        error: preservedError,
        reviews: nextReviews,
        pendingReviewCount: nextReviews.filter(
          (r) => r.review.status === "pending",
        ).length,
        activeReviewDiff: nextActiveDiff,
        feedbackMessage: `已完成重新比较 (${reviewId})：${diffNotice}`,
      })

      this.onReviewsSynced?.(nextReviews)
      return updated
    } catch (err) {
      if (this.disposed) return null
      options?.onError?.(err)
      this.emit({
        ...this.state,
        busyActionKey: null,
        feedbackMessage: null,
        error:
          preservedError ??
          toStudioDiagnosticError(err, "重新比较过期候选失败。"),
      })
      return null
    } finally {
      this.inFlightActions.delete(busyKey)
      this.inFlightReviewOps.delete(reviewId)
    }
  }

  async approveReview(
    reviewId: string,
    reason?: string,
    options?: {
      readonly fallbackTarget?: ReviewDecisionFallbackTarget
      readonly onConflict?: (err: MedicalSpatialApiError) => void
      readonly onError?: (err: unknown) => void
    },
  ): Promise<boolean> {
    if (this.disposed) return false
    const item = this.state.reviews.find((r) => r.review.reviewId === reviewId)
    const target = item
      ? {
          candidateRef: item.review.candidate,
          baseApprovedRef: item.review.baseApproved,
          contentHash: item.review.contentHash,
          validationId: item.review.validationId,
          isBaselineStale: item.isBaselineStale,
        }
      : options?.fallbackTarget ?? null
    if (!target) return false
    if (target.isBaselineStale) {
      this.emit({
        ...this.state,
        error: {
          code: "REVISION_CONFLICT",
          message:
            "该候选基于较早基线，禁止盲目直接批准。请先点击「重新比较」核对最新认可版本差异。",
          retryable: false,
        },
      })
      return false
    }

    const busyKey = `approve:${reviewId}`
    if (this.inFlightActions.has(busyKey) || this.inFlightReviewOps.has(reviewId)) {
      return false
    }
    this.inFlightActions.add(busyKey)
    this.inFlightReviewOps.add(reviewId)
    this.emit({ ...this.state, busyActionKey: busyKey, error: null })
    let shouldRecompareAfterConflict = false
    try {
      const res = await this.projectClient().reviews.approve({
        reviewId,
        expectedCandidate: target.candidateRef,
        expectedBaseApproved: target.baseApprovedRef,
        expectedContentHash: target.contentHash,
        validationId: target.validationId,
        explicitSelfReview: true,
        ...(reason ? { reason } : {}),
        idempotencyKey: genKey(`studio-rev-approve-${reviewId}`),
      })
      if (this.disposed) return false
      this.onReviewResolved?.(reviewId, "approved")
      this.onApprovedHeadAdvanced?.(res.approvedHead)
      this.emit({
        ...this.state,
        busyActionKey: null,
        feedbackMessage: `已批准候选修订 ${res.approvedHead.id}@${res.approvedHead.revision}（审核 ${reviewId}）。`,
      })
      await this.refresh({ silent: true })
      return true
    } catch (err) {
      if (this.disposed) return false
      if (
        err instanceof MedicalSpatialApiError &&
        (err.httpStatus === 409 || err.code === "REVISION_CONFLICT")
      ) {
        shouldRecompareAfterConflict = true
        this.emit({
          ...this.state,
          busyActionKey: null,
          feedbackMessage: null,
          error: toStudioDiagnosticError(
            err,
            "认可版本已推进，无法直接批准，请点击「重新比较」。",
          ),
        })
        options?.onConflict?.(err)
        this.onReviewMarkedStale?.(reviewId, err.message)
      } else {
        options?.onError?.(err)
        this.emit({
          ...this.state,
          busyActionKey: null,
          error: toStudioDiagnosticError(err, "批准医学修订失败。"),
        })
      }
      return false
    } finally {
      this.inFlightActions.delete(busyKey)
      this.inFlightReviewOps.delete(reviewId)
      if (shouldRecompareAfterConflict && !this.disposed) {
        await this.recompareStaleReview(reviewId, { preserveError: true })
      }
    }
  }

  async rejectReview(
    reviewId: string,
    reason: string,
    options?: {
      readonly fallbackTarget?: ReviewDecisionFallbackTarget
      readonly onError?: (err: unknown) => void
    },
  ): Promise<boolean> {
    if (this.disposed) return false
    const item = this.state.reviews.find((r) => r.review.reviewId === reviewId)
    const target = item
      ? {
          candidateRef: item.review.candidate,
          baseApprovedRef: item.review.baseApproved,
          contentHash: item.review.contentHash,
          validationId: item.review.validationId,
          isBaselineStale: item.isBaselineStale,
        }
      : options?.fallbackTarget ?? null
    if (!target) return false
    const trimmed = reason.trim() || "研究人员在审核队列拒绝该候选修订"
    const busyKey = `reject:${reviewId}`
    if (this.inFlightActions.has(busyKey) || this.inFlightReviewOps.has(reviewId)) {
      return false
    }
    this.inFlightActions.add(busyKey)
    this.inFlightReviewOps.add(reviewId)
    this.emit({ ...this.state, busyActionKey: busyKey, error: null })
    try {
      await this.projectClient().reviews.reject({
        reviewId,
        reason: trimmed,
        expectedCandidate: target.candidateRef,
        expectedContentHash: target.contentHash,
        idempotencyKey: genKey(`studio-rev-reject-${reviewId}`),
      })
      if (this.disposed) return false
      this.onReviewResolved?.(reviewId, "rejected")
      this.emit({
        ...this.state,
        busyActionKey: null,
        feedbackMessage: `已拒绝候选修订 ${target.candidateRef.id}@${target.candidateRef.revision}（审核 ${reviewId}）。`,
      })
      await this.refresh({ silent: true })
      return true
    } catch (err) {
      if (this.disposed) return false
      options?.onError?.(err)
      this.emit({
        ...this.state,
        busyActionKey: null,
        error: toStudioDiagnosticError(err, "拒绝医学修订失败。"),
      })
      return false
    } finally {
      this.inFlightActions.delete(busyKey)
      this.inFlightReviewOps.delete(reviewId)
    }
  }

  async adoptReviewToDraft(reviewId: string): Promise<ArtifactRef | null> {
    if (this.disposed) return null
    const busyKey = `adopt:${reviewId}`
    if (this.inFlightActions.has(busyKey) || this.inFlightReviewOps.has(reviewId)) {
      return null
    }
    this.inFlightActions.add(busyKey)
    this.inFlightReviewOps.add(reviewId)
    this.emit({ ...this.state, busyActionKey: busyKey, error: null })
    try {
      const res = await this.projectClient().reviews.adoptToDraft({
        reviewId,
        note: `基于最新基线重新开稿并采纳来源审核 ${reviewId}`,
        idempotencyKey: genKey(`studio-adopt-${reviewId}`),
      })
      if (this.disposed) return null
      this.emit({
        ...this.state,
        busyActionKey: null,
        feedbackMessage: `已基于最新基线 ${res.base.id}@${res.base.revision} 开立新草稿 ${res.draft.draftId}。`,
      })
      await this.refresh({ silent: true })
      return res.head
    } catch (err) {
      if (this.disposed) return null
      this.emit({
        ...this.state,
        busyActionKey: null,
        error: toStudioDiagnosticError(err, "基于最新基线另开草稿失败。"),
      })
      return null
    } finally {
      this.inFlightActions.delete(busyKey)
      this.inFlightReviewOps.delete(reviewId)
    }
  }
}
