import { existsSync } from "node:fs"
import {
  type ArtifactRef,
  ArtifactRefSchema,
  type AuthPrincipal,
  type CommentGrantRecord,
  type ErrorCode,
  NiftiSegmentationPayloadSchema,
  type RecomputeComparisonStatus,
  type ReplayMissingEvidenceReason,
  type ResearchRunArchiveStepRecord,
  type ResearchRunBudget,
  ResearchRunBudgetSchema,
  type ResearchRunEventRecord,
  type ResearchRunInputRevision,
  ResearchRunInputRevisionInputSchema,
  ResearchRunInputRevisionSchema,
  type ResearchRunManifestPayload,
  ResearchRunManifestPayloadSchema,
  ResearchRunObservationRefSchema,
  type ResearchRunRecomputeMetricDiff,
  ResearchRunRecomputeMetricDiffSchema,
  type ResearchRunRecomputeStepComparison,
  ResearchRunRecomputeStepComparisonSchema,
  type ResearchRunRecord,
  type ResearchRunReplayArtifactItem,
  ResearchRunReplayArtifactItemSchema,
  type ResearchRunReplayEvidenceItem,
  ResearchRunReplayEvidenceItemSchema,
  type ReviewRequestRecord,
  type RevisionRecord,
  type RunArchiveInput,
  RunArchiveInputSchema,
  type RunArchiveOutput,
  RunArchiveOutputSchema,
  type RunCancelInput,
  RunCancelInputSchema,
  type RunCancelOutput,
  RunCancelOutputSchema,
  type RunCompleteInput,
  RunCompleteInputSchema,
  type RunCompleteOutput,
  RunCompleteOutputSchema,
  type RunCreateInput,
  RunCreateInputSchema,
  type RunCreateOutput,
  RunCreateOutputSchema,
  type RunInspectInput,
  RunInspectInputSchema,
  type RunInspectOutput,
  RunInspectOutputSchema,
  type RunListEventsInput,
  RunListEventsInputSchema,
  type RunListEventsOutput,
  RunListEventsOutputSchema,
  type RunListInput,
  RunListInputSchema,
  type RunListOutput,
  RunListOutputSchema,
  type RunRecomputeInput,
  RunRecomputeInputSchema,
  type RunRecomputeOutput,
  RunRecomputeOutputSchema,
  type RunRecordStepInput,
  RunRecordStepInputSchema,
  type RunRecordStepOutput,
  RunRecordStepOutputSchema,
  type RunReplayInput,
  RunReplayInputSchema,
  type RunReplayOutput,
  RunReplayOutputSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SafeIdSchema,
  SegmentationPayloadSchema,
  hasPrincipalPermission,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import { sha256CanonicalJson } from "./canonical.js"
import { CoreStoreError } from "./errors.js"
import type { OperationRegistry } from "./operation-registry.js"
import {
  assertAssetSegmentsAuthorizedForPrincipal,
  assertReviewSegmentsAuthorizedForPrincipal,
  assertRevisionSegmentsAuthorizedForPrincipal,
  assertSegmentsAllowedForPrincipal,
  getPrincipalAllowedSegments,
} from "./segment-scope.js"
import { CORE_ENGINE_VERSION, type WorkspaceStore } from "./store.js"
import { hashFileStreamingSync } from "./uploads.js"

export function resolveEffectivePrincipalForGrant(params: {
  readonly principal: AuthPrincipal
  readonly grant: CommentGrantRecord | null
  readonly actionVerb: string
}): AuthPrincipal {
  const { principal, grant, actionVerb } = params
  const principalAllowed = getPrincipalAllowedSegments(principal)
  const grantAllowed =
    grant && grant.allowedSegments.length > 0 ? grant.allowedSegments : null

  if (principalAllowed === null && grantAllowed === null) {
    return principal
  }
  if (principalAllowed === null && grantAllowed !== null) {
    return {
      ...principal,
      allowedSegments: [...grantAllowed],
    }
  }
  if (principalAllowed !== null && grantAllowed === null) {
    return principal
  }

  // Both principal and bound comment grant restrict segments: enforce strict intersection (fail closed if empty).
  const grantSet = new Set(grantAllowed!)
  const intersected = principalAllowed!.filter((segId) => grantSet.has(segId))
  if (intersected.length === 0) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Principal "${principal.actorId}" has no overlapping segment scope with comment grant "${grant!.grantId}" to ${actionVerb}.`,
      {
        details: {
          reason: "SEGMENT_NOT_AUTHORIZED",
          grantId: grant!.grantId,
          allowedSegments: [],
        },
      },
    )
  }
  return {
    ...principal,
    allowedSegments: intersected,
  }
}

function extractSegmentationSegmentIds(rev: RevisionRecord): string[] | null {
  if (rev.kind !== "segmentation") return null
  const parsed = SegmentationPayloadSchema.safeParse(rev.payload)
  if (parsed.success) return parsed.data.segments.map((s) => s.segmentId)
  const parsedNifti = NiftiSegmentationPayloadSchema.safeParse(rev.payload)
  if (parsedNifti.success) return parsedNifti.data.segments.map((s) => s.segmentId)
  return null
}

function assertArtifactRefAuthorizedForRun(params: {
  readonly principal: AuthPrincipal
  readonly basePrincipal?: AuthPrincipal
  readonly boundGrant?: CommentGrantRecord | null
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly artifact: ArtifactRef
  readonly requireExists: boolean
  readonly actionVerb: string
}): void {
  const {
    principal,
    basePrincipal,
    boundGrant,
    store,
    projectId,
    artifact,
    requireExists,
    actionVerb,
  } = params
  const rev = store.getRevision(artifact)
  if (!rev) {
    if (requireExists) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Artifact revision ${artifact.id}@${artifact.revision} does not exist.`,
        {
          details: {
            reason: "ARTIFACT_NOT_FOUND",
            artifactId: artifact.id,
            revision: artifact.revision,
          },
        },
      )
    }
    return
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Artifact ${artifact.id}@${artifact.revision} does not belong to project "${projectId}".`,
      {
        details: {
          reason: "CROSS_PROJECT_ARTIFACT",
          artifactId: artifact.id,
          revision: artifact.revision,
          projectId,
        },
      },
    )
  }
  // Multi-segment target container bound to an active commentGrant:
  // When a grant scopes allowedSegments (e.g. ["seg-tumor"]) inside a multi-segment target container
  // (e.g. ["seg-liver", "seg-tumor"]), allow referencing the grant's pinned target container as long as
  // basePrincipal is not restricted out of it and the container includes at least one grant-authorized segment.
  if (rev.kind === "segmentation" && boundGrant?.target?.id === rev.id) {
    if (basePrincipal && getPrincipalAllowedSegments(basePrincipal) !== null) {
      assertRevisionSegmentsAuthorizedForPrincipal({
        principal: basePrincipal,
        store,
        rev,
        actionVerb,
      })
    }
    const effectiveAllowed = getPrincipalAllowedSegments(principal)
    if (effectiveAllowed !== null) {
      const segIds = extractSegmentationSegmentIds(rev)
      if (!segIds || !segIds.some((id) => effectiveAllowed.includes(id))) {
        assertRevisionSegmentsAuthorizedForPrincipal({
          principal,
          store,
          rev,
          actionVerb,
        })
      }
    }
    return
  }
  assertRevisionSegmentsAuthorizedForPrincipal({
    principal,
    store,
    rev,
    actionVerb,
  })
}

function assertReviewAuthorizedForRun(params: {
  readonly principal: AuthPrincipal
  readonly basePrincipal?: AuthPrincipal
  readonly boundGrant?: CommentGrantRecord | null
  readonly store: WorkspaceStore
  readonly review: ReviewRequestRecord
  readonly actionVerb: string
}): void {
  const { principal, basePrincipal, boundGrant, store, review, actionVerb } =
    params
  if (boundGrant?.target?.id === review.candidate.id) {
    if (basePrincipal && getPrincipalAllowedSegments(basePrincipal) !== null) {
      assertReviewSegmentsAuthorizedForPrincipal({
        principal: basePrincipal,
        store,
        review,
        actionVerb,
      })
    }
    const effectiveAllowed = getPrincipalAllowedSegments(principal)
    if (effectiveAllowed !== null) {
      const changedSegIds = review.perSegmentDiffs
        .filter((d) => !d.unchanged)
        .map((d) => d.segmentId)
      if (changedSegIds.length > 0) {
        assertSegmentsAllowedForPrincipal(principal, changedSegIds, actionVerb)
      } else {
        const candRev = store.getRevision(review.candidate)
        const candSegIds = candRev ? extractSegmentationSegmentIds(candRev) : null
        if (
          !candSegIds ||
          !candSegIds.some((id) => effectiveAllowed.includes(id))
        ) {
          assertReviewSegmentsAuthorizedForPrincipal({
            principal,
            store,
            review,
            actionVerb,
          })
        }
      }
    }
    return
  }
  assertReviewSegmentsAuthorizedForPrincipal({
    principal,
    store,
    review,
    actionVerb,
  })
}

export function assertRunEventAuthorizedForPrincipal(params: {
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly event: ResearchRunEventRecord
  readonly actionVerb?: string
  readonly boundGrant?: CommentGrantRecord | null
}): void {
  const { principal, store, projectId, event } = params
  const actionVerb = params.actionVerb ?? "read run event for"

  if (event.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Run event "${event.eventId}" does not belong to project "${projectId}".`,
      {
        details: {
          reason: "CROSS_PROJECT_RUN",
          runId: event.runId,
          projectId,
        },
      },
    )
  }

  let grant: CommentGrantRecord | null = params.boundGrant ?? null
  if (params.boundGrant === undefined) {
    const grantId =
      (typeof principal.commentGrantId === "string" &&
      principal.commentGrantId.trim().length > 0
        ? principal.commentGrantId.trim()
        : null) ??
      store.getResearchRun(event.runId)?.commentGrantId ??
      null
    grant = grantId ? store.getCommentGrant(grantId) : null
  }

  const effectivePrincipal = resolveEffectivePrincipalForGrant({
    principal,
    grant,
    actionVerb,
  })
  if (getPrincipalAllowedSegments(effectivePrincipal) === null) return

  for (const ref of event.inputs) {
    assertArtifactRefAuthorizedForRun({
      principal: effectivePrincipal,
      basePrincipal: principal,
      boundGrant: grant,
      store,
      projectId,
      artifact: ref,
      requireExists: false,
      actionVerb,
    })
  }
  for (const ref of event.outputs) {
    assertArtifactRefAuthorizedForRun({
      principal: effectivePrincipal,
      basePrincipal: principal,
      boundGrant: grant,
      store,
      projectId,
      artifact: ref,
      requireExists: false,
      actionVerb,
    })
  }
  if (event.reviewId) {
    const review = store.getReviewRequest(event.reviewId)
    if (review) {
      if (review.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Review "${event.reviewId}" does not belong to project "${projectId}".`,
          {
            details: {
              reason: "CROSS_PROJECT_REVIEW",
              reviewId: event.reviewId,
              projectId,
            },
          },
        )
      }
      assertReviewAuthorizedForRun({
        principal: effectivePrincipal,
        basePrincipal: principal,
        boundGrant: grant,
        store,
        review,
        actionVerb,
      })
    }
  }
  if (event.observationRef?.imageAssetId) {
    assertAssetSegmentsAuthorizedForPrincipal({
      principal: effectivePrincipal,
      store,
      assetId: event.observationRef.imageAssetId,
      actionVerb,
    })
  }
  if (event.observationRef?.companionImageAssetIds) {
    for (const compAssetId of event.observationRef.companionImageAssetIds) {
      assertAssetSegmentsAuthorizedForPrincipal({
        principal: effectivePrincipal,
        store,
        assetId: compAssetId,
        actionVerb,
      })
    }
  }
}

export function assertRunAuthorizedForPrincipal(params: {
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly run: ResearchRunRecord
  readonly actionVerb: string
}): void {
  const { principal, store, projectId, run, actionVerb } = params

  if (run.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Research run "${run.runId}" does not belong to project "${projectId}".`,
      {
        details: {
          reason: "CROSS_PROJECT_RUN",
          runId: run.runId,
          projectId,
        },
      },
    )
  }

  let boundGrant: CommentGrantRecord | null = null
  if (
    typeof principal.commentGrantId === "string" &&
    principal.commentGrantId.trim().length > 0
  ) {
    const grantId = principal.commentGrantId.trim()
    const grant = store.getCommentGrant(grantId)
    if (!grant || grant.status !== "active") {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Comment grant "${grantId}" is inactive or missing.`,
        {
          details: {
            reason: "COMMENT_GRANT_INACTIVE",
            grantId,
            runId: run.runId,
          },
        },
      )
    }
    if (grant.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Comment grant "${grantId}" does not belong to project "${projectId}".`,
        {
          details: {
            reason: "CROSS_PROJECT_GRANT",
            grantId,
            projectId,
          },
        },
      )
    }
    if (run.commentGrantId !== grant.grantId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal bound to comment grant "${grantId}" is not authorized to ${actionVerb} research run "${run.runId}".`,
        {
          details: {
            reason: "COMMENT_GRANT_MISMATCH",
            grantId,
            runId: run.runId,
            runCommentGrantId: run.commentGrantId,
          },
        },
      )
    }
    boundGrant = grant
  } else if (run.commentGrantId) {
    boundGrant = store.getCommentGrant(run.commentGrantId)
  }

  const effectivePrincipal = resolveEffectivePrincipalForGrant({
    principal,
    grant: boundGrant,
    actionVerb,
  })

  if (getPrincipalAllowedSegments(effectivePrincipal) !== null) {
    for (const pinned of run.inputRevisions) {
      if (pinned.segmentIds.length > 0) {
        assertSegmentsAllowedForPrincipal(
          effectivePrincipal,
          pinned.segmentIds,
          actionVerb,
        )
      }
      assertArtifactRefAuthorizedForRun({
        principal: effectivePrincipal,
        basePrincipal: principal,
        boundGrant,
        store,
        projectId,
        artifact: pinned.artifact,
        requireExists: false,
        actionVerb,
      })
    }

    if (run.commentId) {
      const comment = store.getComment(run.commentId)
      if (comment && comment.segmentIds.length > 0) {
        assertSegmentsAllowedForPrincipal(
          effectivePrincipal,
          comment.segmentIds,
          actionVerb,
        )
      }
    }

    for (const reviewId of run.linkedReviewIds) {
      const review = store.getReviewRequest(reviewId)
      if (review) {
        assertReviewAuthorizedForRun({
          principal: effectivePrincipal,
          basePrincipal: principal,
          boundGrant,
          store,
          review,
          actionVerb,
        })
      }
    }

    const events = store.listResearchRunEvents(run.runId, {
      afterSeq: 0,
      limit: 10_000,
    })
    for (const evt of events) {
      assertRunEventAuthorizedForPrincipal({
        principal,
        store,
        projectId,
        event: evt,
        actionVerb,
        boundGrant,
      })
    }
  }
}

function resolveCommentBindingForCreate(params: {
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly rawCommentId?: unknown
  readonly rawDeliveryId?: unknown
  readonly rawCommentGrantId?: unknown
  readonly requireExists: boolean
  readonly rejectTerminalDelivery: boolean
}): {
  readonly commentId: string | null
  readonly deliveryId: string | null
  readonly commentGrantId: string | null
  readonly grant: CommentGrantRecord | null
  readonly effectivePrincipal: AuthPrincipal
} {
  const { principal, store, projectId, requireExists, rejectTerminalDelivery } =
    params

  const parsedCommentId =
    typeof params.rawCommentId === "string" && params.rawCommentId.trim()
      ? SafeIdSchema.safeParse(params.rawCommentId.trim())
      : null
  const parsedDeliveryId =
    typeof params.rawDeliveryId === "string" && params.rawDeliveryId.trim()
      ? SafeIdSchema.safeParse(params.rawDeliveryId.trim())
      : null
  const parsedGrantId =
    typeof params.rawCommentGrantId === "string" &&
    params.rawCommentGrantId.trim()
      ? SafeIdSchema.safeParse(params.rawCommentGrantId.trim())
      : null

  let commentId = parsedCommentId?.success ? parsedCommentId.data : null
  let deliveryId = parsedDeliveryId?.success ? parsedDeliveryId.data : null
  let grantId = parsedGrantId?.success ? parsedGrantId.data : null

  const principalGrantId =
    typeof principal.commentGrantId === "string" &&
    principal.commentGrantId.trim().length > 0
      ? principal.commentGrantId.trim()
      : null

  if (principalGrantId) {
    if (grantId && grantId !== principalGrantId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Run commentGrantId "${grantId}" does not match principal grant "${principalGrantId}".`,
        {
          details: {
            reason: "COMMENT_GRANT_MISMATCH",
            grantId,
            principalGrantId,
          },
        },
      )
    }
    grantId = principalGrantId
  }

  let grant: CommentGrantRecord | null = null
  if (grantId) {
    grant = store.getCommentGrant(grantId)
    if (!grant) {
      if (requireExists || principalGrantId) {
        throw new CoreStoreError(
          principalGrantId ? "PERMISSION_DENIED" : "RESOURCE_NOT_FOUND",
          `Comment grant "${grantId}" does not exist.`,
          { details: { reason: "COMMENT_GRANT_NOT_FOUND", grantId } },
        )
      }
    } else {
      if (grant.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Comment grant "${grantId}" does not belong to project "${projectId}".`,
          { details: { reason: "CROSS_PROJECT_GRANT", grantId, projectId } },
        )
      }
      if (principalGrantId && grant.status !== "active") {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Comment grant "${grantId}" is inactive (status="${grant.status}").`,
          {
            details: {
              reason: "COMMENT_GRANT_INACTIVE",
              grantId,
              status: grant.status,
            },
          },
        )
      }
    }
  }

  if (deliveryId) {
    const byDelivery = store.getCommentGrantByDeliveryId(deliveryId)
    if (!byDelivery) {
      if (requireExists) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Comment delivery "${deliveryId}" does not exist.`,
          { details: { reason: "DELIVERY_NOT_FOUND", deliveryId } },
        )
      }
    } else {
      if (byDelivery.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Comment delivery "${deliveryId}" does not belong to project "${projectId}".`,
          {
            details: {
              reason: "CROSS_PROJECT_DELIVERY",
              deliveryId,
              projectId,
            },
          },
        )
      }
      if (grant && grant.grantId !== byDelivery.grantId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Delivery "${deliveryId}" belongs to grant "${byDelivery.grantId}", not "${grant.grantId}".`,
          {
            details: {
              reason: "COMMENT_GRANT_MISMATCH",
              deliveryId,
              grantId: grant.grantId,
              deliveryGrantId: byDelivery.grantId,
            },
          },
        )
      }
      if (principalGrantId && byDelivery.grantId !== principalGrantId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Delivery "${deliveryId}" does not belong to principal grant "${principalGrantId}".`,
          {
            details: {
              reason: "COMMENT_GRANT_MISMATCH",
              deliveryId,
              principalGrantId,
            },
          },
        )
      }
      grant = byDelivery
      grantId = byDelivery.grantId
    }
  }

  if (grant) {
    if (deliveryId && deliveryId !== grant.deliveryId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Delivery "${deliveryId}" does not match grant "${grant.grantId}" delivery "${grant.deliveryId}".`,
        {
          details: {
            reason: "COMMENT_GRANT_MISMATCH",
            deliveryId,
            grantId: grant.grantId,
          },
        },
      )
    }
    if (commentId && commentId !== grant.commentId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Comment "${commentId}" does not match grant "${grant.grantId}" comment "${grant.commentId}".`,
        {
          details: {
            reason: "COMMENT_GRANT_MISMATCH",
            commentId,
            grantId: grant.grantId,
          },
        },
      )
    }
    if (
      rejectTerminalDelivery &&
      (grant.deliveryStatus === "cancelled" || grant.status === "revoked")
    ) {
      throw new CoreStoreError(
        "REVISION_CONFLICT",
        `Comment delivery "${grant.deliveryId}" has been cancelled and cannot bind a new research run.`,
        {
          details: {
            reason: "DELIVERY_CANCELLED",
            deliveryId: grant.deliveryId,
            grantId: grant.grantId,
            deliveryStatus: grant.deliveryStatus,
            cancelledAt: grant.cancelledAt ?? null,
          },
        },
      )
    }
    if (rejectTerminalDelivery && grant.deliveryStatus === "replied") {
      throw new CoreStoreError(
        "REVISION_CONFLICT",
        `Comment delivery "${grant.deliveryId}" has already been replied to and cannot bind a new research run.`,
        {
          details: {
            reason: "DELIVERY_ALREADY_REPLIED",
            deliveryId: grant.deliveryId,
            grantId: grant.grantId,
            deliveryStatus: grant.deliveryStatus,
            replyId: grant.replyId ?? null,
            repliedAt: grant.repliedAt ?? null,
          },
        },
      )
    }
    deliveryId = grant.deliveryId
    commentId = grant.commentId
  }

  const effectivePrincipal = resolveEffectivePrincipalForGrant({
    principal,
    grant,
    actionVerb: "bind run to",
  })

  if (commentId) {
    const comment = store.getComment(commentId)
    if (!comment) {
      if (requireExists) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Spatial comment "${commentId}" does not exist.`,
          { details: { reason: "COMMENT_NOT_FOUND", commentId } },
        )
      }
    } else {
      if (comment.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Spatial comment "${commentId}" does not belong to project "${projectId}".`,
          { details: { reason: "CROSS_PROJECT_COMMENT", commentId, projectId } },
        )
      }
      if (comment.segmentIds.length > 0) {
        assertSegmentsAllowedForPrincipal(
          effectivePrincipal,
          comment.segmentIds,
          "bind run to",
        )
      }
    }
  }

  return {
    commentId,
    deliveryId,
    commentGrantId: grantId,
    grant,
    effectivePrincipal,
  }
}

