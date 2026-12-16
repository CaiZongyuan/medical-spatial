import {
  type ArtifactRef,
  ArtifactRefSchema,
  type AuthPrincipal,
  type CommentGrantRecord,
  type ResearchRunBudget,
  ResearchRunBudgetSchema,
  type ResearchRunEventRecord,
  type ResearchRunInputRevision,
  ResearchRunInputRevisionInputSchema,
  ResearchRunInputRevisionSchema,
  ResearchRunObservationRefSchema,
  type ResearchRunRecord,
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
  type RunRecordStepInput,
  RunRecordStepInputSchema,
  type RunRecordStepOutput,
  RunRecordStepOutputSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SafeIdSchema,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "./errors.js"
import type { OperationRegistry } from "./operation-registry.js"
import {
  assertAssetSegmentsAuthorizedForPrincipal,
  assertReviewSegmentsAuthorizedForPrincipal,
  assertRevisionSegmentsAuthorizedForPrincipal,
  assertSegmentsAllowedForPrincipal,
  getPrincipalAllowedSegments,
} from "./segment-scope.js"
import type { WorkspaceStore } from "./store.js"

function resolveEffectivePrincipalForGrant(params: {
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

function assertArtifactRefAuthorizedForRun(params: {
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly artifact: ArtifactRef
  readonly requireExists: boolean
  readonly actionVerb: string
}): void {
  const { principal, store, projectId, artifact, requireExists, actionVerb } =
    params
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
  assertRevisionSegmentsAuthorizedForPrincipal({
    principal,
    store,
    rev,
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
      assertReviewSegmentsAuthorizedForPrincipal({
        principal: effectivePrincipal,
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
        assertReviewSegmentsAuthorizedForPrincipal({
          principal: effectivePrincipal,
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
        principal: effectivePrincipal,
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
}): {
  readonly commentId: string | null
  readonly deliveryId: string | null
  readonly commentGrantId: string | null
  readonly grant: CommentGrantRecord | null
  readonly effectivePrincipal: AuthPrincipal
} {
  const { principal, store, projectId, requireExists } = params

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
            assertReviewSegmentsAuthorizedForPrincipal({
              principal: effectivePrincipal,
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
        assertReviewSegmentsAuthorizedForPrincipal({
          principal: effectivePrincipal,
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

  return registry
}