function assertRunIdAuthorizedInAuthHook(params: {
  readonly principal: AuthPrincipal
  readonly workspaceId: string
  readonly projectId: string | undefined
  readonly rawInput: unknown
  readonly resolveStore: (workspaceId: string) => WorkspaceStore
  readonly actionVerb: string
}): ResearchRunRecord | null {
  if (!params.projectId) return null
  if (params.rawInput === null || typeof params.rawInput !== "object") {
    return null
  }
  const rawRunId = (params.rawInput as { runId?: unknown }).runId
  if (typeof rawRunId !== "string" || !rawRunId.trim()) return null
  const parsedId = SafeIdSchema.safeParse(rawRunId.trim())
  if (!parsedId.success) return null

  const store = params.resolveStore(params.workspaceId)
  const run = store.getResearchRun(parsedId.data)
  if (!run) return null

  assertRunAuthorizedForPrincipal({
    principal: params.principal,
    store,
    projectId: params.projectId,
    run,
    actionVerb: params.actionVerb,
  })
  return run
}

export function registerBuiltinRunOperations(
  registry: OperationRegistry,
): OperationRegistry {
  // 1. run.create
  registry.register<RunCreateInput, RunCreateOutput>({
    id: "run.create",
    version: "1.0.0",
    description:
      "Creates a Research Run pinned to the project, authenticated initiator, immutable input revisions, optional spatial comment/delivery/grant, and explicit execution budget.",
    inputSchema: RunCreateInputSchema,
    outputSchema: RunCreateOutputSchema,
    mode: "sync",
    effect: "project-write",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_WRITE],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (!projectId) return
      if (rawInput === null || typeof rawInput !== "object") return
      const store = resolveStore(workspaceId)
      const raw = rawInput as {
        runId?: unknown
        inputRevisions?: unknown
        commentId?: unknown
        deliveryId?: unknown
        commentGrantId?: unknown
      }

      // B2: Check existing runId ownership (projectId, commentGrantId, segment scope) strictly BEFORE Step 2 idempotency
      let existingRun: ResearchRunRecord | null = null
      if (typeof raw.runId === "string" && raw.runId.trim().length > 0) {
        const parsedRunId = SafeIdSchema.safeParse(raw.runId.trim())
        if (parsedRunId.success) {
          existingRun = store.getResearchRun(parsedRunId.data)
          if (existingRun) {
            assertRunAuthorizedForPrincipal({
              principal,
              store,
              projectId,
              run: existingRun,
              actionVerb: "create",
            })
          }
        }
      }

      const commentBinding = resolveCommentBindingForCreate({
        principal,
        store,
        projectId,
        rawCommentId: raw.commentId,
        rawDeliveryId: raw.deliveryId,
        rawCommentGrantId: raw.commentGrantId,
        requireExists: false,
        rejectTerminalDelivery: false,
      })

      if (
        existingRun &&
        commentBinding.commentGrantId !== null &&
        existingRun.commentGrantId !== commentBinding.commentGrantId
      ) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Run "${existingRun.runId}" is bound to comment grant "${existingRun.commentGrantId ?? "none"}", not "${commentBinding.commentGrantId}".`,
          {
            details: {
              reason: "COMMENT_GRANT_MISMATCH",
              runId: existingRun.runId,
              grantId: commentBinding.commentGrantId,
              runCommentGrantId: existingRun.commentGrantId,
            },
          },
        )
      }

      // B1: Enforce strict intersection of principal.allowedSegments and bound commentGrant.allowedSegments
      const effectivePrincipal = commentBinding.effectivePrincipal
      if (Array.isArray(raw.inputRevisions)) {
        for (const item of raw.inputRevisions) {
          const parsed = ResearchRunInputRevisionInputSchema.safeParse(item)
          if (!parsed.success) continue
          if (parsed.data.segmentIds && parsed.data.segmentIds.length > 0) {
            assertSegmentsAllowedForPrincipal(
              effectivePrincipal,
              parsed.data.segmentIds,
              "pin input revision for",
            )
          }
          assertArtifactRefAuthorizedForRun({
            principal: effectivePrincipal,
            basePrincipal: principal,
            boundGrant: commentBinding.grant,
            store,
            projectId,
            artifact: parsed.data.artifact,
            requireExists: false,
            actionVerb: "pin input revision for",
          })
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "run.create" requires projectId and idempotencyKey.',
        )
      }

      if (!ctx.store.getProject(ctx.projectId)) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Project "${ctx.projectId}" does not exist.`,
          { details: { projectId: ctx.projectId } },
        )
      }

      if (input.runId) {
        const existingRun = ctx.store.getResearchRun(input.runId)
        if (existingRun) {
          assertRunAuthorizedForPrincipal({
            principal: ctx.principal,
            store: ctx.store,
            projectId: ctx.projectId,
            run: existingRun,
            actionVerb: "create",
          })
        }
      }

      const commentBinding = resolveCommentBindingForCreate({
        principal: ctx.principal,
        store: ctx.store,
        projectId: ctx.projectId,
        rawCommentId: input.commentId,
        rawDeliveryId: input.deliveryId,
        rawCommentGrantId: input.commentGrantId,
        requireExists: true,
        rejectTerminalDelivery: true,
      })

      const effectivePrincipal = commentBinding.effectivePrincipal
      const pinnedRevisions: ResearchRunInputRevision[] = []
      for (const entry of input.inputRevisions) {
        if (entry.segmentIds && entry.segmentIds.length > 0) {
          assertSegmentsAllowedForPrincipal(
            effectivePrincipal,
            entry.segmentIds,
            "pin input revision for",
          )
        }
        assertArtifactRefAuthorizedForRun({
          principal: effectivePrincipal,
          basePrincipal: ctx.principal,
          boundGrant: commentBinding.grant,
          store: ctx.store,
          projectId: ctx.projectId,
          artifact: entry.artifact,
          requireExists: true,
          actionVerb: "pin input revision for",
        })
        const rev = ctx.store.getRevision(entry.artifact)!
        pinnedRevisions.push(
          ResearchRunInputRevisionSchema.parse({
            role: entry.role,
            artifact: entry.artifact,
            kind: rev.kind,
            contentSha256: rev.contentSha256,
            segmentIds: entry.segmentIds ?? [],
          }),
        )
      }

      // Strictly derive initiator identity from authenticated ctx.principal (ignoring any spoofed fields)
      const initiatorActorId = ctx.principal.actorId
      const initiatorActorType = ctx.principal.actorType ?? "service"
      const budget: ResearchRunBudget = ResearchRunBudgetSchema.parse(
        input.budget ?? {},
      )

      const created = ctx.store.createResearchRun({
        projectId: ctx.projectId,
        runId: input.runId,
        title: input.title.trim(),
        question: input.question?.trim() || null,
        initiatorActorId,
        initiatorActorType,
        inputRevisions: pinnedRevisions,
        commentId: commentBinding.commentId,
        deliveryId: commentBinding.deliveryId,
        commentGrantId: commentBinding.commentGrantId,
        rejectTerminalDelivery: true,
        budget,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
        buildOutput: ({
          run,
          initialEvent,
          toolAuthorization,
          reviewSummary,
        }) =>
          RunCreateOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId: ctx.projectId!,
            run,
            initialEvent,
            toolAuthorization,
            reviewSummary,
          }),
      })

      return {
        kind: "sync-with-receipt",
        output: created.output,
        receipt: created.receipt,
        replayed: created.replayed,
      }
    },
  })

  // 2. run.recordStep
  registry.register<RunRecordStepInput, RunRecordStepOutput>({
    id: "run.recordStep",
    version: "1.0.0",
    description:
      "Appends a strictly monotonic ordered step event to an active Research Run linking parentStepId, operationId, sanitized params, inputs/outputs, receipt, jobId, reviewId, and observationRef.",
    inputSchema: RunRecordStepInputSchema,
    outputSchema: RunRecordStepOutputSchema,
    mode: "sync",
    effect: "project-write",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_WRITE],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (!projectId) return
      if (rawInput === null || typeof rawInput !== "object") return
      const store = resolveStore(workspaceId)
      const run = assertRunIdAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        rawInput,
        resolveStore,
        actionVerb: "record step on",
      })
      const raw = rawInput as {
        inputs?: unknown
        outputs?: unknown
        jobId?: unknown
        reviewId?: unknown
        receiptOperationId?: unknown
        observationRef?: unknown
      }

      // Check principal grant validity and ask-intent write/review guard strictly before Step 2 idempotency
      const principalGrantId =
        typeof principal.commentGrantId === "string" &&
        principal.commentGrantId.trim().length > 0
          ? principal.commentGrantId.trim()
          : null
      if (principalGrantId && !run) {
        const pGrant = store.getCommentGrant(principalGrantId)
        if (!pGrant || pGrant.status !== "active") {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Comment grant "${principalGrantId}" is inactive or missing.`,
            {
              details: {
                reason: "COMMENT_GRANT_INACTIVE",
                grantId: principalGrantId,
              },
            },
          )
        }
        if (pGrant.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Comment grant "${principalGrantId}" does not belong to project "${projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_GRANT",
                grantId: principalGrantId,
                projectId,
              },
            },
          )
        }
      }
      const boundGrantId = principalGrantId ?? run?.commentGrantId ?? null
      const boundGrant = boundGrantId
        ? store.getCommentGrant(boundGrantId)
        : null
      const effectivePrincipal = resolveEffectivePrincipalForGrant({
        principal,
        grant: boundGrant,
        actionVerb: "record step on",
      })
      if (boundGrant && boundGrant.intent === "ask") {
        if (typeof raw.reviewId === "string" && raw.reviewId.trim().length > 0) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            'Runs bound to an "ask" comment grant cannot link medical review requests or mask write outputs.',
            {
              details: {
                reason: "COMMENT_INTENT_WRITE_FORBIDDEN",
                grantId: boundGrant.grantId,
                intent: "ask",
              },
            },
          )
        }
        if (Array.isArray(raw.outputs) && raw.outputs.length > 0) {
          for (const outItem of raw.outputs) {
            const parsedOut = ArtifactRefSchema.safeParse(outItem)
            if (!parsedOut.success) continue
            const outRev = store.getRevision(parsedOut.data)
            if (outRev && outRev.kind === "segmentation") {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                'Runs bound to an "ask" comment grant cannot record segmentation write outputs.',
                {
                  details: {
                    reason: "COMMENT_INTENT_WRITE_FORBIDDEN",
                    grantId: boundGrant.grantId,
                    intent: "ask",
                    artifactId: parsedOut.data.id,
                  },
                },
              )
            }
          }
        }
      }

      if (Array.isArray(raw.inputs)) {
        for (const item of raw.inputs) {
          const parsed = ArtifactRefSchema.safeParse(item)
          if (!parsed.success) continue
          assertArtifactRefAuthorizedForRun({
            principal: effectivePrincipal,
            basePrincipal: principal,
            boundGrant,
            store,
            projectId,
            artifact: parsed.data,
            requireExists: false,
            actionVerb: "record step input for",
          })
        }
      }

      if (Array.isArray(raw.outputs)) {
        for (const item of raw.outputs) {
          const parsed = ArtifactRefSchema.safeParse(item)
          if (!parsed.success) continue
          assertArtifactRefAuthorizedForRun({
            principal: effectivePrincipal,
            basePrincipal: principal,
            boundGrant,
            store,
            projectId,
            artifact: parsed.data,
            requireExists: false,
            actionVerb: "record step output for",
          })
        }
      }

      if (typeof raw.jobId === "string" && raw.jobId.trim().length > 0) {
        const parsedJob = SafeIdSchema.safeParse(raw.jobId.trim())
        if (parsedJob.success) {
          const job = store.getJob(parsedJob.data)
          if (job && job.projectId !== projectId) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Job "${parsedJob.data}" does not belong to project "${projectId}".`,
              {
                details: {
                  reason: "CROSS_PROJECT_JOB",
                  jobId: parsedJob.data,
                  projectId,
                },
              },
            )
          }
        }
      }

      if (typeof raw.reviewId === "string" && raw.reviewId.trim().length > 0) {
        const parsedRev = SafeIdSchema.safeParse(raw.reviewId.trim())
        if (parsedRev.success) {
          const review = store.getReviewRequest(parsedRev.data)
          if (review) {
            if (review.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Review request "${parsedRev.data}" does not belong to project "${projectId}".`,
                {
                  details: {
                    reason: "CROSS_PROJECT_REVIEW",
                    reviewId: parsedRev.data,
                    projectId,
                  },
                },
              )
            }
            assertReviewAuthorizedForRun({
              principal: effectivePrincipal,
              basePrincipal: principal,
              boundGrant,
              store,
              review,
              actionVerb: "link review on",
            })
          }
        }
      }

      if (
        typeof raw.receiptOperationId === "string" &&
        raw.receiptOperationId.trim().length > 0
      ) {
        const parsedOp = SafeIdSchema.safeParse(raw.receiptOperationId.trim())
        if (parsedOp.success) {
          const receipt = store.getOperationReceiptById(parsedOp.data)
          if (receipt && receipt.projectId !== null && receipt.projectId !== projectId) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Operation receipt "${parsedOp.data}" does not belong to project "${projectId}".`,
              {
                details: {
                  reason: "CROSS_PROJECT_RECEIPT",
                  receiptOperationId: parsedOp.data,
                  projectId,
                },
              },
            )
          }
        }
      }

      if (raw.observationRef !== undefined) {
        const parsedObs = ResearchRunObservationRefSchema.safeParse(
          raw.observationRef,
        )
        if (parsedObs.success && parsedObs.data.imageAssetId) {
          const assetId = parsedObs.data.imageAssetId
          const ownerProjects = store.getAssetProjectIds(assetId)
          if (ownerProjects.length > 0 && !ownerProjects.includes(projectId)) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Observation asset "${assetId}" does not belong to project "${projectId}".`,
              {
                details: {
                  reason: "CROSS_PROJECT_ASSET",
                  assetId,
                  projectId,
                },
              },
            )
          }
          assertAssetSegmentsAuthorizedForPrincipal({
            principal: effectivePrincipal,
            store,
            assetId,
            actionVerb: "link observation asset on",
          })
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "run.recordStep" requires projectId and idempotencyKey.',
        )
      }

      const existingRun = ctx.store.getResearchRun(input.runId)
      if (!existingRun) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Research run "${input.runId}" does not exist.`,
          { details: { reason: "RUN_NOT_FOUND", runId: input.runId } },
        )
      }
      assertRunAuthorizedForPrincipal({
        principal: ctx.principal,
        store: ctx.store,
        projectId: ctx.projectId,
        run: existingRun,
        actionVerb: "record step on",
      })
      const boundGrantId =
        ctx.principal.commentGrantId?.trim() ||
        existingRun.commentGrantId ||
        null
      const boundGrant = boundGrantId
        ? ctx.store.getCommentGrant(boundGrantId)
        : null
      const effectivePrincipal = resolveEffectivePrincipalForGrant({
        principal: ctx.principal,
        grant: boundGrant,
        actionVerb: "record step on",
      })

      for (const ref of input.inputs) {
        assertArtifactRefAuthorizedForRun({
          principal: effectivePrincipal,
          basePrincipal: ctx.principal,
          boundGrant,
          store: ctx.store,
          projectId: ctx.projectId,
          artifact: ref,
          requireExists: true,
          actionVerb: "record step input for",
        })
      }
      for (const ref of input.outputs) {
        assertArtifactRefAuthorizedForRun({
          principal: effectivePrincipal,
          basePrincipal: ctx.principal,
          boundGrant,
          store: ctx.store,
          projectId: ctx.projectId,
          artifact: ref,
          requireExists: true,
          actionVerb: "record step output for",
        })
      }

      if (input.jobId) {
        const job = ctx.store.getJob(input.jobId)
        if (!job) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Job "${input.jobId}" does not exist.`,
            { details: { reason: "JOB_NOT_FOUND", jobId: input.jobId } },
          )
        }
        if (job.projectId !== ctx.projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Job "${input.jobId}" does not belong to project "${ctx.projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_JOB",
                jobId: input.jobId,
                projectId: ctx.projectId,
              },
            },
          )
        }
      }

      if (input.reviewId) {
        const review = ctx.store.getReviewRequest(input.reviewId)
        if (!review) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Review request "${input.reviewId}" does not exist.`,
            {
              details: {
                reason: "REVIEW_NOT_FOUND",
                reviewId: input.reviewId,
              },
            },
          )
        }
        if (review.projectId !== ctx.projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Review request "${input.reviewId}" does not belong to project "${ctx.projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_REVIEW",
                reviewId: input.reviewId,
                projectId: ctx.projectId,
              },
            },
          )
        }
        assertReviewAuthorizedForRun({
          principal: effectivePrincipal,
          basePrincipal: ctx.principal,
          boundGrant,
          store: ctx.store,
          review,
          actionVerb: "link review on",
        })
      }

      if (input.receiptOperationId) {
        const receipt = ctx.store.getOperationReceiptById(
          input.receiptOperationId,
        )
        if (!receipt) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Operation receipt "${input.receiptOperationId}" does not exist.`,
            {
              details: {
                reason: "RECEIPT_NOT_FOUND",
                receiptOperationId: input.receiptOperationId,
              },
            },
          )
        }
        if (receipt.projectId !== null && receipt.projectId !== ctx.projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Operation receipt "${input.receiptOperationId}" does not belong to project "${ctx.projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_RECEIPT",
                receiptOperationId: input.receiptOperationId,
                projectId: ctx.projectId,
              },
            },
          )
        }
      }

      if (input.observationRef?.imageAssetId) {
        const assetId = input.observationRef.imageAssetId
        if (!ctx.store.getAssetMetadata(assetId)) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Observation image asset "${assetId}" does not exist.`,
            { details: { reason: "ASSET_NOT_FOUND", assetId } },
          )
        }
        const ownerProjects = ctx.store.getAssetProjectIds(assetId)
        if (ownerProjects.length > 0 && !ownerProjects.includes(ctx.projectId)) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Observation asset "${assetId}" does not belong to project "${ctx.projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_ASSET",
                assetId,
                projectId: ctx.projectId,
              },
            },
          )
        }
        assertAssetSegmentsAuthorizedForPrincipal({
          principal: effectivePrincipal,
          store: ctx.store,
          assetId,
          actionVerb: "link observation asset on",
        })
      }

      const recorded = ctx.store.recordResearchRunStep({
        projectId: ctx.projectId,
        runId: input.runId,
        actorId: ctx.principal.actorId,
        stepId: input.stepId,
        parentStepId: input.parentStepId ?? null,
        eventKind: input.eventKind,
        operationId: input.operationId,
        operationVersion: input.operationVersion ?? null,
        stepStatus: input.stepStatus,
        params: input.params,
        inputs: input.inputs,
        outputs: input.outputs,
        receiptOperationId: input.receiptOperationId ?? null,
        jobId: input.jobId ?? null,
        reviewId: input.reviewId ?? null,
        observationRef: input.observationRef ?? null,
        durationMs: input.durationMs ?? null,
        errorCode: input.errorCode ?? null,
        errorMessage: input.errorMessage ?? null,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        recordOperationVersion: "1.0.0",
        buildOutput: ({ run, event }) =>
          RunRecordStepOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId: ctx.projectId!,
            run,
            event,
          }),
      })

      return {
        kind: "sync-with-receipt",
        output: recorded.output,
        receipt: recorded.receipt,
        replayed: recorded.replayed,
      }
    },
  })

  // 3. run.complete
  registry.register<RunCompleteInput, RunCompleteOutput>({
    id: "run.complete",
    version: "1.0.0",
    description:
      "Atomically transitions an active Research Run to a terminal outcome ('completed', 'completed_no_changes', 'partial_failure', or 'failed') with an explicit terminalReason. Never approves reviews or mutates approved_heads.",
    inputSchema: RunCompleteInputSchema,
    outputSchema: RunCompleteOutputSchema,
    mode: "sync",
    effect: "project-write",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_WRITE],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      assertRunIdAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        rawInput,
        resolveStore,
        actionVerb: "complete",
      })
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "run.complete" requires projectId and idempotencyKey.',
        )
      }

      const completed = ctx.store.completeResearchRun({
        projectId: ctx.projectId,
        runId: input.runId,
        actorId: ctx.principal.actorId,
        status: input.status,
        terminalReason: input.terminalReason.trim(),
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
        buildOutput: ({
          run,
          terminalEvent,
          toolAuthorization,
          reviewSummary,
          linkedJobs,
          preservedOutputs,
        }) =>
          RunCompleteOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId: ctx.projectId!,
            run,
            terminalEvent,
            toolAuthorization,
            reviewSummary,
            linkedJobs,
            preservedOutputs,
          }),
      })

      return {
        kind: "sync-with-receipt",
        output: completed.output,
        receipt: completed.receipt,
        replayed: completed.replayed,
      }
    },
  })

  // 4. run.cancel
  registry.register<RunCancelInput, RunCancelOutput>({
    id: "run.cancel",
    version: "1.0.0",
    description:
      "Atomically cancels a Research Run, rejecting all subsequent steps, cancelling every active linked background job via Core's cancellation protocol, and preserving all already-succeeded steps, observations, drafts, measurements, and receipts.",
    inputSchema: RunCancelInputSchema,
    outputSchema: RunCancelOutputSchema,
    mode: "sync",
    effect: "project-write",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_WRITE],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      assertRunIdAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        rawInput,
        resolveStore,
        actionVerb: "cancel",
      })
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "run.cancel" requires projectId.',
        )
      }

      const requested = ctx.store.requestResearchRunCancellation({
        projectId: ctx.projectId,
        runId: input.runId,
        actorId: ctx.principal.actorId,
        reason: input.reason.trim(),
        operationVersion: "1.0.0",
      })

      // Abort any active isolated Python research executions linked to this run
      registry.notifyRunCancelled(input.runId)

      const cancelledJobIds: string[] = []
      for (const jobId of requested.activeLinkedJobIds) {
        try {
          registry.cancelJob({
            principal: ctx.principal,
            jobId,
            workspaceId: ctx.workspaceId,
          })
          cancelledJobIds.push(jobId)
        } catch (err) {
          // If a linked job already finished concurrently between transaction & abort, preserve its terminal state cleanly
          if (
            err instanceof CoreStoreError &&
            err.code === "RESOURCE_NOT_FOUND"
          ) {
            continue
          }
          throw err
        }
      }

      // Immediately finalize to 'cancelled' if all linked jobs were queued or already terminal
      const maybeFinalized = ctx.store.tryFinalizeCancellingRun(
        input.runId,
        ctx.principal.actorId,
      )
      const finalRun = maybeFinalized.run ?? requested.run
      const finalEvent = maybeFinalized.cancelEvent ?? requested.cancelEvent

      return RunCancelOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        run: finalRun,
        cancelEvent: finalEvent,
        cancelledJobIds,
        alreadyCancelled: requested.alreadyCancelled,
        toolAuthorization: ctx.store.buildResearchRunToolAuthorization(finalRun),
        reviewSummary: ctx.store.buildResearchRunReviewSummary(input.runId),
        linkedJobs: ctx.store.listResearchRunJobs(input.runId),
        preservedOutputs: ctx.store.buildResearchRunPreservedOutputs(input.runId),
      })
    },
  })

  // 5. run.inspect
  registry.register<RunInspectInput, RunInspectOutput>({
    id: "run.inspect",
    version: "1.0.0",
    description:
      "Returns the authoritative Research Run snapshot including pinned input revisions, distinct run/tool-grant/review status summaries, linked jobs, preserved outputs, and monotonic ordered events.",
    inputSchema: RunInspectInputSchema,
    outputSchema: RunInspectOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      assertRunIdAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        rawInput,
        resolveStore,
        actionVerb: "inspect",
      })
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "run.inspect" requires projectId.',
        )
      }
      const run = ctx.store.getResearchRun(input.runId)
      if (!run) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Research run "${input.runId}" does not exist.`,
          { details: { reason: "RUN_NOT_FOUND", runId: input.runId } },
        )
      }
      assertRunAuthorizedForPrincipal({
        principal: ctx.principal,
        store: ctx.store,
        projectId: ctx.projectId,
        run,
        actionVerb: "inspect",
      })
      const snapshot = ctx.store.buildResearchRunSnapshot(input.runId, {
        includeEvents: input.includeEvents,
        afterSeq: input.afterSeq,
        limit: input.limit,
      })
      if (!snapshot) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Research run "${input.runId}" does not exist.`,
          { details: { reason: "RUN_NOT_FOUND", runId: input.runId } },
        )
      }
      return RunInspectOutputSchema.parse(snapshot)
    },
  })

  // 6. run.list
  registry.register<RunListInput, RunListOutput>({
    id: "run.list",
    version: "1.0.0",
    description:
      "Lists Research Runs in the authorized project, strictly filtered by principal commentGrantId and segment authorization scope.",
    inputSchema: RunListInputSchema,
    outputSchema: RunListOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (!projectId) return
      const store = resolveStore(workspaceId)
      let boundGrant: CommentGrantRecord | null = null
      if (
        typeof principal.commentGrantId === "string" &&
        principal.commentGrantId.trim().length > 0
      ) {
        const grantId = principal.commentGrantId.trim()
        const grant = store.getCommentGrant(grantId)
        if (!grant || grant.status !== "active") {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Comment grant "${grantId}" is inactive or missing.`,
            { details: { reason: "COMMENT_GRANT_INACTIVE", grantId } },
          )
        }
        if (grant.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Comment grant "${grantId}" does not belong to project "${projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_GRANT",
                grantId,
                projectId,
              },
            },
          )
        }
        boundGrant = grant
      }
      const effectivePrincipal = resolveEffectivePrincipalForGrant({
        principal,
        grant: boundGrant,
        actionVerb: "list runs in",
      })
      if (rawInput === null || typeof rawInput !== "object") return
      const raw = rawInput as { commentId?: unknown; deliveryId?: unknown }
      if (typeof raw.commentId === "string" && raw.commentId.trim().length > 0) {
        const parsed = SafeIdSchema.safeParse(raw.commentId.trim())
        if (parsed.success) {
          const comment = store.getComment(parsed.data)
          if (comment) {
            if (comment.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Comment "${parsed.data}" does not belong to project "${projectId}".`,
                {
                  details: {
                    reason: "CROSS_PROJECT_COMMENT",
                    commentId: parsed.data,
                    projectId,
                  },
                },
              )
            }
            if (comment.segmentIds.length > 0) {
              assertSegmentsAllowedForPrincipal(
                effectivePrincipal,
                comment.segmentIds,
                "list runs for",
              )
            }
          }
        }
      }
      if (
        typeof raw.deliveryId === "string" &&
        raw.deliveryId.trim().length > 0
      ) {
        const parsed = SafeIdSchema.safeParse(raw.deliveryId.trim())
        if (parsed.success) {
          const grant = store.getCommentGrantByDeliveryId(parsed.data)
          if (grant) {
            if (grant.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Delivery "${parsed.data}" does not belong to project "${projectId}".`,
                {
                  details: {
                    reason: "CROSS_PROJECT_DELIVERY",
                    deliveryId: parsed.data,
                    projectId,
                  },
                },
              )
            }
            resolveEffectivePrincipalForGrant({
              principal: effectivePrincipal,
              grant,
              actionVerb: "list runs for",
            })
          }
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "run.list" requires projectId.',
        )
      }
      const boundGrantId = ctx.principal.commentGrantId?.trim() || undefined
      const page = ctx.store.listResearchRuns({
        projectId: ctx.projectId,
        status: input.status,
        commentId: input.commentId,
        deliveryId: input.deliveryId,
        commentGrantId: boundGrantId,
        initiatorActorId: input.initiatorActorId,
        limit: input.limit,
        cursor: input.cursor,
      })

      // Filter by effective principal & bound comment grant segment authorization scope
      const hasPrincipalRestriction =
        getPrincipalAllowedSegments(ctx.principal) !== null
      const needsScopeFilter =
        hasPrincipalRestriction ||
        boundGrantId !== undefined ||
        page.items.some((run) => run.commentGrantId !== null)
      const visibleItems = needsScopeFilter
        ? page.items.filter((run) => {
            try {
              assertRunAuthorizedForPrincipal({
                principal: ctx.principal,
                store: ctx.store,
                projectId: ctx.projectId!,
                run,
                actionVerb: "list",
              })
              return true
            } catch {
              return false
            }
          })
        : page.items
      const filteredOut =
        hasPrincipalRestriction || visibleItems.length !== page.items.length

      return RunListOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        totalCount: filteredOut ? visibleItems.length : page.totalCount,
        nextCursor: filteredOut ? null : page.nextCursor,
        items: visibleItems,
      })
    },
  })

  // 7. run.listEvents
  registry.register<RunListEventsInput, RunListEventsOutput>({
    id: "run.listEvents",
    version: "1.0.0",
    description:
      "Lists monotonic ordered events for a Research Run starting strictly after afterSeq, reporting retention bounds and resyncRequired when a cursor gap is detected.",
    inputSchema: RunListEventsInputSchema,
    outputSchema: RunListEventsOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      assertRunIdAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        rawInput,
        resolveStore,
        actionVerb: "list events for",
      })
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "run.listEvents" requires projectId.',
        )
      }
      const run = ctx.store.getResearchRun(input.runId)
      if (!run) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Research run "${input.runId}" does not exist.`,
          { details: { reason: "RUN_NOT_FOUND", runId: input.runId } },
        )
      }
      assertRunAuthorizedForPrincipal({
        principal: ctx.principal,
        store: ctx.store,
        projectId: ctx.projectId,
        run,
        actionVerb: "list events for",
      })

      const windowInfo = ctx.store.getRunEventSequenceWindow(
        input.runId,
        input.retentionLimit,
      )
      const requestedAfterSeq = input.afterSeq
      const hasGap =
        windowInfo.latestSeq > 0 &&
        requestedAfterSeq < windowInfo.earliestRetainedSeq - 1
      const isAhead = requestedAfterSeq > windowInfo.latestSeq
      const resyncRequired = hasGap || isAhead

      const events = resyncRequired
        ? []
        : ctx.store.listResearchRunEvents(input.runId, {
            afterSeq: requestedAfterSeq,
            minSeq: Math.max(1, windowInfo.earliestRetainedSeq),
            limit: input.limit,
          })

      return RunListEventsOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        runId: input.runId,
        runStatus: run.status,
        requestedAfterSeq,
        earliestRetainedSeq: windowInfo.earliestRetainedSeq,
        latestSeq: windowInfo.latestSeq,
        resyncRequired,
        events,
      })
    },
  })

  // ===========================================================================
  // MS-39 (RUN-01.b): run.archive, run.replay, run.recompute
  // ===========================================================================

  // 8. run.archive
  registry.register<RunArchiveInput, RunArchiveOutput>({
    id: "run.archive",
    version: "1.0.0",
    description:
      "Archives a Research Run into an immutable kind='research-run' Artifact revision pinning observation assets (promoted into CAS with retention protection) or deterministic reconstruction recipes, dimensions, spatial mapping, versions, cost, exceptions, outputs, and review verdict snapshots.",
    inputSchema: RunArchiveInputSchema,
    outputSchema: RunArchiveOutputSchema,
    mode: "sync",
    effect: "project-write",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_WRITE],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (!projectId) return
      if (rawInput === null || typeof rawInput !== "object") return
      const store = resolveStore(workspaceId)
      const run = assertRunIdAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        rawInput,
        resolveStore,
        actionVerb: "archive",
      })
      const raw = rawInput as { runId?: unknown; manifestArtifactId?: unknown }
      if (
        typeof raw.manifestArtifactId === "string" &&
        raw.manifestArtifactId.trim().length > 0
      ) {
        const parsedArtId = SafeIdSchema.safeParse(
          raw.manifestArtifactId.trim(),
        )
        if (parsedArtId.success) {
          const existing = store.getArtifact(parsedArtId.data)
          if (existing) {
            if (existing.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Archive manifest artifact "${parsedArtId.data}" does not belong to project "${projectId}".`,
                {
                  details: {
                    reason: "CROSS_PROJECT_ARTIFACT",
                    artifactId: parsedArtId.data,
                    projectId,
                  },
                },
              )
            }
            if (existing.kind === "research-run") {
              const latestRev = store.getRevision({
                id: existing.id,
                revision: existing.latestRevision,
              })
              if (latestRev) {
                const parsedPayload =
                  ResearchRunManifestPayloadSchema.safeParse(latestRev.payload)
                if (
                  parsedPayload.success &&
                  run &&
                  parsedPayload.data.runId !== run.runId
                ) {
                  throw new CoreStoreError(
                    "PERMISSION_DENIED",
                    `Archive manifest artifact "${existing.id}" belongs to run "${parsedPayload.data.runId}", not "${run.runId}".`,
                    {
                      details: {
                        reason: "ARCHIVE_MANIFEST_RUN_MISMATCH",
                        artifactId: existing.id,
                        manifestRunId: parsedPayload.data.runId,
                        runId: run.runId,
                      },
                    },
                  )
                }
                assertRevisionSegmentsAuthorizedForPrincipal({
                  principal,
                  store,
                  rev: latestRev,
                  actionVerb: "archive into",
                })
              }
            }
          }
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "run.archive" requires projectId and idempotencyKey.',
        )
      }
      const run = ctx.store.getResearchRun(input.runId)
      if (!run) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Research run "${input.runId}" does not exist.`,
          { details: { reason: "RUN_NOT_FOUND", runId: input.runId } },
        )
      }
      assertRunAuthorizedForPrincipal({
        principal: ctx.principal,
        store: ctx.store,
        projectId: ctx.projectId,
        run,
        actionVerb: "archive",
      })

      const archived = ctx.store.archiveResearchRun({
        projectId: ctx.projectId,
        runId: input.runId,
        manifestArtifactId: input.manifestArtifactId,
        toSequence: input.toSequence,
        actorId: ctx.principal.actorId,
        reason: input.reason ?? null,
        environmentVersion: input.environmentVersion,
        evidenceMetadata: input.evidenceMetadata,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
        buildOutput: ({
          manifestRef,
          manifestSha256,
          manifest,
          pinnedAssetCount,
          retentionPinIds,
        }) =>
          RunArchiveOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId: ctx.projectId!,
            runId: input.runId,
            manifestRef,
            manifestSha256,
            manifest,
            pinnedAssetCount,
            retentionPinIds: [...retentionPinIds],
          }),
      })

      return {
        kind: "sync-with-receipt",
        output: archived.output,
        receipt: archived.receipt!,
        replayed: archived.replayed,
      }
    },
  })

  // 9. run.replay (strictly read-only, zero side effects, explicit missing-evidence diagnostics)
  registry.register<RunReplayInput, RunReplayOutput>({
    id: "run.replay",
    version: "1.0.0",
    description:
      "Replays a pinned archived Research Run manifest strictly read-only with zero mutations, zero jobs, zero model calls, and zero script executions. Verifies current principal authorization and SHA-256 integrity of every pinned asset, explicitly reporting PERMISSION_REVOKED, EVIDENCE_MISSING, or EVIDENCE_DIGEST_MISMATCH without ever substituting newer revisions.",
    inputSchema: RunReplayInputSchema,
    outputSchema: RunReplayOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (!projectId) return
      if (rawInput === null || typeof rawInput !== "object") return
      const store = resolveStore(workspaceId)
      assertReplayHandshakeAuthorized({
        principal,
        store,
        projectId,
        rawInput,
      })
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "run.replay" requires projectId.',
        )
      }

      const resolved = resolvePinnedArchiveManifest({
        store: ctx.store,
        projectId: ctx.projectId,
        runId: input.runId,
        manifest: input.manifest,
        manifestRevision: input.manifestRevision,
      })

      assertReplayHandshakeAuthorized({
        principal: ctx.principal,
        store: ctx.store,
        projectId: ctx.projectId,
        rawInput: input,
      })

      const { manifest, manifestRef, manifestRevisionRecord, availableRevisions } =
        resolved

      // Determine effective sequence window within the pinned manifest (never substituting newer manifest)
      const fromSeq = manifest.sequenceRange.fromSequence
      const maxManifestSeq = manifest.sequenceRange.toSequence
      const effectiveToSeq = input.toSequence ?? maxManifestSeq
      if (effectiveToSeq < fromSeq || effectiveToSeq > maxManifestSeq) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Requested replay toSequence (${effectiveToSeq}) is outside pinned manifest ${manifestRef.id}@${manifestRef.revision} sequenceRange ${fromSeq}..${maxManifestSeq}.`,
          {
            details: {
              manifestRef,
              fromSequence: fromSeq,
              toSequence: maxManifestSeq,
              requestedToSequence: effectiveToSeq,
            },
          },
        )
      }

      // Evaluate viewer's current authorization status for per-evidence diagnostics
      const principalGrantId =
        typeof ctx.principal.commentGrantId === "string" &&
        ctx.principal.commentGrantId.trim().length > 0
          ? ctx.principal.commentGrantId.trim()
          : null
      const activeOrRevokedGrant = principalGrantId
        ? ctx.store.getCommentGrant(principalGrantId)
        : manifest.commentGrantId
          ? ctx.store.getCommentGrant(manifest.commentGrantId)
          : null

      const grantRevokedForViewer =
        principalGrantId !== null &&
        (!activeOrRevokedGrant || activeOrRevokedGrant.status !== "active")
      const hasAssetReadPerm = hasPrincipalPermission(
        ctx.principal,
        SERVICE_PERMISSIONS.ASSET_READ,
      )

      // Compute effective allowed segments (handling empty intersection gracefully as PERMISSION_REVOKED for replay diagnostics)
      let effectivePrincipal: AuthPrincipal | null = null
      let emptyIntersectionReason: string | null = null
      try {
        // When viewer has an explicit commentGrantId, intersect with that grant;
        // when viewer is a project reviewer (no commentGrantId), honor principal.allowedSegments directly.
        effectivePrincipal = resolveEffectivePrincipalForGrant({
          principal: ctx.principal,
          grant: principalGrantId ? activeOrRevokedGrant : null,
          actionVerb: "replay evidence for",
        })
      } catch (err) {
        emptyIntersectionReason =
          err instanceof Error
            ? sanitizePublicMessage(
                err.message,
                "No overlapping segment scope authorized for viewer.",
              )
            : "No overlapping segment scope authorized for viewer."
      }

      const steps = manifest.stepRecords.filter((s) => s.seq <= effectiveToSeq)
      const evidenceInRange = manifest.observationEvidence.filter(
        (ev) => ev.stepSeq <= effectiveToSeq,
      )
      const outputsInRange = manifest.outputArtifacts.filter(
        (out) => out.producedAtSeq <= effectiveToSeq,
      )
      const verdictsInRange = manifest.verdictSnapshots.filter(
        (v) => v.linkedAtSeq === null || v.linkedAtSeq <= effectiveToSeq,
      )

      let missingEvidenceCount = 0
      let revokedEvidenceCount = 0
      let corruptEvidenceCount = 0

      const checkSegmentAuthorization = (
        segmentIds: readonly string[],
        relatedArtifact?: ArtifactRef,
      ): string | null => {
        if (grantRevokedForViewer) {
          return `Comment grant "${principalGrantId}" has been revoked or cancelled.`
        }
        if (emptyIntersectionReason) {
          return emptyIntersectionReason
        }
        if (!effectivePrincipal) {
          return "Principal segment authorization could not be resolved."
        }
        if (getPrincipalAllowedSegments(effectivePrincipal) === null) {
          return null
        }
        try {
          if (segmentIds.length > 0) {
            assertSegmentsAllowedForPrincipal(
              effectivePrincipal,
              segmentIds,
              "replay",
            )
          }
          if (relatedArtifact) {
            const relRev = ctx.store.getRevision(relatedArtifact)
            if (relRev && relRev.kind !== "research-run") {
              assertRevisionSegmentsAuthorizedForPrincipal({
                principal: effectivePrincipal,
                store: ctx.store,
                rev: relRev,
                actionVerb: "replay",
              })
            }
          }
          return null
        } catch (err) {
          return err instanceof Error
            ? sanitizePublicMessage(
                err.message,
                "Segment authorization revoked for viewer.",
              )
            : "Segment authorization revoked for viewer."
        }
      }

      const replayEvidence: ResearchRunReplayEvidenceItem[] = []
      for (const ev of evidenceInRange) {
        let status: "available" | "unavailable" = "available"
        let readable = true
        let digestVerified = true
        let missingReason: ReplayMissingEvidenceReason | null = null
        let diagnosticCode: string | null = null
        let diagnosticMessage: string | null = null
        let diagnosticDetails: Record<string, unknown> | undefined

        // 1. Permission check (grant revocation, asset.read permission, segment scope)
        const segError = checkSegmentAuthorization(ev.segmentIds)
        if (segError !== null) {
          status = "unavailable"
          readable = false
          digestVerified = false
          missingReason = "PERMISSION_REVOKED"
          diagnosticCode = grantRevokedForViewer
            ? "COMMENT_GRANT_REVOKED"
            : "SEGMENT_NOT_AUTHORIZED"
          diagnosticMessage = segError
          diagnosticDetails = {
            segmentIds: ev.segmentIds,
            ...(principalGrantId ? { grantId: principalGrantId } : {}),
          }
          revokedEvidenceCount += 1
        } else if (ev.pinnedAsset && !hasAssetReadPerm) {
          status = "unavailable"
          readable = false
          digestVerified = false
          missingReason = "PERMISSION_REVOKED"
          diagnosticCode = "ASSET_READ_REVOKED"
          diagnosticMessage = `Principal "${ctx.principal.actorId}" lacks asset.read permission to read archived observation asset "${ev.pinnedAsset.assetId}".`
          diagnosticDetails = { assetId: ev.pinnedAsset.assetId }
          revokedEvidenceCount += 1
        } else if (ev.pinnedAsset) {
          // 2. Existence & SHA-256 digest verification on disk (strictly pinned asset, zero fallback/substitution)
          const diskInfo = ctx.store.getAssetDiskPath(ev.pinnedAsset.assetId)
          if (!diskInfo || !existsSync(diskInfo.diskPath)) {
            status = "unavailable"
            readable = false
            digestVerified = false
            missingReason = "EVIDENCE_MISSING"
            diagnosticCode = "ASSET_FILE_MISSING"
            diagnosticMessage = `Archived evidence asset "${ev.pinnedAsset.assetId}" (sha256=${ev.pinnedAsset.sha256}) is missing from storage; newer revisions are never substituted.`
            diagnosticDetails = {
              assetId: ev.pinnedAsset.assetId,
              expectedSha256: ev.pinnedAsset.sha256,
              expectedByteLength: ev.pinnedAsset.byteLength,
            }
            missingEvidenceCount += 1
          } else {
            try {
              const hashed = hashFileStreamingSync(diskInfo.diskPath)
              if (
                hashed.byteLength !== ev.pinnedAsset.byteLength ||
                hashed.sha256 !== ev.pinnedAsset.sha256
              ) {
                status = "unavailable"
                readable = false
                digestVerified = false
                missingReason = "EVIDENCE_DIGEST_MISMATCH"
                diagnosticCode = "SHA256_MISMATCH"
                diagnosticMessage = `Archived evidence asset "${ev.pinnedAsset.assetId}" failed SHA-256 or byte-length integrity verification; newer revisions are never substituted.`
                diagnosticDetails = {
                  assetId: ev.pinnedAsset.assetId,
                  expectedSha256: ev.pinnedAsset.sha256,
                  actualSha256: hashed.sha256,
                  expectedByteLength: ev.pinnedAsset.byteLength,
                  actualByteLength: hashed.byteLength,
                }
                corruptEvidenceCount += 1
              }
            } catch {
              status = "unavailable"
              readable = false
              digestVerified = false
              missingReason = "EVIDENCE_MISSING"
              diagnosticCode = "ASSET_READ_FAILED"
              diagnosticMessage = `Archived evidence asset "${ev.pinnedAsset.assetId}" could not be read from storage.`
              diagnosticDetails = { assetId: ev.pinnedAsset.assetId }
              missingEvidenceCount += 1
            }
          }
        } else if (ev.reconstructionRecipe) {
          // Recipe-only evidence: verify canonical recipe digest and pinned input revision availability without executing scripts
          const recomputedDigest = sha256CanonicalJson({
            operationId: ev.reconstructionRecipe.operationId,
            operationVersion: ev.reconstructionRecipe.operationVersion ?? "1.0.0",
            inputRefs: ev.reconstructionRecipe.inputRefs,
            params: ev.reconstructionRecipe.params,
          })
          if (
            recomputedDigest !== ev.reconstructionRecipe.canonicalDigestSha256
          ) {
            status = "unavailable"
            readable = false
            digestVerified = false
            missingReason = "EVIDENCE_DIGEST_MISMATCH"
            diagnosticCode = "RECIPE_DIGEST_MISMATCH"
            diagnosticMessage = `Deterministic reconstruction recipe for observation "${ev.observationId}" failed canonical digest verification.`
            diagnosticDetails = {
              expectedSha256: ev.reconstructionRecipe.canonicalDigestSha256,
              actualSha256: recomputedDigest,
            }
            corruptEvidenceCount += 1
          } else {
            for (const inpRef of ev.reconstructionRecipe.inputRefs) {
              const inpRev = ctx.store.getRevision(inpRef)
              if (!inpRev) {
                status = "unavailable"
                readable = false
                digestVerified = false
                missingReason = "EVIDENCE_MISSING"
                diagnosticCode = "RECIPE_INPUT_MISSING"
                diagnosticMessage = `Pinned input revision ${inpRef.id}@${inpRef.revision} required by observation "${ev.observationId}" is missing.`
                diagnosticDetails = {
                  artifactId: inpRef.id,
                  revision: inpRef.revision,
                }
                missingEvidenceCount += 1
                break
              }
              const inpSegErr = checkSegmentAuthorization([], inpRef)
              if (inpSegErr !== null) {
                status = "unavailable"
                readable = false
                digestVerified = false
                missingReason = "PERMISSION_REVOKED"
                diagnosticCode = "SEGMENT_NOT_AUTHORIZED"
                diagnosticMessage = inpSegErr
                diagnosticDetails = {
                  artifactId: inpRef.id,
                  revision: inpRef.revision,
                }
                revokedEvidenceCount += 1
                break
              }
            }
          }
        }

        const isRevoked = missingReason === "PERMISSION_REVOKED"
        replayEvidence.push(
          ResearchRunReplayEvidenceItemSchema.parse({
            evidenceId: ev.evidenceId,
            observationId: ev.observationId,
            stepSeq: ev.stepSeq,
            stepId: ev.stepId,
            label: isRevoked ? null : ev.label,
            pinMode: ev.pinMode,
            status,
            readable,
            digestVerified,
            missingReason,
            substitutedWithNewer: false,
            diagnosticCode,
            diagnosticMessage,
            ...(diagnosticDetails
              ? {
                  diagnosticDetails: isRevoked
                    ? {
                        reason: diagnosticCode ?? "PERMISSION_REVOKED",
                        ...(principalGrantId
                          ? { grantId: principalGrantId }
                          : {}),
                      }
                    : diagnosticDetails,
                }
              : {}),
            pinnedAsset: isRevoked ? null : ev.pinnedAsset,
            reconstructionRecipe: isRevoked ? null : ev.reconstructionRecipe,
            actualOutputDimensions: isRevoked
              ? {
                  widthPx: null,
                  heightPx: null,
                  frameCount: 0,
                  pixelCount: null,
                }
              : ev.actualOutputDimensions,
            spatialMapping: isRevoked ? null : ev.spatialMapping,
            algorithmVersion: ev.algorithmVersion,
            engineVersion: ev.engineVersion,
            environmentVersion: ev.environmentVersion,
            cost: isRevoked
              ? {
                  durationMs: null,
                  frameCount: 0,
                  pixelCount: null,
                  byteLength: null,
                }
              : ev.cost,
            exceptions: isRevoked ? [] : ev.exceptions,
            anomalies: isRevoked ? [] : ev.anomalies,
          }),
        )
      }

      const replayArtifacts: ResearchRunReplayArtifactItem[] = []
      for (const out of outputsInRange) {
        let status: "available" | "unavailable" = "available"
        let readable = true
        let digestVerified = true
        let missingReason: ReplayMissingEvidenceReason | null = null
        let diagnosticMessage: string | null = null

        const segErr = checkSegmentAuthorization(out.segmentIds, out.artifact)
        if (segErr !== null) {
          status = "unavailable"
          readable = false
          digestVerified = false
          missingReason = "PERMISSION_REVOKED"
          diagnosticMessage = segErr
          revokedEvidenceCount += 1
        } else {
          const rev = ctx.store.getRevision(out.artifact)
          if (!rev) {
            status = "unavailable"
            readable = false
            digestVerified = false
            missingReason = "EVIDENCE_MISSING"
            diagnosticMessage = `Archived output revision ${out.artifact.id}@${out.artifact.revision} is missing.`
            missingEvidenceCount += 1
          } else if (rev.contentSha256 !== out.contentSha256) {
            status = "unavailable"
            readable = false
            digestVerified = false
            missingReason = "EVIDENCE_DIGEST_MISMATCH"
            diagnosticMessage = `Archived output revision ${out.artifact.id}@${out.artifact.revision} contentSha256 does not match pinned manifest digest.`
            corruptEvidenceCount += 1
          } else {
            for (const asset of rev.assets) {
              const diskInfo = ctx.store.getAssetDiskPath(asset.assetId)
              if (!diskInfo || !existsSync(diskInfo.diskPath)) {
                status = "unavailable"
                readable = false
                digestVerified = false
                missingReason = "EVIDENCE_MISSING"
                diagnosticMessage = `Asset "${asset.assetId}" of output revision ${out.artifact.id}@${out.artifact.revision} is missing from storage.`
                missingEvidenceCount += 1
                break
              }
              const hashed = hashFileStreamingSync(diskInfo.diskPath)
              if (
                hashed.byteLength !== asset.byteLength ||
                hashed.sha256 !== asset.sha256
              ) {
                status = "unavailable"
                readable = false
                digestVerified = false
                missingReason = "EVIDENCE_DIGEST_MISMATCH"
                diagnosticMessage = `Asset "${asset.assetId}" of output revision ${out.artifact.id}@${out.artifact.revision} failed SHA-256 verification.`
                corruptEvidenceCount += 1
                break
              }
            }
          }
        }

        replayArtifacts.push(
          ResearchRunReplayArtifactItemSchema.parse({
            artifact: out.artifact,
            kind: out.kind,
            expectedContentSha256: out.contentSha256,
            producedAtSeq: out.producedAtSeq,
            stepId: out.stepId,
            operationId: out.operationId,
            status,
            readable,
            digestVerified,
            missingReason,
            substitutedWithNewer: false,
            diagnosticMessage,
          }),
        )
      }

      const totalChecked = replayEvidence.length + replayArtifacts.length
      const totalUnavailable =
        missingEvidenceCount + revokedEvidenceCount + corruptEvidenceCount
      const replayStatus =
        totalUnavailable === 0
          ? "complete"
          : totalChecked > 0 && totalUnavailable >= totalChecked
            ? "unavailable"
            : "degraded"

      // B1: Strictly redact unauthorized inputRevisions, steps, and verdictSnapshots on PERMISSION_REVOKED
      const revokedObsIds = new Set(
        replayEvidence
          .filter((e) => e.missingReason === "PERMISSION_REVOKED")
          .map((e) => e.observationId),
      )
      const revokedArtifactKeys = new Set(
        replayArtifacts
          .filter((a) => a.missingReason === "PERMISSION_REVOKED")
          .map((a) => `${a.artifact.id}@${a.artifact.revision}`),
      )

      const redactedInputRevisions = grantRevokedForViewer
        ? []
        : manifest.inputRevisions.filter(
            (pinned) =>
              checkSegmentAuthorization(pinned.segmentIds, pinned.artifact) ===
              null,
          )

      const isReviewAuthorizedForViewer = (
        reviewId: string | null,
        candidateRef?: ArtifactRef,
      ): boolean => {
        if (grantRevokedForViewer || emptyIntersectionReason || !effectivePrincipal) {
          return false
        }
        if (getPrincipalAllowedSegments(effectivePrincipal) === null) {
          return true
        }
        if (candidateRef && checkSegmentAuthorization([], candidateRef) !== null) {
          return false
        }
        if (reviewId) {
          const rev = ctx.store.getReviewRequest(reviewId)
          if (rev) {
            try {
              assertReviewSegmentsAuthorizedForPrincipal({
                principal: effectivePrincipal,
                store: ctx.store,
                review: rev,
                actionVerb: "replay review for",
              })
            } catch {
              return false
            }
          }
        }
        return true
      }

      const redactedSteps = steps.map((step) => {
        const stepTouchesRevokedEvidence =
          step.observationId !== null && revokedObsIds.has(step.observationId)
        const stepTouchesRevokedOutput = step.outputs.some(
          (o) =>
            revokedArtifactKeys.has(`${o.id}@${o.revision}`) ||
            checkSegmentAuthorization([], o) !== null,
        )
        const stepTouchesRevokedInput = step.inputs.some(
          (i) => checkSegmentAuthorization([], i) !== null,
        )
        const stepTouchesRevokedReview =
          step.reviewId !== null && !isReviewAuthorizedForViewer(step.reviewId)

        if (
          grantRevokedForViewer ||
          stepTouchesRevokedEvidence ||
          stepTouchesRevokedOutput ||
          stepTouchesRevokedInput ||
          stepTouchesRevokedReview
        ) {
          return {
            ...step,
            params: {},
            inputs: [],
            outputs: [],
            outputContentDigests: {},
            outputResultDigestSha256: null,
            receiptOperationId: grantRevokedForViewer
              ? null
              : step.receiptOperationId,
            jobId: grantRevokedForViewer ? null : step.jobId,
            reviewId: null,
            observationId: grantRevokedForViewer ? null : step.observationId,
            errorMessage: null,
          }
        }
        return step
      })

      const redactedVerdictSnapshots = grantRevokedForViewer
        ? []
        : verdictsInRange.filter((v) =>
            isReviewAuthorizedForViewer(v.reviewId, v.candidate),
          )

      return RunReplayOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        readOnly: true,
        runId: manifest.runId,
        manifestRef,
        manifestSha256: manifestRevisionRecord.contentSha256,
        availableManifestRevisions: availableRevisions,
        sequenceRange: {
          fromSequence: fromSeq,
          toSequence: effectiveToSeq,
        },
        manifestSequenceRange: manifest.sequenceRange,
        runStatus: manifest.runStatus,
        terminalReason: grantRevokedForViewer ? null : manifest.terminalReason,
        derivedFromRunId: manifest.derivedFromRunId ?? null,
        sourceManifestRef: manifest.sourceManifestRef ?? null,
        algorithmVersion: manifest.algorithmVersion,
        engineVersion: manifest.engineVersion,
        environmentVersion: manifest.environmentVersion,
        replayStatus,
        substitutedWithNewer: false,
        inputRevisions: redactedInputRevisions,
        steps: redactedSteps,
        evidence: replayEvidence,
        outputArtifacts: replayArtifacts,
        verdictSnapshots: redactedVerdictSnapshots,
        costSummary: manifest.costSummary,
        exceptions: grantRevokedForViewer ? [] : manifest.exceptions,
        anomalies: grantRevokedForViewer ? [] : manifest.anomalies,
        missingEvidenceCount,
        revokedEvidenceCount,
        corruptEvidenceCount,
        sideEffects: {
          jobsCreated: 0,
          writeReceiptsCreated: 0,
          modelCalls: 0,
          scriptExecutions: 0,
        },
      })
    },
  })

  // 10. run.recompute (creates a brand-new authorized run, re-runs deterministic ops, compares digest/tolerance)
  registry.register<RunRecomputeInput, RunRecomputeOutput>({
    id: "run.recompute",
    version: "1.0.0",
    description:
      "Creates a brand-new authorized Research Run with lineage (derivedFromRunId, sourceManifestRef), re-executes supported deterministic operations from an archived manifest's pinned source revisions, and compares outputs by exact SHA-256 digest and declared numeric tolerance while preserving the original run and never mutating approvedHead.",
    inputSchema: RunRecomputeInputSchema,
    outputSchema: RunRecomputeOutputSchema,
    mode: "sync",
    effect: "project-write",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_WRITE],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (!projectId) return
      if (rawInput === null || typeof rawInput !== "object") return
      const store = resolveStore(workspaceId)
      assertRecomputeAuthorized({
        principal,
        store,
        projectId,
        rawInput,
      })
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "run.recompute" requires projectId and idempotencyKey.',
        )
      }

      assertRecomputeAuthorized({
        principal: ctx.principal,
        store: ctx.store,
        projectId: ctx.projectId,
        rawInput: input,
      })

      const resolved = resolvePinnedArchiveManifest({
        store: ctx.store,
        projectId: ctx.projectId,
        runId: input.runId,
        manifest: input.manifest,
        manifestRevision: input.manifestRevision,
      })
      const { manifest, manifestRef, manifestRevisionRecord } = resolved

      // Re-verify effective principal segment scope against the pinned manifest revision
      const principalGrantId = ctx.principal.commentGrantId?.trim() || null
      const principalGrant = principalGrantId
        ? ctx.store.getCommentGrant(principalGrantId)
        : null
      const effectivePrincipal = resolveEffectivePrincipalForGrant({
        principal: ctx.principal,
        grant: principalGrant,
        actionVerb: "recompute",
      })
      assertRevisionSegmentsAuthorizedForPrincipal({
        principal: effectivePrincipal,
        store: ctx.store,
        rev: manifestRevisionRecord,
        actionVerb: "recompute",
      })

      const numericTolerance = input.numericTolerance ?? 1e-6
      const environmentVersion =
        input.environmentVersion?.trim() ||
        `node-${process.versions.node}/sqlite-v${ctx.store.getWorkspaceInfo().sqlite.schemaUserVersion}`
      const algorithmVersion = "medical-spatial-recompute-v1"

      // Create the brand-new independent research run recording provenance lineage
      const newRunTitle =
        input.title?.trim() ||
        `Recompute of ${manifest.runId} (${manifestRef.id}@${manifestRef.revision})`
      const newRunQuestion =
        input.reason?.trim() ||
        `Independent deterministic recompute derived from ${manifest.runId} manifest ${manifestRef.id}@${manifestRef.revision}`
      const createdRun = ctx.store.createResearchRun({
        projectId: ctx.projectId,
        runId: input.newRunId,
        title: newRunTitle,
        question: newRunQuestion,
        initiatorActorId: ctx.principal.actorId,
        initiatorActorType: ctx.principal.actorType ?? "human",
        inputRevisions: manifest.inputRevisions,
        commentId: manifest.sourceCommentId,
        deliveryId: manifest.deliveryId,
        commentGrantId: principalGrantId,
        rejectTerminalDelivery: false,
        budget: ResearchRunBudgetSchema.parse({}),
        derivedFromRunId: manifest.runId,
        sourceManifestRef: manifestRef,
        idempotencyKey: `${ctx.idempotencyKey}:create-run`,
        inputHash: sha256CanonicalJson({
          sourceRunId: manifest.runId,
          sourceManifestRef: manifestRef,
          newRunId: input.newRunId ?? null,
          actorId: ctx.principal.actorId,
        }),
        operationVersion: "1.0.0",
        buildOutput: ({ run }) => ({ runId: run.runId }),
      })

      const newRunId = createdRun.run.runId
      const evidenceByObsId = new Map(
        manifest.observationEvidence.map((e) => [e.observationId, e]),
      )
      const selectedStepFilter = input.stepIds
        ? new Set(input.stepIds)
        : null

      const stepComparisons: ResearchRunRecomputeStepComparison[] = []
      const recomputedOutputArtifacts: ArtifactRef[] = []
      let lastStepId: string | null = "step-init"
      let anyFailed = false

      for (const step of manifest.stepRecords) {
        if (selectedStepFilter && !selectedStepFilter.has(step.stepId)) {
          continue
        }

        const canonicalOpId = resolveRecomputableOperationId(step.operationId)
        if (
          !canonicalOpId ||
          step.eventKind === "run.started" ||
          step.eventKind === "run.completed" ||
          step.eventKind === "run.cancelled" ||
          step.eventKind === "run.cancelling" ||
          step.eventKind === "run.failed" ||
          step.eventKind === "review.linked" ||
          step.eventKind === "review.verdict_linked"
        ) {
          stepComparisons.push(
            ResearchRunRecomputeStepComparisonSchema.parse({
              sourceSeq: step.seq,
              sourceStepId: step.stepId,
              recomputedStepId: null,
              operationId: step.operationId,
              status: "skipped_non_deterministic",
              comparisonStatus: null,
              digestMatch: null,
              originalDigestSha256: null,
              recomputedDigestSha256: null,
              numericTolerance,
              withinTolerance: null,
              maxAbsDiff: null,
              metricDiffs: [],
              originalOutputs: step.outputs,
              recomputedOutputs: [],
              recomputedJobId: null,
              recomputedReceiptOperationId: null,
              message: `Step "${step.stepId}" (${step.operationId}) is a lifecycle/review or non-deterministic step and was not re-executed.`,
            }),
          )
          continue
        }

        const obsEv = step.observationId
          ? evidenceByObsId.get(step.observationId) ?? null
          : null
        const recomputeStepId = `recompute-${step.seq}-${step.stepId}`.slice(
          0,
          128,
        )
        const recomputeInput = buildDeterministicRecomputeInput({
          store: ctx.store,
          manifest,
          step,
          canonicalOpId,
          obsEvidence: obsEv,
        })

        const stepStartMs = Date.now()
        try {
          const execRes = await registry.execute({
            operationId: canonicalOpId,
            principal: ctx.principal,
            workspaceId: ctx.workspaceId,
            projectId: ctx.projectId,
            idempotencyKey: `${ctx.idempotencyKey}:step:${step.seq}:${step.stepId}`,
            input: recomputeInput,
          })

          let resultData: Record<string, unknown>
          let recomputedJobId: string | null = null
          let recomputedReceiptOpId: string | null = null

          if (execRes.kind === "job") {
            recomputedJobId = execRes.job.jobId
            await registry.waitForJob(recomputedJobId)
            const finalJob = ctx.store.getJob(recomputedJobId)
            if (!finalJob || finalJob.status !== "succeeded") {
              throw new CoreStoreError(
                (finalJob?.error?.code as ErrorCode | undefined) ??
                  "WORKER_FAILED",
                finalJob?.error?.message ??
                  `Recompute job "${recomputedJobId}" did not succeed (status=${finalJob?.status ?? "unknown"}).`,
              )
            }
            resultData = (finalJob.result ?? {}) as Record<string, unknown>
            recomputedReceiptOpId = finalJob.receipt?.operationId ?? null
          } else {
            resultData = (execRes.response.data ?? {}) as Record<
              string,
              unknown
            >
            recomputedReceiptOpId = execRes.response.receipt?.operationId ?? null
          }

          const stepDurationMs = Math.max(0, Date.now() - stepStartMs)
          const stepNewOutputs = extractOutputArtifactRefsFromResult(resultData)
          for (const ref of stepNewOutputs) {
            recomputedOutputArtifacts.push(ref)
          }

          // Extract observation ref if this was an observation render op
          const newObsImage = resultData.image as
            | { assetId?: string; sha256?: string }
            | undefined
          const newObsId =
            typeof resultData.observationId === "string"
              ? resultData.observationId
              : undefined
          const newObsRef =
            newObsId && newObsImage?.assetId
              ? {
                  observationId: newObsId,
                  imageAssetId: newObsImage.assetId,
                  ...(typeof resultData.plane === "string"
                    ? { plane: resultData.plane as "axial" | "coronal" | "sagittal" }
                    : {}),
                  ...(typeof resultData.sliceIndex === "number"
                    ? { sliceIndex: resultData.sliceIndex }
                    : {}),
                  ...(typeof resultData.widthPx === "number"
                    ? { widthPx: resultData.widthPx }
                    : {}),
                  ...(typeof resultData.heightPx === "number"
                    ? { heightPx: resultData.heightPx }
                    : {}),
                }
              : null

          const comparison = compareRecomputedStepResult({
            store: ctx.store,
            step,
            obsEvidence: obsEv,
            recomputedResult: resultData,
            recomputedOutputs: stepNewOutputs,
            numericTolerance,
          })

          ctx.store.recordResearchRunStep({
            projectId: ctx.projectId,
            runId: newRunId,
            actorId: ctx.principal.actorId,
            stepId: recomputeStepId,
            parentStepId: lastStepId,
            eventKind: newObsRef
              ? "observation.recorded"
              : recomputedJobId
                ? "job.linked"
                : "step.recorded",
            operationId: canonicalOpId,
            operationVersion: step.operationVersion ?? "1.0.0",
            stepStatus: "succeeded",
            params: {
              recomputedFromRunId: manifest.runId,
              recomputedFromSeq: step.seq,
              comparisonStatus: comparison.comparisonStatus,
              digestMatch: comparison.digestMatch,
              withinTolerance: comparison.withinTolerance,
              maxAbsDiff: comparison.maxAbsDiff,
            },
            inputs: step.inputs,
            outputs: stepNewOutputs,
            receiptOperationId: recomputedReceiptOpId,
            jobId: recomputedJobId,
            reviewId: null,
            observationRef: newObsRef,
            durationMs: stepDurationMs,
            errorCode: null,
            errorMessage: null,
            idempotencyKey: `${ctx.idempotencyKey}:rec:${step.seq}:${step.stepId}`,
            inputHash: sha256CanonicalJson({
              newRunId,
              recomputeStepId,
              comparison,
            }),
            recordOperationVersion: "1.0.0",
            buildOutput: ({ run, event }) => ({
              runId: run.runId,
              seq: event.seq,
            }),
          })
          lastStepId = recomputeStepId

          stepComparisons.push(
            ResearchRunRecomputeStepComparisonSchema.parse({
              sourceSeq: step.seq,
              sourceStepId: step.stepId,
              recomputedStepId: recomputeStepId,
              operationId: canonicalOpId,
              status: "recomputed",
              comparisonStatus: comparison.comparisonStatus,
              digestMatch: comparison.digestMatch,
              originalDigestSha256: comparison.originalDigestSha256,
              recomputedDigestSha256: comparison.recomputedDigestSha256,
              numericTolerance,
              withinTolerance: comparison.withinTolerance,
              maxAbsDiff: comparison.maxAbsDiff,
              metricDiffs: comparison.metricDiffs,
              originalOutputs: step.outputs,
              recomputedOutputs: stepNewOutputs,
              recomputedJobId,
              recomputedReceiptOperationId: recomputedReceiptOpId,
              message: comparison.message,
            }),
          )
        } catch (err) {
          anyFailed = true
          const errCode =
            err instanceof CoreStoreError ? err.code : "WORKER_FAILED"
          const errMsg = sanitizePublicMessage(
            err instanceof Error
              ? err.message
              : "Deterministic recompute step failed.",
            "Deterministic recompute step failed.",
          )
          ctx.store.recordResearchRunStep({
            projectId: ctx.projectId,
            runId: newRunId,
            actorId: ctx.principal.actorId,
            stepId: recomputeStepId,
            parentStepId: lastStepId,
            eventKind: "step.recorded",
            operationId: canonicalOpId,
            operationVersion: step.operationVersion ?? "1.0.0",
            stepStatus: "failed",
            params: {
              recomputedFromRunId: manifest.runId,
              recomputedFromSeq: step.seq,
            },
            inputs: step.inputs,
            outputs: [],
            receiptOperationId: null,
            jobId: null,
            reviewId: null,
            observationRef: null,
            durationMs: Math.max(0, Date.now() - stepStartMs),
            errorCode: errCode,
            errorMessage: errMsg,
            idempotencyKey: `${ctx.idempotencyKey}:rec-fail:${step.seq}:${step.stepId}`,
            inputHash: sha256CanonicalJson({
              newRunId,
              recomputeStepId,
              errCode,
            }),
            recordOperationVersion: "1.0.0",
            buildOutput: ({ run, event }) => ({
              runId: run.runId,
              seq: event.seq,
            }),
          })
          lastStepId = recomputeStepId

          stepComparisons.push(
            ResearchRunRecomputeStepComparisonSchema.parse({
              sourceSeq: step.seq,
              sourceStepId: step.stepId,
              recomputedStepId: recomputeStepId,
              operationId: canonicalOpId,
              status: "failed",
              comparisonStatus: "MISMATCH",
              digestMatch: false,
              originalDigestSha256: null,
              recomputedDigestSha256: null,
              numericTolerance,
              withinTolerance: false,
              maxAbsDiff: null,
              metricDiffs: [],
              originalOutputs: step.outputs,
              recomputedOutputs: [],
              recomputedJobId: null,
              recomputedReceiptOperationId: null,
              message: errMsg,
            }),
          )
        }
      }

      const recomputedEntries = stepComparisons.filter(
        (c) => c.status === "recomputed" || c.status === "failed",
      )
      let overallComparisonStatus:
        | "EXACT_MATCH"
        | "WITHIN_TOLERANCE"
        | "MISMATCH"
        | "NO_RECOMPUTABLE_STEPS" = "NO_RECOMPUTABLE_STEPS"
      if (recomputedEntries.length > 0) {
        if (
          anyFailed ||
          recomputedEntries.some((c) => c.comparisonStatus === "MISMATCH")
        ) {
          overallComparisonStatus = "MISMATCH"
        } else if (
          recomputedEntries.some(
            (c) => c.comparisonStatus === "WITHIN_TOLERANCE",
          )
        ) {
          overallComparisonStatus = "WITHIN_TOLERANCE"
        } else {
          overallComparisonStatus = "EXACT_MATCH"
        }
      }

      const completed = ctx.store.completeResearchRun({
        projectId: ctx.projectId,
        runId: newRunId,
        actorId: ctx.principal.actorId,
        status: anyFailed ? "partial_failure" : "completed",
        terminalReason: `Independent recompute of ${manifest.runId} (${manifestRef.id}@${manifestRef.revision}) finished with overallComparisonStatus=${overallComparisonStatus}.`,
        idempotencyKey: `${ctx.idempotencyKey}:complete-run`,
        inputHash: sha256CanonicalJson({
          newRunId,
          overallComparisonStatus,
        }),
        operationVersion: "1.0.0",
        buildOutput: ({ run }) => ({ runId: run.runId }),
      })

      return RunRecomputeOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        sourceRunId: manifest.runId,
        sourceManifestRef: manifestRef,
        sourceManifestSha256: manifestRevisionRecord.contentSha256,
        newRunId,
        newRun: completed.run,
        actorId: ctx.principal.actorId,
        engineVersion: CORE_ENGINE_VERSION,
        algorithmVersion,
        environmentVersion,
        numericTolerance,
        overallComparisonStatus,
        stepComparisons,
        recomputedOutputArtifacts,
        originalRunPreserved: true,
        approvedHeadMutated: false,
      })
    },
  })

  return registry
}

// =============================================================================
// MS-39 Helper Functions (Manifest Resolution, Auth & Deterministic Comparison)
// =============================================================================

const RECOMPUTABLE_OPERATION_MAP: Readonly<Record<string, string>> = {
  "image.slice": "image.slice",
  "observation.slice": "image.slice",
  "image.crop": "image.crop",
  "image.sample": "image.sample",
  "segmentation.overlay": "segmentation.overlay",
  "spatial.volume": "spatial.volume",
  "spatial.reconstruct": "spatial.reconstruct",
  "mesh.reconstruct": "spatial.reconstruct",
  "spatial.distance": "spatial.distance",
  "spatial.splitByPlane": "spatial.splitByPlane",
  "segmentation.union": "segmentation.union",
  "segmentation.intersect": "segmentation.intersect",
  "segmentation.subtract": "segmentation.subtract",
  "segmentation.components": "segmentation.components",
  "spatial.compareGrids": "spatial.compareGrids",
  "spatial.transformPoint": "spatial.transformPoint",
  "probe.asyncCompute": "probe.asyncCompute",
}

function resolveRecomputableOperationId(operationId: string): string | null {
  return RECOMPUTABLE_OPERATION_MAP[operationId] ?? null
}

function resolvePinnedArchiveManifest(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly runId?: string
  readonly manifest?: ArtifactRef
  readonly manifestRevision?: number
}): {
  readonly manifestRef: ArtifactRef
  readonly manifestRevisionRecord: RevisionRecord
  readonly manifest: ResearchRunManifestPayload
  readonly availableRevisions: number[]
} {
  const { store, projectId, runId, manifest, manifestRevision } = params
  let targetRef: ArtifactRef

  if (manifest) {
    const rev = store.getRevision(manifest)
    if (!rev) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Archive manifest ${manifest.id}@${manifest.revision} does not exist.`,
        {
          details: {
            reason: "ARCHIVE_MANIFEST_NOT_FOUND",
            artifactId: manifest.id,
            revision: manifest.revision,
          },
        },
      )
    }
    if (rev.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Archive manifest ${manifest.id}@${manifest.revision} does not belong to project "${projectId}".`,
        {
          details: {
            reason: "CROSS_PROJECT_ARTIFACT",
            artifactId: manifest.id,
            revision: manifest.revision,
            projectId,
          },
        },
      )
    }
    if (rev.kind !== "research-run") {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Artifact ${manifest.id}@${manifest.revision} has kind "${rev.kind}", expected "research-run".`,
        {
          details: {
            artifactId: manifest.id,
            revision: manifest.revision,
            kind: rev.kind,
          },
        },
      )
    }
    const parsed = ResearchRunManifestPayloadSchema.safeParse(rev.payload)
    if (!parsed.success) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Archive manifest ${manifest.id}@${manifest.revision} payload failed schema validation.`,
        {
          details: {
            artifactId: manifest.id,
            revision: manifest.revision,
          },
        },
      )
    }
    if (runId && parsed.data.runId !== runId) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Archive manifest ${manifest.id}@${manifest.revision} belongs to run "${parsed.data.runId}", not "${runId}".`,
        {
          details: {
            reason: "MANIFEST_RUN_MISMATCH",
            manifestRunId: parsed.data.runId,
            runId,
          },
        },
      )
    }
    const archives = store.listResearchRunArchiveRevisions(parsed.data.runId)
    const availableRevisions =
      archives.length > 0
        ? archives.map((a) => a.manifestRef.revision)
        : [manifest.revision]
    return {
      manifestRef: manifest,
      manifestRevisionRecord: rev,
      manifest: parsed.data,
      availableRevisions,
    }
  }

  if (!runId) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      'Either "runId" or "manifest" must be provided.',
    )
  }

  const run = store.getResearchRun(runId)
  if (!run) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Research run "${runId}" does not exist.`,
      { details: { reason: "RUN_NOT_FOUND", runId } },
    )
  }
  if (run.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Research run "${runId}" does not belong to project "${projectId}".`,
      { details: { reason: "CROSS_PROJECT_RUN", runId, projectId } },
    )
  }

  const archives = store.listResearchRunArchiveRevisions(runId)
  if (archives.length === 0) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Research run "${runId}" has not been archived yet.`,
      { details: { reason: "RUN_NOT_ARCHIVED", runId } },
    )
  }

  const selected =
    manifestRevision !== undefined
      ? archives.find((a) => a.manifestRef.revision === manifestRevision)
      : archives[archives.length - 1]
  if (!selected) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Archive manifest revision @${manifestRevision} does not exist for run "${runId}".`,
      {
        details: {
          reason: "ARCHIVE_MANIFEST_NOT_FOUND",
          runId,
          manifestRevision,
        },
      },
    )
  }
  targetRef = selected.manifestRef
  const rev = store.getRevision(targetRef)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Archive manifest ${targetRef.id}@${targetRef.revision} does not exist.`,
      {
        details: {
          reason: "ARCHIVE_MANIFEST_NOT_FOUND",
          artifactId: targetRef.id,
          revision: targetRef.revision,
        },
      },
    )
  }
  const parsed = ResearchRunManifestPayloadSchema.safeParse(rev.payload)
  if (!parsed.success) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Archive manifest ${targetRef.id}@${targetRef.revision} payload failed schema validation.`,
      {
        details: {
          artifactId: targetRef.id,
          revision: targetRef.revision,
        },
      },
    )
  }

  return {
    manifestRef: targetRef,
    manifestRevisionRecord: rev,
    manifest: parsed.data,
    availableRevisions: archives.map((a) => a.manifestRef.revision),
  }
}

function assertReplayHandshakeAuthorized(params: {
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly rawInput: unknown
}): void {
  const { principal, store, projectId, rawInput } = params
  if (rawInput === null || typeof rawInput !== "object") return
  const raw = rawInput as { runId?: unknown; manifest?: unknown }

  let targetRunGrantId: string | null = null
  let targetRunId: string | null = null

  const parsedManifest = ArtifactRefSchema.safeParse(raw.manifest)
  if (parsedManifest.success) {
    const rev = store.getRevision(parsedManifest.data)
    if (rev) {
      if (rev.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Archive manifest ${parsedManifest.data.id}@${parsedManifest.data.revision} does not belong to project "${projectId}".`,
          {
            details: {
              reason: "CROSS_PROJECT_ARTIFACT",
              artifactId: parsedManifest.data.id,
              revision: parsedManifest.data.revision,
              projectId,
            },
          },
        )
      }
      const parsedPayload = ResearchRunManifestPayloadSchema.safeParse(
        rev.payload,
      )
      if (parsedPayload.success) {
        targetRunId = parsedPayload.data.runId
        targetRunGrantId = parsedPayload.data.commentGrantId
      }
    }
  }

  if (typeof raw.runId === "string" && raw.runId.trim().length > 0) {
    const parsedRunId = SafeIdSchema.safeParse(raw.runId.trim())
    if (parsedRunId.success) {
      const run = store.getResearchRun(parsedRunId.data)
      if (run) {
        if (run.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Research run "${run.runId}" does not belong to project "${projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_RUN",
                runId: run.runId,
                projectId,
              },
            },
          )
        }
        targetRunId = run.runId
        targetRunGrantId = run.commentGrantId
      }
    }
  }

  const principalGrantId =
    typeof principal.commentGrantId === "string" &&
    principal.commentGrantId.trim().length > 0
      ? principal.commentGrantId.trim()
      : null
  if (principalGrantId) {
    const grant = store.getCommentGrant(principalGrantId)
    if (grant && grant.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Comment grant "${principalGrantId}" does not belong to project "${projectId}".`,
        {
          details: {
            reason: "CROSS_PROJECT_GRANT",
            grantId: principalGrantId,
            projectId,
          },
        },
      )
    }
    // Mismatched grant belonging to a different run is strictly denied (403);
    // whereas a revoked grant bound to THIS run proceeds into per-evidence PERMISSION_REVOKED diagnostics.
    if (targetRunId !== null && targetRunGrantId !== principalGrantId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal bound to comment grant "${principalGrantId}" is not authorized to replay research run "${targetRunId}".`,
        {
          details: {
            reason: "COMMENT_GRANT_MISMATCH",
            grantId: principalGrantId,
            runId: targetRunId,
            runCommentGrantId: targetRunGrantId,
          },
        },
      )
    }
  }
}

function assertRecomputeAuthorized(params: {
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly rawInput: unknown
}): void {
  const { principal, store, projectId, rawInput } = params
  if (rawInput === null || typeof rawInput !== "object") return
  const raw = rawInput as {
    runId?: unknown
    manifest?: unknown
    manifestRevision?: unknown
    newRunId?: unknown
  }

  // B2: Check existing newRunId ownership strictly BEFORE Step 2 idempotency
  if (typeof raw.newRunId === "string" && raw.newRunId.trim().length > 0) {
    const parsedNewId = SafeIdSchema.safeParse(raw.newRunId.trim())
    if (parsedNewId.success) {
      const existingNew = store.getResearchRun(parsedNewId.data)
      if (existingNew) {
        assertRunAuthorizedForPrincipal({
          principal,
          store,
          projectId,
          run: existingNew,
          actionVerb: "recompute into",
        })
      }
    }
  }

  // Enforce active, non-ask comment grant if caller is grant-bound
  const principalGrantId =
    typeof principal.commentGrantId === "string" &&
    principal.commentGrantId.trim().length > 0
      ? principal.commentGrantId.trim()
      : null
  let boundGrant: CommentGrantRecord | null = null
  if (principalGrantId) {
    const grant = store.getCommentGrant(principalGrantId)
    if (!grant || grant.status !== "active") {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Comment grant "${principalGrantId}" is inactive or missing and cannot authorize run.recompute.`,
        {
          details: {
            reason: "COMMENT_GRANT_INACTIVE",
            grantId: principalGrantId,
          },
        },
      )
    }
    if (grant.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Comment grant "${principalGrantId}" does not belong to project "${projectId}".`,
        {
          details: {
            reason: "CROSS_PROJECT_GRANT",
            grantId: principalGrantId,
            projectId,
          },
        },
      )
    }
    if (grant.intent === "ask") {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        'Principals bound to a read-only "ask" comment grant are not authorized to run independent recompute.',
        {
          details: {
            reason: "COMMENT_INTENT_WRITE_FORBIDDEN",
            grantId: grant.grantId,
            intent: "ask",
          },
        },
      )
    }
    boundGrant = grant
  }

  const effectivePrincipal = resolveEffectivePrincipalForGrant({
    principal,
    grant: boundGrant,
    actionVerb: "recompute",
  })

  // Validate source manifest or source run ownership, grant binding, and segment scope BEFORE idempotency
  const parsedManifest = ArtifactRefSchema.safeParse(raw.manifest)
  if (parsedManifest.success) {
    const rev = store.getRevision(parsedManifest.data)
    if (rev) {
      if (rev.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Archive manifest ${parsedManifest.data.id}@${parsedManifest.data.revision} does not belong to project "${projectId}".`,
          {
            details: {
              reason: "CROSS_PROJECT_ARTIFACT",
              artifactId: parsedManifest.data.id,
              revision: parsedManifest.data.revision,
              projectId,
            },
          },
        )
      }
      if (rev.kind === "research-run") {
        const parsedPayload = ResearchRunManifestPayloadSchema.safeParse(
          rev.payload,
        )
        if (
          parsedPayload.success &&
          boundGrant &&
          parsedPayload.data.commentGrantId !== boundGrant.grantId
        ) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Principal bound to comment grant "${boundGrant.grantId}" cannot recompute run "${parsedPayload.data.runId}".`,
            {
              details: {
                reason: "COMMENT_GRANT_MISMATCH",
                grantId: boundGrant.grantId,
                runId: parsedPayload.data.runId,
                runCommentGrantId: parsedPayload.data.commentGrantId,
              },
            },
          )
        }
        assertRevisionSegmentsAuthorizedForPrincipal({
          principal: effectivePrincipal,
          store,
          rev,
          actionVerb: "recompute",
        })
      }
    }
  }

  if (typeof raw.runId === "string" && raw.runId.trim().length > 0) {
    const parsedRunId = SafeIdSchema.safeParse(raw.runId.trim())
    if (parsedRunId.success) {
      const run = store.getResearchRun(parsedRunId.data)
      if (run) {
        if (run.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Research run "${run.runId}" does not belong to project "${projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_RUN",
                runId: run.runId,
                projectId,
              },
            },
          )
        }
        if (boundGrant && run.commentGrantId !== boundGrant.grantId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Principal bound to comment grant "${boundGrant.grantId}" cannot recompute run "${run.runId}".`,
            {
              details: {
                reason: "COMMENT_GRANT_MISMATCH",
                grantId: boundGrant.grantId,
                runId: run.runId,
                runCommentGrantId: run.commentGrantId,
              },
            },
          )
        }
        if (getPrincipalAllowedSegments(effectivePrincipal) !== null) {
          for (const pinned of run.inputRevisions) {
            if (pinned.segmentIds.length > 0) {
              assertSegmentsAllowedForPrincipal(
                effectivePrincipal,
                pinned.segmentIds,
                "recompute",
              )
            }
            assertArtifactRefAuthorizedForRun({
              principal: effectivePrincipal,
              store,
              projectId,
              artifact: pinned.artifact,
              requireExists: false,
              actionVerb: "recompute",
            })
          }
          const latestArchive = store.getLatestResearchRunArchiveRef(run.runId)
          if (latestArchive) {
            const archRev = store.getRevision(latestArchive)
            if (archRev) {
              assertRevisionSegmentsAuthorizedForPrincipal({
                principal: effectivePrincipal,
                store,
                rev: archRev,
                actionVerb: "recompute",
              })
            }
          }
        }
      }
    }
  }
}

const STRIP_OUTPUT_ID_KEYS = new Set([
  "artifactId",
  "measurementArtifactId",
  "meshArtifactId",
  "outputArtifactId",
  "targetArtifactId",
  "expectedOutput",
  "expectedOutputDigestSha256",
])

function buildDeterministicRecomputeInput(params: {
  readonly store: WorkspaceStore
  readonly manifest: ResearchRunManifestPayload
  readonly step: ResearchRunArchiveStepRecord
  readonly canonicalOpId: string
  readonly obsEvidence: ResearchRunManifestPayload["observationEvidence"][number] | null
}): Record<string, unknown> {
  const { store, manifest, step, canonicalOpId, obsEvidence } = params
  const merged: Record<string, unknown> = {}

  // 1. Prefer original persisted job.input if step linked a job (contains exact validated parameters)
  if (step.jobId) {
    const job = store.getJob(step.jobId)
    if (job?.input && typeof job.input === "object") {
      for (const [k, v] of Object.entries(job.input)) {
        if (!STRIP_OUTPUT_ID_KEYS.has(k)) {
          merged[k] = v
        }
      }
    }
  }

  // 2. Merge deterministic reconstruction recipe params if present
  if (obsEvidence?.reconstructionRecipe?.params) {
    for (const [k, v] of Object.entries(
      obsEvidence.reconstructionRecipe.params,
    )) {
      if (merged[k] === undefined && !STRIP_OUTPUT_ID_KEYS.has(k)) {
        merged[k] = v
      }
    }
  }

  // 3. Merge step.params (without overwriting job.input keys or forcing output artifact IDs)
  for (const [k, v] of Object.entries(step.params)) {
    if (merged[k] === undefined && !STRIP_OUTPUT_ID_KEYS.has(k)) {
      merged[k] = v
    }
  }

  // 4. Fill missing pinned source artifact references from step.inputs / manifest.inputRevisions
  const findRefByKind = (kind: string): ArtifactRef | undefined => {
    for (const ref of step.inputs) {
      const rev = store.getRevision(ref)
      if (rev?.kind === kind) return ref
    }
    const pinned = manifest.inputRevisions.find((r) => r.kind === kind)
    return pinned?.artifact
  }

  if (
    canonicalOpId === "image.slice" ||
    canonicalOpId === "image.crop" ||
    canonicalOpId === "image.sample" ||
    canonicalOpId === "segmentation.overlay"
  ) {
    if (merged.volume === undefined) {
      const volRef = findRefByKind("volume")
      if (volRef) merged.volume = volRef
    }
    if (
      canonicalOpId === "segmentation.overlay" &&
      merged.segmentation === undefined
    ) {
      const segRef = findRefByKind("segmentation")
      if (segRef) merged.segmentation = segRef
    }
    if (merged.plane === undefined && obsEvidence?.spatialMapping.plane) {
      merged.plane = obsEvidence.spatialMapping.plane
    }
    if (
      merged.sliceIndex === undefined &&
      obsEvidence?.spatialMapping.sliceIndex !== null &&
      obsEvidence?.spatialMapping.sliceIndex !== undefined
    ) {
      merged.sliceIndex = obsEvidence.spatialMapping.sliceIndex
    }
  }

  if (
    canonicalOpId === "spatial.volume" ||
    canonicalOpId === "spatial.reconstruct" ||
    canonicalOpId === "spatial.splitByPlane" ||
    canonicalOpId === "segmentation.components"
  ) {
    if (merged.segmentation === undefined) {
      const segRef = findRefByKind("segmentation")
      if (segRef) merged.segmentation = segRef
    }
  }

  return merged
}

function extractOutputArtifactRefsFromResult(
  result: Record<string, unknown>,
): ArtifactRef[] {
  const refs: ArtifactRef[] = []
  const seen = new Set<string>()
  const pushIfRef = (candidate: unknown) => {
    const parsed = ArtifactRefSchema.safeParse(candidate)
    if (parsed.success) {
      const key = `${parsed.data.id}@${parsed.data.revision}`
      if (!seen.has(key)) {
        seen.add(key)
        refs.push(parsed.data)
      }
    }
  }

  for (const key of [
    "artifact",
    "measurement",
    "mesh",
    "segmentation",
    "componentSegmentation",
    "annotation",
    "outputArtifact",
    "resultArtifact",
  ]) {
    if (result[key] !== undefined) {
      pushIfRef(result[key])
    }
  }
  if (Array.isArray(result.outputs)) {
    for (const item of result.outputs) {
      pushIfRef(item)
    }
  }
  return refs
}

const NON_METRIC_STRIP_KEYS = new Set([
  "artifactId",
  "id",
  "revision",
  "operationId",
  "measurementId",
  "observationId",
  "createdAt",
  "updatedAt",
  "computedAt",
  "completedAt",
  "archivedAt",
  "provenance",
  "jobId",
  "receiptOperationId",
])

function stripVolatileKeysForCanonicalComparison(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripVolatileKeysForCanonicalComparison(item))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (NON_METRIC_STRIP_KEYS.has(k)) continue
    out[k] = stripVolatileKeysForCanonicalComparison(v)
  }
  return out
}

function collectNumericMetrics(
  value: unknown,
  prefix: string,
  target: Map<string, number>,
): void {
  if (typeof value === "number" && Number.isFinite(value)) {
    target.set(prefix, value)
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      collectNumericMetrics(value[i], `${prefix}[${i}]`, target)
    }
    return
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (NON_METRIC_STRIP_KEYS.has(k) || k === "schemaVersion") continue
      collectNumericMetrics(v, prefix ? `${prefix}.${k}` : k, target)
    }
  }
}

function compareRecomputedStepResult(params: {
  readonly store: WorkspaceStore
  readonly step: ResearchRunArchiveStepRecord
  readonly obsEvidence: ResearchRunManifestPayload["observationEvidence"][number] | null
  readonly recomputedResult: Record<string, unknown>
  readonly recomputedOutputs: readonly ArtifactRef[]
  readonly numericTolerance: number
}): {
  readonly comparisonStatus: RecomputeComparisonStatus
  readonly digestMatch: boolean
  readonly originalDigestSha256: string | null
  readonly recomputedDigestSha256: string | null
  readonly withinTolerance: boolean
  readonly maxAbsDiff: number | null
  readonly metricDiffs: ResearchRunRecomputeMetricDiff[]
  readonly message: string
} {
  const {
    store,
    step,
    obsEvidence,
    recomputedResult,
    recomputedOutputs,
    numericTolerance,
  } = params

  // Case 1: Observation image comparison (compare pinned PNG SHA-256 + pixel-center LPS geometry)
  const recomputedImage = recomputedResult.image as
    | { sha256?: string }
    | undefined
  if (obsEvidence?.pinnedAsset && typeof recomputedImage?.sha256 === "string") {
    const origSha = obsEvidence.pinnedAsset.sha256
    const newSha = recomputedImage.sha256
    const digestMatch = origSha === newSha
    const origNums = new Map<string, number>()
    const newNums = new Map<string, number>()
    if (obsEvidence.spatialMapping.originLPS) {
      collectNumericMetrics(
        {
          originLPS: obsEvidence.spatialMapping.originLPS,
          stepULPS: obsEvidence.spatialMapping.stepULPS,
          stepVLPS: obsEvidence.spatialMapping.stepVLPS,
        },
        "spatial",
        origNums,
      )
      collectNumericMetrics(
        {
          originLPS: recomputedResult.originLPS,
          stepULPS: recomputedResult.stepULPS,
          stepVLPS: recomputedResult.stepVLPS,
        },
        "spatial",
        newNums,
      )
    }
    const metricDiffs: ResearchRunRecomputeMetricDiff[] = []
    let maxAbsDiff = 0
    for (const [k, origVal] of origNums) {
      const newVal = newNums.get(k)
      if (newVal === undefined) continue
      const absDiff = Math.abs(newVal - origVal)
      if (absDiff > maxAbsDiff) maxAbsDiff = absDiff
      metricDiffs.push(
        ResearchRunRecomputeMetricDiffSchema.parse({
          metricPath: k,
          originalValue: origVal,
          recomputedValue: newVal,
          absDiff,
          withinTolerance: absDiff <= numericTolerance,
        }),
      )
    }
    const comparisonStatus: RecomputeComparisonStatus = digestMatch
      ? "EXACT_MATCH"
      : "MISMATCH"
    return {
      comparisonStatus,
      digestMatch,
      originalDigestSha256: origSha,
      recomputedDigestSha256: newSha,
      withinTolerance: digestMatch,
      maxAbsDiff: digestMatch ? 0 : maxAbsDiff,
      metricDiffs,
      message: digestMatch
        ? `Recomputed observation image matched archived SHA-256 exactly (${newSha.slice(0, 12)}...).`
        : `Recomputed observation image SHA-256 (${newSha.slice(0, 12)}...) differed from archived digest (${origSha.slice(0, 12)}...).`,
    }
  }

  // Case 2: Artifact-producing deterministic operation comparison
  const origRef = step.outputs[0]
  const newRef = recomputedOutputs[0]
  if (origRef && newRef) {
    const origRev = store.getRevision(origRef)
    const newRev = store.getRevision(newRef)
    if (origRev && newRev) {
      const origCanonical = stripVolatileKeysForCanonicalComparison(
        origRev.payload,
      )
      const newCanonical = stripVolatileKeysForCanonicalComparison(
        newRev.payload,
      )
      const origPayloadDigest = sha256CanonicalJson(origCanonical)
      const newPayloadDigest = sha256CanonicalJson(newCanonical)

      const origAssetSha = origRev.assets[0]?.sha256 ?? null
      const newAssetSha = newRev.assets[0]?.sha256 ?? null
      const binaryExact =
        origAssetSha !== null &&
        newAssetSha !== null &&
        origAssetSha === newAssetSha
      const payloadExact = origPayloadDigest === newPayloadDigest
      const digestMatch =
        origRev.kind === "measurement"
          ? payloadExact
          : binaryExact && payloadExact

      const origNums = new Map<string, number>()
      const newNums = new Map<string, number>()
      collectNumericMetrics(origCanonical, "", origNums)
      collectNumericMetrics(newCanonical, "", newNums)

      const metricDiffs: ResearchRunRecomputeMetricDiff[] = []
      let maxAbsDiff: number | null = null
      let allWithinTol = true
      for (const [k, origVal] of origNums) {
        const newVal = newNums.get(k)
        if (newVal === undefined) {
          allWithinTol = false
          continue
        }
        const absDiff = Math.abs(newVal - origVal)
        if (maxAbsDiff === null || absDiff > maxAbsDiff) {
          maxAbsDiff = absDiff
        }
        const ok = absDiff <= numericTolerance
        if (!ok) allWithinTol = false
        metricDiffs.push(
          ResearchRunRecomputeMetricDiffSchema.parse({
            metricPath: k,
            originalValue: origVal,
            recomputedValue: newVal,
            absDiff,
            withinTolerance: ok,
          }),
        )
      }

      let comparisonStatus: RecomputeComparisonStatus
      if (digestMatch && (maxAbsDiff === null || maxAbsDiff === 0)) {
        comparisonStatus = "EXACT_MATCH"
      } else if (
        metricDiffs.length > 0 &&
        allWithinTol &&
        maxAbsDiff !== null &&
        maxAbsDiff <= numericTolerance
      ) {
        comparisonStatus = "WITHIN_TOLERANCE"
      } else {
        comparisonStatus = "MISMATCH"
      }

      return {
        comparisonStatus,
        digestMatch,
        originalDigestSha256:
          origRev.kind === "measurement"
            ? origPayloadDigest
            : (origAssetSha ?? origPayloadDigest),
        recomputedDigestSha256:
          newRev.kind === "measurement"
            ? newPayloadDigest
            : (newAssetSha ?? newPayloadDigest),
        withinTolerance:
          comparisonStatus === "EXACT_MATCH" ||
          comparisonStatus === "WITHIN_TOLERANCE",
        maxAbsDiff: maxAbsDiff ?? (digestMatch ? 0 : null),
        metricDiffs,
        message:
          comparisonStatus === "EXACT_MATCH"
            ? `Recomputed ${newRev.kind} matched archived digest exactly.`
            : comparisonStatus === "WITHIN_TOLERANCE"
              ? `Recomputed ${newRev.kind} matched within declared numeric tolerance ${numericTolerance} (maxAbsDiff=${maxAbsDiff}).`
              : `Recomputed ${newRev.kind} differed beyond tolerance ${numericTolerance} (maxAbsDiff=${maxAbsDiff ?? "n/a"}).`,
      }
    }
  }

  // Case 3: Pure sync deterministic operation (e.g. image.sample, spatial.compareGrids, spatial.transformPoint)
  const newCanonical = stripVolatileKeysForCanonicalComparison(recomputedResult)
  const newDigest = sha256CanonicalJson(newCanonical)

  // Resolve archived output baseline (NEVER compare output digest against input reconstructionRecipe digest)
  let origCanonical: unknown = null
  let expectedDigest: string | null = step.outputResultDigestSha256 ?? null

  if (step.receiptOperationId) {
    const linkedReceipt = store.getOperationReceiptById(step.receiptOperationId)
    if (linkedReceipt?.result) {
      origCanonical = stripVolatileKeysForCanonicalComparison(
        linkedReceipt.result,
      )
      expectedDigest = expectedDigest ?? sha256CanonicalJson(origCanonical)
    }
  }
  if (
    origCanonical === null &&
    step.params.expectedOutput !== undefined &&
    step.params.expectedOutput !== null &&
    typeof step.params.expectedOutput === "object"
  ) {
    origCanonical = stripVolatileKeysForCanonicalComparison(
      step.params.expectedOutput,
    )
    expectedDigest = expectedDigest ?? sha256CanonicalJson(origCanonical)
  }
  if (
    expectedDigest === null &&
    typeof step.params.expectedOutputDigestSha256 === "string" &&
    /^[0-9a-f]{64}$/.test(step.params.expectedOutputDigestSha256)
  ) {
    expectedDigest = step.params.expectedOutputDigestSha256
  }

  const metricDiffs: ResearchRunRecomputeMetricDiff[] = []
  let maxAbsDiff: number | null = null
  let allWithinTol = true
  if (origCanonical !== null) {
    const origNums = new Map<string, number>()
    const newNums = new Map<string, number>()
    collectNumericMetrics(origCanonical, "", origNums)
    collectNumericMetrics(newCanonical, "", newNums)
    for (const [k, origVal] of origNums) {
      const newVal = newNums.get(k)
      if (newVal === undefined) {
        allWithinTol = false
        continue
      }
      const absDiff = Math.abs(newVal - origVal)
      if (maxAbsDiff === null || absDiff > maxAbsDiff) {
        maxAbsDiff = absDiff
      }
      const ok = absDiff <= numericTolerance
      if (!ok) allWithinTol = false
      metricDiffs.push(
        ResearchRunRecomputeMetricDiffSchema.parse({
          metricPath: k,
          originalValue: origVal,
          recomputedValue: newVal,
          absDiff,
          withinTolerance: ok,
        }),
      )
    }
  }

  if (expectedDigest === null && origCanonical === null) {
    return {
      comparisonStatus: "MISMATCH",
      digestMatch: false,
      originalDigestSha256: null,
      recomputedDigestSha256: newDigest,
      withinTolerance: false,
      maxAbsDiff: null,
      metricDiffs: [],
      message: `No archived output baseline or digest was recorded for step "${step.stepId}" (${step.operationId}) to verify against recomputed output.`,
    }
  }

  const digestMatch = expectedDigest !== null && expectedDigest === newDigest
  let comparisonStatus: RecomputeComparisonStatus
  if (digestMatch && (maxAbsDiff === null || maxAbsDiff === 0)) {
    comparisonStatus = "EXACT_MATCH"
  } else if (
    metricDiffs.length > 0 &&
    allWithinTol &&
    maxAbsDiff !== null &&
    maxAbsDiff <= numericTolerance
  ) {
    comparisonStatus = "WITHIN_TOLERANCE"
  } else {
    comparisonStatus = "MISMATCH"
  }

  return {
    comparisonStatus,
    digestMatch,
    originalDigestSha256: expectedDigest,
    recomputedDigestSha256: newDigest,
    withinTolerance:
      comparisonStatus === "EXACT_MATCH" ||
      comparisonStatus === "WITHIN_TOLERANCE",
    maxAbsDiff: maxAbsDiff ?? (digestMatch ? 0 : null),
    metricDiffs,
    message:
      comparisonStatus === "EXACT_MATCH"
        ? `Recomputed ${step.operationId} output matched archived digest exactly.`
        : comparisonStatus === "WITHIN_TOLERANCE"
          ? `Recomputed ${step.operationId} output matched within declared numeric tolerance ${numericTolerance} (maxAbsDiff=${maxAbsDiff}).`
          : `Recomputed ${step.operationId} output differed from archived baseline (expected=${expectedDigest?.slice(0, 12) ?? "none"}, actual=${newDigest.slice(0, 12)}).`,
  }
}
