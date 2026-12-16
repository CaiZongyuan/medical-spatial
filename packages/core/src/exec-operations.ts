import { randomUUID } from "node:crypto"
import {
  type AuthPrincipal,
  type CommentGrantRecord,
  type ExecAuthorizationCard,
  type ExecCancelInput,
  ExecCancelInputSchema,
  type ExecCancelOutput,
  ExecCancelOutputSchema,
  type ExecDecideAuthorizationInput,
  ExecDecideAuthorizationInputSchema,
  type ExecDecideAuthorizationOutput,
  ExecDecideAuthorizationOutputSchema,
  type ExecEnvironmentLock,
  type ExecExecutorStatus,
  ExecExecutorStatusSchema,
  type ExecExpectedOutputKind,
  type ExecGetAvailabilityInput,
  ExecGetAvailabilityInputSchema,
  type ExecGetAvailabilityOutput,
  ExecGetAvailabilityOutputSchema,
  type ExecInputScope,
  type ExecInputScopeInput,
  ExecInputScopeInputSchema,
  ExecInputScopeSchema,
  type ExecInspectAuthorizationInput,
  ExecInspectAuthorizationInputSchema,
  type ExecInspectAuthorizationOutput,
  ExecInspectAuthorizationOutputSchema,
  type ExecListAuthorizationsInput,
  ExecListAuthorizationsInputSchema,
  type ExecListAuthorizationsOutput,
  ExecListAuthorizationsOutputSchema,
  type ExecPinnedInputRevision,
  type ExecRequestAuthorizationInput,
  ExecRequestAuthorizationInputSchema,
  type ExecRequestAuthorizationOutput,
  ExecRequestAuthorizationOutputSchema,
  type ExecResourceBudget,
  ExecResourceBudgetSchema,
  type ExecRunInput,
  ExecRunInputSchema,
  type ExecRunOutput,
  ExecRunOutputSchema,
  type ExecWriteIntent,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SafeIdSchema,
  isHumanPrincipal,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import { sha256Bytes, sha256CanonicalJson } from "./canonical.js"
import { CoreStoreError } from "./errors.js"
import {
  type ExecExecutorAvailabilityResult,
  type ResearchExecutorAdapter,
} from "./exec-adapter.js"
import { buildExecDataStageBridge } from "./exec-data-bridge.js"
import { resolveDefaultResearchExecutorAdapter } from "./exec-isolated-adapter.js"
import type { OperationRegistry } from "./operation-registry.js"
import {
  assertRunAuthorizedForPrincipal,
  resolveEffectivePrincipalForGrant,
} from "./run-operations.js"
import {
  assertRevisionSegmentsAuthorizedForPrincipal,
  assertSegmentsAllowedForPrincipal,
  getPrincipalAllowedSegments,
} from "./segment-scope.js"
import type { WorkspaceStore } from "./store.js"

export interface ExecOperationsOptions {
  readonly researchExecutorAdapter?: ResearchExecutorAdapter
  readonly nowMs?: () => number
  readonly now?: () => string
}

export function computeExecCodeSha256(codeSource: string): {
  readonly sha256: string
  readonly byteLength: number
} {
  const bytes = new TextEncoder().encode(codeSource)
  return {
    sha256: sha256Bytes(bytes),
    byteLength: bytes.byteLength,
  }
}

export function computeExecBindingDigest(params: {
  readonly projectId: string
  readonly runId: string
  readonly codeSha256: string
  readonly lockfileSha256: string
  readonly inputScope: ExecInputScope
  readonly resourceBudget: ExecResourceBudget
}): string {
  const normalizedRevisions = [...params.inputScope.inputRevisions]
    .map((r) => ({
      id: r.id,
      revision: r.revision,
      contentDigestSha256: r.contentDigestSha256,
    }))
    .sort((a, b) =>
      a.id !== b.id ? a.id.localeCompare(b.id) : a.revision - b.revision,
    )

  const normalizedSegments = [
    ...new Set(params.inputScope.allowedSegments),
  ].sort()

  return sha256CanonicalJson({
    projectId: params.projectId,
    runId: params.runId,
    codeSha256: params.codeSha256,
    lockfileSha256: params.lockfileSha256,
    inputScope: {
      inputRevisions: normalizedRevisions,
      allowedSegments: normalizedSegments,
      roiBoundsIjk: params.inputScope.roiBoundsIjk ?? null,
      roiBoundsLPS: params.inputScope.roiBoundsLPS ?? null,
      readOnlyInputs: true,
      writeIntent: params.inputScope.writeIntent,
    },
    resourceBudget: {
      maxDurationMs: params.resourceBudget.maxDurationMs,
      maxMemoryBytes: params.resourceBudget.maxMemoryBytes,
      maxCpuCores: params.resourceBudget.maxCpuCores,
      maxOutputBytes: params.resourceBudget.maxOutputBytes,
      networkDisabled: true,
    },
    writeIntent: params.inputScope.writeIntent,
  })
}

function toExecExecutorStatus(
  probe: ExecExecutorAvailabilityResult,
): ExecExecutorStatus {
  return ExecExecutorStatusSchema.parse({
    availability: probe.available ? "available" : "unavailable",
    sandboxKind: probe.sandboxKind || (probe.available ? "mock" : "unavailable"),
    reason: probe.available
      ? null
      : sanitizePublicMessage(
          probe.reason ??
            "Isolated research Python executor is unavailable; only code draft inspection and export are permitted.",
          "Isolated research Python executor is unavailable.",
        ),
    ...(probe.platform !== undefined ? { platform: probe.platform } : {}),
    ...(probe.enforcedControls !== undefined
      ? { enforcedControls: [...probe.enforcedControls] }
      : {}),
    ...(probe.unsupportedControls !== undefined
      ? { unsupportedControls: [...probe.unsupportedControls] }
      : {}),
    ...(probe.environmentLock !== undefined
      ? { environmentLock: probe.environmentLock }
      : {}),
  })
}

function withLiveExecutorStatus(
  card: ExecAuthorizationCard,
  liveStatus: ExecExecutorStatus,
): ExecAuthorizationCard {
  return {
    ...card,
    executorAvailability: liveStatus.availability,
    executorStatus: liveStatus,
  }
}

function assertHumanExecApprover(
  principal: AuthPrincipal,
  operationId: string,
): void {
  if (!isHumanPrincipal(principal) || Boolean(principal.commentGrantId)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Operation "${operationId}" requires an authenticated human principal without agent comment-grant delegation (actorType="${principal.actorType ?? "unspecified"}"). Agents and service principals can never approve or decide research execution authorizations.`,
      {
        details: {
          reason: "HUMAN_APPROVER_REQUIRED",
          actorId: principal.actorId,
          actorType: principal.actorType ?? "unspecified",
          hasCommentGrant: Boolean(principal.commentGrantId),
          operationId,
        },
        suggestions: [
          "Authenticate as an authorized human reviewer (actorType='human') to approve, reject, save draft, or revoke an execution authorization card.",
        ],
      },
    )
  }
}

function assertAskIntentWriteIsolation(params: {
  readonly grant: CommentGrantRecord | null
  readonly writeIntent: ExecWriteIntent
  readonly expectedOutputKind?: ExecExpectedOutputKind
  readonly operationId: string
}): void {
  const { grant, writeIntent, expectedOutputKind, operationId } = params
  if (!grant || grant.intent !== "ask") return
  if (
    writeIntent === "draft_candidate" ||
    expectedOutputKind === "draft-candidate"
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Ask-intent comment grant "${grant.grantId}" is strictly read-only and cannot obtain write permission (writeIntent="${writeIntent}") through a research execution authorization card.`,
      {
        details: {
          reason: "ASK_INTENT_READ_ONLY",
          grantId: grant.grantId,
          commentId: grant.commentId,
          intent: grant.intent,
          writeIntent,
          ...(expectedOutputKind ? { expectedOutputKind } : {}),
          operationId,
        },
        suggestions: [
          'Use writeIntent="read_only_stats" for ask-intent research calculations, or obtain an explicit edit-intent comment grant for draft candidates.',
        ],
      },
    )
  }
}

function resolveExecCommentGrant(params: {
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly inputCommentGrantId?: string | null
  readonly runCommentGrantId?: string | null
  readonly hasRun?: boolean
  readonly requireActive: boolean
  readonly actionVerb: string
}): {
  readonly commentGrantId: string | null
  readonly grant: CommentGrantRecord | null
  readonly effectivePrincipal: AuthPrincipal
} {
  const {
    principal,
    store,
    projectId,
    inputCommentGrantId,
    runCommentGrantId,
    hasRun = false,
    requireActive,
    actionVerb,
  } = params

  const principalGrantId =
    typeof principal.commentGrantId === "string" &&
    principal.commentGrantId.trim().length > 0
      ? principal.commentGrantId.trim()
      : null
  const cleanInputGrantId =
    typeof inputCommentGrantId === "string" &&
    inputCommentGrantId.trim().length > 0
      ? inputCommentGrantId.trim()
      : null
  const cleanRunGrantId =
    typeof runCommentGrantId === "string" &&
    runCommentGrantId.trim().length > 0
      ? runCommentGrantId.trim()
      : null

  if (
    principalGrantId !== null &&
    cleanInputGrantId !== null &&
    principalGrantId !== cleanInputGrantId
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Input commentGrantId "${cleanInputGrantId}" does not match principal commentGrantId "${principalGrantId}".`,
      {
        details: {
          reason: "COMMENT_GRANT_MISMATCH",
          principalGrantId,
          inputGrantId: cleanInputGrantId,
        },
      },
    )
  }

  const effectiveGrantId =
    principalGrantId ?? cleanInputGrantId ?? cleanRunGrantId

  if (
    principalGrantId !== null &&
    (hasRun || cleanRunGrantId !== null) &&
    principalGrantId !== cleanRunGrantId
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Research run is bound to comment grant "${cleanRunGrantId ?? "none"}", which does not match principal commentGrantId "${principalGrantId}".`,
      {
        details: {
          reason: "COMMENT_GRANT_MISMATCH",
          principalGrantId,
          runCommentGrantId: cleanRunGrantId,
        },
      },
    )
  }

  if (
    cleanInputGrantId !== null &&
    (hasRun || cleanRunGrantId !== null) &&
    cleanInputGrantId !== cleanRunGrantId
  ) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Input commentGrantId "${cleanInputGrantId}" does not match research run comment grant "${cleanRunGrantId ?? "none"}".`,
      {
        details: {
          reason: "COMMENT_GRANT_MISMATCH",
          inputGrantId: cleanInputGrantId,
          runCommentGrantId: cleanRunGrantId,
        },
      },
    )
  }

  if (!effectiveGrantId) {
    return {
      commentGrantId: null,
      grant: null,
      effectivePrincipal: principal,
    }
  }

  const grant = store.getCommentGrant(effectiveGrantId)
  if (!grant) {
    throw new CoreStoreError(
      principalGrantId ? "PERMISSION_DENIED" : "RESOURCE_NOT_FOUND",
      `Comment authorization grant "${effectiveGrantId}" does not exist.`,
      {
        details: {
          reason: "COMMENT_GRANT_NOT_FOUND",
          grantId: effectiveGrantId,
        },
      },
    )
  }

  if (grant.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Comment grant "${effectiveGrantId}" does not belong to project "${projectId}".`,
      {
        details: {
          reason: "CROSS_PROJECT_GRANT",
          grantId: effectiveGrantId,
          projectId,
        },
      },
    )
  }

  if (requireActive && grant.status !== "active") {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Comment grant "${effectiveGrantId}" has status "${grant.status}" and is no longer active.`,
      {
        details: {
          reason: "COMMENT_GRANT_INACTIVE",
          grantId: effectiveGrantId,
          status: grant.status,
        },
      },
    )
  }

  const effectivePrincipal = resolveEffectivePrincipalForGrant({
    principal,
    grant,
    actionVerb,
  })

  return {
    commentGrantId: effectiveGrantId,
    grant,
    effectivePrincipal,
  }
}

function resolveAndVerifyPinnedInputScope(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly effectivePrincipal: AuthPrincipal
  readonly inputScope: ExecInputScopeInput
  readonly requireExists: boolean
  readonly actionVerb: string
}): ExecInputScope {
  const {
    store,
    projectId,
    effectivePrincipal,
    inputScope,
    requireExists,
    actionVerb,
  } = params

  const allowedSegments = inputScope.allowedSegments ?? []
  if (allowedSegments.length > 0) {
    assertSegmentsAllowedForPrincipal(
      effectivePrincipal,
      allowedSegments,
      actionVerb,
    )
  }

  const pinnedRevisions: ExecPinnedInputRevision[] = []
  for (const item of inputScope.inputRevisions) {
    const rev = store.getRevision({ id: item.id, revision: item.revision })
    if (!rev) {
      if (requireExists) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Input revision ${item.id}@${item.revision} does not exist.`,
          {
            details: {
              reason: "ARTIFACT_NOT_FOUND",
              artifactId: item.id,
              revision: item.revision,
            },
          },
        )
      }
      continue
    }
    if (rev.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Input revision ${item.id}@${item.revision} does not belong to project "${projectId}".`,
        {
          details: {
            reason: "CROSS_PROJECT_ARTIFACT",
            artifactId: item.id,
            revision: item.revision,
            projectId,
          },
        },
      )
    }
    assertRevisionSegmentsAuthorizedForPrincipal({
      principal: effectivePrincipal,
      store,
      rev,
      actionVerb,
    })

    if (
      item.contentDigestSha256 &&
      item.contentDigestSha256 !== rev.contentSha256
    ) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Pinned input revision ${item.id}@${item.revision} content digest does not match stored revision digest.`,
        {
          details: {
            reason: "EXEC_BINDING_MISMATCH",
            artifactId: item.id,
            revision: item.revision,
            expectedContentDigestSha256: rev.contentSha256,
            providedContentDigestSha256: item.contentDigestSha256,
          },
        },
      )
    }

    pinnedRevisions.push({
      id: rev.id,
      revision: rev.revision,
      kind: rev.kind,
      contentDigestSha256: rev.contentSha256,
    })
  }

  const normalizedRevisions = [...pinnedRevisions].sort((a, b) =>
    a.id !== b.id ? a.id.localeCompare(b.id) : a.revision - b.revision,
  )
  const normalizedSegments = [...new Set(allowedSegments)].sort()

  return ExecInputScopeSchema.parse({
    inputRevisions: normalizedRevisions,
    allowedSegments: normalizedSegments,
    roiBoundsIjk: inputScope.roiBoundsIjk ?? null,
    roiBoundsLPS: inputScope.roiBoundsLPS ?? null,
    readOnlyInputs: true,
    writeIntent: inputScope.writeIntent ?? "read_only_stats",
  })
}

function assertCardScopeAuthorizedForPrincipal(params: {
  readonly card: ExecAuthorizationCard
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly actionVerb: string
}): void {
  const { card, principal, store, projectId, actionVerb } = params
  if (card.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Execution authorization "${card.authorizationId}" does not belong to project "${projectId}".`,
      {
        details: {
          reason: "CROSS_PROJECT_AUTHORIZATION",
          authorizationId: card.authorizationId,
          projectId,
        },
      },
    )
  }

  const grantId =
    (typeof principal.commentGrantId === "string" &&
    principal.commentGrantId.trim().length > 0
      ? principal.commentGrantId.trim()
      : null) ?? card.commentGrantId
  const grant = grantId ? store.getCommentGrant(grantId) : null
  const effectivePrincipal = resolveEffectivePrincipalForGrant({
    principal,
    grant,
    actionVerb,
  })
  if (getPrincipalAllowedSegments(effectivePrincipal) === null) return

  if (card.inputScope.allowedSegments.length > 0) {
    assertSegmentsAllowedForPrincipal(
      effectivePrincipal,
      card.inputScope.allowedSegments,
      actionVerb,
    )
  }
  for (const revRef of card.inputScope.inputRevisions) {
    const rev = store.getRevision({ id: revRef.id, revision: revRef.revision })
    if (rev) {
      assertRevisionSegmentsAuthorizedForPrincipal({
        principal: effectivePrincipal,
        store,
        rev,
        actionVerb,
      })
    }
  }
}

export function registerBuiltinExecOperations(
  registry: OperationRegistry,
  options?: ExecOperationsOptions,
): void {
  const adapter =
    options?.researchExecutorAdapter ?? resolveDefaultResearchExecutorAdapter()
  const nowMsFn =
    options?.nowMs ??
    (options?.now ? () => Date.parse(options.now!()) : () => Date.now())
  const nowIsoFn =
    options?.now ?? (() => new Date(nowMsFn()).toISOString())

  interface ActiveExecEntry {
    readonly executionId: string
    readonly authorizationId: string
    readonly workspaceId: string
    readonly projectId: string
    readonly runId: string
    readonly requestedBy: string
    readonly commentGrantId: string | null
    readonly controller: AbortController
  }

  const activeExecutions = new Map<string, ActiveExecEntry>()

  registry.addRunCancelListener((cancelledRunId) => {
    for (const active of activeExecutions.values()) {
      if (active.runId === cancelledRunId) {
        active.controller.abort()
      }
    }
  })

  registry.addCloseHook(() => {
    for (const active of activeExecutions.values()) {
      active.controller.abort()
    }
  })

  // =========================================================================
  // 1. exec.requestAuthorization
  // =========================================================================
  registry.register<
    ExecRequestAuthorizationInput,
    ExecRequestAuthorizationOutput
  >({
    id: "exec.requestAuthorization",
    version: "1.0.0",
    description:
      'Create a cryptographically bound "Allow This Research Calculation" execution authorization card linked to an active Research Run.',
    inputSchema: ExecRequestAuthorizationInputSchema,
    outputSchema: ExecRequestAuthorizationOutputSchema,
    mode: "sync",
    effect: "project-write",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_WRITE],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized({ principal, workspaceId, projectId, rawInput, resolveStore }) {
      if (!projectId) return
      const store = resolveStore(workspaceId)
      const raw =
        rawInput && typeof rawInput === "object"
          ? (rawInput as Record<string, unknown>)
          : {}

      let runCommentGrantId: string | null = null
      let hasRun = false
      if (typeof raw.runId === "string" && raw.runId.trim().length > 0) {
        const parsedRunId = SafeIdSchema.safeParse(raw.runId.trim())
        if (parsedRunId.success) {
          const run = store.getResearchRun(parsedRunId.data)
          if (run) {
            hasRun = true
            runCommentGrantId = run.commentGrantId
            assertRunAuthorizedForPrincipal({
              principal,
              store,
              projectId,
              run,
              actionVerb: "request research execution authorization for",
            })
          }
        }
      }

      const rawGrantId =
        typeof raw.commentGrantId === "string" ? raw.commentGrantId : null
      const grantCtx = resolveExecCommentGrant({
        principal,
        store,
        projectId,
        inputCommentGrantId: rawGrantId,
        runCommentGrantId,
        hasRun,
        requireActive: true,
        actionVerb: "request research execution authorization for",
      })

      const parsedScope = ExecInputScopeInputSchema.safeParse(raw.inputScope)
      if (parsedScope.success) {
        const rawExpectedOutputs =
          raw.expectedOutputs && typeof raw.expectedOutputs === "object"
            ? (raw.expectedOutputs as { kind?: unknown })
            : {}
        const expectedKind =
          rawExpectedOutputs.kind === "measurement" ||
          rawExpectedOutputs.kind === "draft-candidate" ||
          rawExpectedOutputs.kind === "summary"
            ? rawExpectedOutputs.kind
            : undefined
        assertAskIntentWriteIsolation({
          grant: grantCtx.grant,
          writeIntent: parsedScope.data.writeIntent,
          expectedOutputKind: expectedKind,
          operationId: "exec.requestAuthorization",
        })

        // Pre-idempotency cross-project & segment scope enforcement
        if (parsedScope.data.allowedSegments.length > 0) {
          assertSegmentsAllowedForPrincipal(
            grantCtx.effectivePrincipal,
            parsedScope.data.allowedSegments,
            "request research execution authorization for",
          )
        }
        for (const revRef of parsedScope.data.inputRevisions) {
          const rev = store.getRevision({
            id: revRef.id,
            revision: revRef.revision,
          })
          if (rev) {
            if (rev.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Input revision ${revRef.id}@${revRef.revision} does not belong to project "${projectId}".`,
                {
                  details: {
                    reason: "CROSS_PROJECT_ARTIFACT",
                    artifactId: revRef.id,
                    revision: revRef.revision,
                    projectId,
                  },
                },
              )
            }
            assertRevisionSegmentsAuthorizedForPrincipal({
              principal: grantCtx.effectivePrincipal,
              store,
              rev,
              actionVerb: "request research execution authorization for",
            })
          }
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "exec.requestAuthorization" requires projectId and idempotencyKey.',
        )
      }
      if (!ctx.store.getProject(ctx.projectId)) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Project "${ctx.projectId}" does not exist.`,
          { details: { projectId: ctx.projectId } },
        )
      }

      const run = ctx.store.getResearchRun(input.runId)
      if (!run) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Research run "${input.runId}" does not exist.`,
          { details: { runId: input.runId } },
        )
      }
      assertRunAuthorizedForPrincipal({
        principal: ctx.principal,
        store: ctx.store,
        projectId: ctx.projectId,
        run,
        actionVerb: "request research execution authorization for",
      })

      const grantCtx = resolveExecCommentGrant({
        principal: ctx.principal,
        store: ctx.store,
        projectId: ctx.projectId,
        inputCommentGrantId: input.commentGrantId ?? null,
        runCommentGrantId: run.commentGrantId,
        hasRun: true,
        requireActive: true,
        actionVerb: "request research execution authorization for",
      })

      assertAskIntentWriteIsolation({
        grant: grantCtx.grant,
        writeIntent: input.inputScope.writeIntent,
        expectedOutputKind: input.expectedOutputs.kind,
        operationId: "exec.requestAuthorization",
      })

      const pinnedScope = resolveAndVerifyPinnedInputScope({
        store: ctx.store,
        projectId: ctx.projectId,
        effectivePrincipal: grantCtx.effectivePrincipal,
        inputScope: input.inputScope,
        requireExists: true,
        actionVerb: "request research execution authorization for",
      })

      const resourceBudget = ExecResourceBudgetSchema.parse(input.resourceBudget)
      const codeDigest = computeExecCodeSha256(input.codeSource)
      const bindingDigestSha256 = computeExecBindingDigest({
        projectId: ctx.projectId,
        runId: input.runId,
        codeSha256: codeDigest.sha256,
        lockfileSha256: input.environmentLock.lockfileSha256,
        inputScope: pinnedScope,
        resourceBudget,
      })

      const availabilityProbe = await adapter.checkAvailability()
      const executorStatus = toExecExecutorStatus(availabilityProbe)
      const nowMs = nowMsFn()
      const nowIso = new Date(nowMs).toISOString()
      const expiresAt = new Date(nowMs + input.ttlMs).toISOString()

      const initialStatus: "draft_only" | "pending" =
        input.saveDraftOnly || !availabilityProbe.available
          ? "draft_only"
          : "pending"
      const initialReason =
        !input.saveDraftOnly && !availabilityProbe.available
          ? executorStatus.reason
          : null

      const created = ctx.store.createExecAuthorization<ExecRequestAuthorizationOutput>({
        authorizationId: input.authorizationId,
        projectId: ctx.projectId,
        runId: input.runId,
        requestedBy: ctx.principal.actorId,
        requestedByActorType: ctx.principal.actorType ?? "human",
        commentGrantId: grantCtx.commentGrantId,
        purpose: input.purpose,
        expectedOutputs: input.expectedOutputs,
        codeSource: input.codeSource,
        codeSha256: codeDigest.sha256,
        codeByteLength: codeDigest.byteLength,
        environmentLock: input.environmentLock,
        inputScope: pinnedScope,
        resourceBudget,
        bindingDigestSha256,
        status: initialStatus,
        executorStatus,
        decisionReason: initialReason,
        expiresAt,
        nowIso,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
        buildOutput: ({ authorization, runEventSeq }) =>
          ExecRequestAuthorizationOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId: ctx.projectId!,
            authorization,
            runEventSeq,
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

  // =========================================================================
  // 2. exec.decideAuthorization (Human-Only Approval / Reject / Draft / Revoke)
  // =========================================================================
  registry.register<
    ExecDecideAuthorizationInput,
    ExecDecideAuthorizationOutput
  >({
    id: "exec.decideAuthorization",
    version: "1.0.0",
    description:
      "Human-only decision on an Execution Authorization Card ('approve', 'reject', 'save_draft_only', or 'revoke'). Never advances approvedHead.",
    inputSchema: ExecDecideAuthorizationInputSchema,
    outputSchema: ExecDecideAuthorizationOutputSchema,
    mode: "sync",
    effect: "project-write",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_WRITE],
    idempotencyRequired: true,
    projectScoped: true,
    isAdvertisedForPrincipal(principal) {
      return isHumanPrincipal(principal) && !principal.commentGrantId
    },
    assertAuthorized({ principal, workspaceId, projectId, rawInput, resolveStore }) {
      // Strictly fail-closed BEFORE Step 2 idempotency: agents & grant-delegated principals can NEVER decide!
      assertHumanExecApprover(principal, "exec.decideAuthorization")
      if (!projectId) return
      const store = resolveStore(workspaceId)
      const raw =
        rawInput && typeof rawInput === "object"
          ? (rawInput as Record<string, unknown>)
          : {}
      if (
        typeof raw.authorizationId === "string" &&
        raw.authorizationId.trim().length > 0
      ) {
        const parsedId = SafeIdSchema.safeParse(raw.authorizationId.trim())
        if (parsedId.success) {
          const card = store.getExecAuthorization(parsedId.data, {
            nowMs: nowMsFn(),
          })
          if (card) {
            assertCardScopeAuthorizedForPrincipal({
              card,
              principal,
              store,
              projectId,
              actionVerb: "decide execution authorization for",
            })
            if (card.commentGrantId && raw.decision === "approve") {
              const grant = store.getCommentGrant(card.commentGrantId)
              assertAskIntentWriteIsolation({
                grant,
                writeIntent: card.inputScope.writeIntent,
                expectedOutputKind: card.expectedOutputs.kind,
                operationId: "exec.decideAuthorization",
              })
            }
          }
        }
      }
    },
    async execute(input, ctx) {
      assertHumanExecApprover(ctx.principal, "exec.decideAuthorization")
      if (!ctx.projectId || !ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "exec.decideAuthorization" requires projectId and idempotencyKey.',
        )
      }

      const existing = ctx.store.getExecAuthorization(input.authorizationId, {
        nowMs: nowMsFn(),
      })
      if (!existing) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Execution authorization "${input.authorizationId}" does not exist.`,
          { details: { authorizationId: input.authorizationId } },
        )
      }
      assertCardScopeAuthorizedForPrincipal({
        card: existing,
        principal: ctx.principal,
        store: ctx.store,
        projectId: ctx.projectId,
        actionVerb: "decide execution authorization for",
      })

      if (existing.commentGrantId && input.decision === "approve") {
        const grant = ctx.store.getCommentGrant(existing.commentGrantId)
        if (!grant || grant.status !== "active") {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Bound comment grant "${existing.commentGrantId}" is no longer active; execution authorization cannot be approved.`,
            {
              details: {
                reason: "COMMENT_GRANT_INACTIVE",
                grantId: existing.commentGrantId,
                status: grant?.status ?? "missing",
              },
            },
          )
        }
        assertAskIntentWriteIsolation({
          grant,
          writeIntent: existing.inputScope.writeIntent,
          expectedOutputKind: existing.expectedOutputs.kind,
          operationId: "exec.decideAuthorization",
        })
      }

      const availabilityProbe = await adapter.checkAvailability()
      const executorStatus = toExecExecutorStatus(availabilityProbe)
      const nowIso = nowIsoFn()

      const decided = ctx.store.decideExecAuthorization<ExecDecideAuthorizationOutput>({
        authorizationId: input.authorizationId,
        projectId: ctx.projectId,
        actorId: ctx.principal.actorId,
        decision: input.decision,
        reason: input.reason?.trim() || null,
        expectedBindingDigestSha256: input.expectedBindingDigestSha256,
        executorStatus,
        nowIso,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
        buildOutput: ({ authorization, runEventSeq }) =>
          ExecDecideAuthorizationOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId: ctx.projectId!,
            authorization,
            runEventSeq,
            approvedHeadMutated: false,
          }),
      })

      return {
        kind: "sync-with-receipt",
        output: decided.output,
        receipt: decided.receipt,
        replayed: decided.replayed,
      }
    },
  })

  // =========================================================================
  // 3. exec.inspectAuthorization
  // =========================================================================
  registry.register<
    ExecInspectAuthorizationInput,
    ExecInspectAuthorizationOutput
  >({
    id: "exec.inspectAuthorization",
    version: "1.0.0",
    description:
      "Inspect a persisted Execution Authorization Card (verbatim Python code, scope, environment, budget, decision, and receipt).",
    inputSchema: ExecInspectAuthorizationInputSchema,
    outputSchema: ExecInspectAuthorizationOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized({ principal, workspaceId, projectId, rawInput, resolveStore }) {
      if (!projectId) return
      const store = resolveStore(workspaceId)
      const raw =
        rawInput && typeof rawInput === "object"
          ? (rawInput as Record<string, unknown>)
          : {}
      if (
        typeof raw.authorizationId === "string" &&
        raw.authorizationId.trim().length > 0
      ) {
        const parsedId = SafeIdSchema.safeParse(raw.authorizationId.trim())
        if (parsedId.success) {
          const card = store.getExecAuthorization(parsedId.data, {
            nowMs: nowMsFn(),
          })
          if (card) {
            if (
              principal.commentGrantId &&
              card.commentGrantId !== principal.commentGrantId
            ) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Execution authorization "${card.authorizationId}" is not bound to comment grant "${principal.commentGrantId}".`,
                {
                  details: {
                    reason: "COMMENT_GRANT_MISMATCH",
                    authorizationId: card.authorizationId,
                    principalGrantId: principal.commentGrantId,
                    cardGrantId: card.commentGrantId,
                  },
                },
              )
            }
            assertCardScopeAuthorizedForPrincipal({
              card,
              principal,
              store,
              projectId,
              actionVerb: "inspect execution authorization for",
            })
          }
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "exec.inspectAuthorization" requires projectId.',
        )
      }
      const card = ctx.store.getExecAuthorization(input.authorizationId, {
        nowMs: nowMsFn(),
      })
      if (!card) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Execution authorization "${input.authorizationId}" does not exist.`,
          { details: { authorizationId: input.authorizationId } },
        )
      }
      assertCardScopeAuthorizedForPrincipal({
        card,
        principal: ctx.principal,
        store: ctx.store,
        projectId: ctx.projectId,
        actionVerb: "inspect execution authorization for",
      })

      const liveStatus = toExecExecutorStatus(await adapter.checkAvailability())
      return ExecInspectAuthorizationOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        authorization: withLiveExecutorStatus(card, liveStatus),
      })
    },
  })

  // =========================================================================
  // 4. exec.listAuthorizations
  // =========================================================================
  registry.register<ExecListAuthorizationsInput, ExecListAuthorizationsOutput>({
    id: "exec.listAuthorizations",
    version: "1.0.0",
    description:
      "List persisted Execution Authorization Cards in a project (filterable by runId, status, or requestedBy).",
    inputSchema: ExecListAuthorizationsInputSchema,
    outputSchema: ExecListAuthorizationsOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized({ principal, workspaceId, projectId, rawInput, resolveStore }) {
      if (!projectId) return
      const store = resolveStore(workspaceId)
      const raw =
        rawInput && typeof rawInput === "object"
          ? (rawInput as Record<string, unknown>)
          : {}
      if (typeof raw.runId === "string" && raw.runId.trim().length > 0) {
        const parsedRunId = SafeIdSchema.safeParse(raw.runId.trim())
        if (parsedRunId.success) {
          const run = store.getResearchRun(parsedRunId.data)
          if (run) {
            assertRunAuthorizedForPrincipal({
              principal,
              store,
              projectId,
              run,
              actionVerb: "list execution authorizations for",
            })
          }
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "exec.listAuthorizations" requires projectId.',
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
        const run = ctx.store.getResearchRun(input.runId)
        if (run) {
          assertRunAuthorizedForPrincipal({
            principal: ctx.principal,
            store: ctx.store,
            projectId: ctx.projectId,
            run,
            actionVerb: "list execution authorizations for",
          })
        }
      }

      const listed = ctx.store.listExecAuthorizations({
        projectId: ctx.projectId,
        runId: input.runId,
        status: input.status,
        requestedBy: input.requestedBy,
        limit: input.limit,
        cursor: input.cursor,
        nowMs: nowMsFn(),
      })

      const liveStatus = toExecExecutorStatus(await adapter.checkAvailability())
      const visibleItems: ExecAuthorizationCard[] = []
      for (const card of listed.items) {
        if (
          ctx.principal.commentGrantId &&
          card.commentGrantId !== ctx.principal.commentGrantId
        ) {
          continue
        }
        try {
          assertCardScopeAuthorizedForPrincipal({
            card,
            principal: ctx.principal,
            store: ctx.store,
            projectId: ctx.projectId,
            actionVerb: "list execution authorizations for",
          })
          visibleItems.push(withLiveExecutorStatus(card, liveStatus))
        } catch {
          // Filter out cards outside caller's segment scope
        }
      }

      return ExecListAuthorizationsOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        totalCount:
          visibleItems.length === listed.items.length
            ? listed.totalCount
            : visibleItems.length,
        nextCursor:
          visibleItems.length === listed.items.length
            ? listed.nextCursor
            : null,
        items: visibleItems,
      })
    },
  })

  // =========================================================================
  // 5. exec.run (Strict One-Shot Consumption & Adapter Execution)
  // =========================================================================
  registry.register<ExecRunInput, ExecRunOutput>({
    id: "exec.run",
    version: "1.0.0",
    description:
      "Atomically consume an approved one-shot Execution Authorization Card and execute the bound script via the ResearchExecutorAdapter.",
    inputSchema: ExecRunInputSchema,
    outputSchema: ExecRunOutputSchema,
    mode: "sync",
    effect: "project-write",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_WRITE],
    // One-shot authorizationId IS the single-use nonce; re-calling exec.run MUST ALWAYS fail closed!
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized({ principal, workspaceId, projectId, rawInput, resolveStore }) {
      if (!projectId) return
      const store = resolveStore(workspaceId)
      const raw =
        rawInput && typeof rawInput === "object"
          ? (rawInput as Record<string, unknown>)
          : {}
      if (
        typeof raw.authorizationId === "string" &&
        raw.authorizationId.trim().length > 0
      ) {
        const parsedId = SafeIdSchema.safeParse(raw.authorizationId.trim())
        if (parsedId.success) {
          const card = store.getExecAuthorization(parsedId.data, {
            nowMs: nowMsFn(),
          })
          if (card) {
            if (card.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Execution authorization "${card.authorizationId}" does not belong to project "${projectId}".`,
                {
                  details: {
                    reason: "CROSS_PROJECT_AUTHORIZATION",
                    authorizationId: card.authorizationId,
                    projectId,
                  },
                },
              )
            }

            // Strict actor & commentGrant identity binding
            const principalGrantId = principal.commentGrantId ?? null
            if (
              principal.actorId !== card.requestedBy ||
              principalGrantId !== card.commentGrantId
            ) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Principal "${principal.actorId}" (grant="${principalGrantId ?? "none"}") does not match the authorized requester "${card.requestedBy}" (grant="${card.commentGrantId ?? "none"}") for "${card.authorizationId}".`,
                {
                  details: {
                    reason: "EXEC_ACTOR_MISMATCH",
                    authorizationId: card.authorizationId,
                    expectedActorId: card.requestedBy,
                    actualActorId: principal.actorId,
                    expectedCommentGrantId: card.commentGrantId,
                    actualCommentGrantId: principalGrantId,
                  },
                },
              )
            }

            const grantCtx = resolveExecCommentGrant({
              principal,
              store,
              projectId,
              inputCommentGrantId: card.commentGrantId,
              requireActive: true,
              actionVerb: "execute research calculation for",
            })
            assertAskIntentWriteIsolation({
              grant: grantCtx.grant,
              writeIntent: card.inputScope.writeIntent,
              expectedOutputKind: card.expectedOutputs.kind,
              operationId: "exec.run",
            })

            assertCardScopeAuthorizedForPrincipal({
              card,
              principal,
              store,
              projectId,
              actionVerb: "execute research calculation for",
            })
          }
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "exec.run" requires projectId.',
        )
      }

      const nowMs = nowMsFn()
      const nowIso = new Date(nowMs).toISOString()

      const card = ctx.store.getExecAuthorization(input.authorizationId, {
        nowMs,
      })
      if (!card) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Execution authorization "${input.authorizationId}" does not exist.`,
          { details: { authorizationId: input.authorizationId } },
        )
      }
      if (card.projectId !== ctx.projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Execution authorization "${input.authorizationId}" does not belong to project "${ctx.projectId}".`,
          {
            details: {
              reason: "CROSS_PROJECT_AUTHORIZATION",
              authorizationId: input.authorizationId,
              projectId: ctx.projectId,
            },
          },
        )
      }

      // 1. Actor / identity verification
      const principalGrantId = ctx.principal.commentGrantId ?? null
      if (
        ctx.principal.actorId !== card.requestedBy ||
        principalGrantId !== card.commentGrantId
      ) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Principal "${ctx.principal.actorId}" does not match the authorized requester "${card.requestedBy}" for "${card.authorizationId}".`,
          {
            details: {
              reason: "EXEC_ACTOR_MISMATCH",
              authorizationId: card.authorizationId,
              expectedActorId: card.requestedBy,
              actualActorId: ctx.principal.actorId,
            },
          },
        )
      }

      const grantCtx = resolveExecCommentGrant({
        principal: ctx.principal,
        store: ctx.store,
        projectId: ctx.projectId,
        inputCommentGrantId: card.commentGrantId,
        requireActive: true,
        actionVerb: "execute research calculation for",
      })
      assertAskIntentWriteIsolation({
        grant: grantCtx.grant,
        writeIntent: input.writeIntent ?? input.inputScope?.writeIntent ?? card.inputScope.writeIntent,
        expectedOutputKind: card.expectedOutputs.kind,
        operationId: "exec.run",
      })

      // 2. Hard terminal status checks (already consumed / expired / rejected / revoked)
      if (card.status === "consumed") {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Execution authorization "${card.authorizationId}" was already consumed and cannot be reused (one-shot policy).`,
          {
            details: {
              reason: "EXEC_AUTHORIZATION_ALREADY_CONSUMED",
              authorizationId: card.authorizationId,
              consumedAt: card.consumedAt,
              consumedBy: card.consumedBy,
            },
          },
        )
      }

      if (card.status === "expired" || Date.parse(card.expiresAt) <= nowMs) {
        ctx.store.markExecAuthorizationExpiredIfNeeded(
          card.authorizationId,
          nowIso,
        )
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Execution authorization "${card.authorizationId}" expired at ${card.expiresAt} and requires a new authorization.`,
          {
            details: {
              reason: "EXEC_AUTHORIZATION_EXPIRED",
              authorizationId: card.authorizationId,
              expiresAt: card.expiresAt,
            },
          },
        )
      }

      if (card.status === "rejected" || card.status === "revoked") {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Execution authorization "${card.authorizationId}" has status "${card.status}" and is not approved for execution.`,
          {
            details: {
              reason: "EXEC_AUTHORIZATION_NOT_APPROVED",
              authorizationId: card.authorizationId,
              status: card.status,
              draftPreserved: true,
            },
          },
        )
      }

      // 3. Re-verify cryptographic binding across code, env lock, input scope (revisions/segments/ROI), resource budget, writeIntent
      const mutatedFields: string[] = []
      const effectiveCodeSha256 =
        input.codeSource !== undefined
          ? computeExecCodeSha256(input.codeSource).sha256
          : (input.codeSha256 ?? card.codeSha256)
      if (effectiveCodeSha256 !== card.codeSha256) {
        mutatedFields.push("codeSha256")
      }
      if (
        input.codeSha256 !== undefined &&
        input.codeSha256 !== effectiveCodeSha256
      ) {
        mutatedFields.push("codeSha256")
      }

      const effectiveEnvLock: ExecEnvironmentLock =
        input.environmentLock ?? card.environmentLock
      const effectiveLockfileSha256 =
        input.lockfileSha256 ?? effectiveEnvLock.lockfileSha256
      if (
        effectiveLockfileSha256 !== card.environmentLock.lockfileSha256 ||
        effectiveEnvLock.lockfileSha256 !== card.environmentLock.lockfileSha256 ||
        (input.lockfileSha256 !== undefined &&
          input.environmentLock !== undefined &&
          input.lockfileSha256 !== input.environmentLock.lockfileSha256)
      ) {
        mutatedFields.push("environmentLock.lockfileSha256")
      }

      let effectiveInputScope: ExecInputScope = card.inputScope
      if (input.inputScope !== undefined) {
        effectiveInputScope = resolveAndVerifyPinnedInputScope({
          store: ctx.store,
          projectId: ctx.projectId,
          effectivePrincipal: grantCtx.effectivePrincipal,
          inputScope: input.inputScope,
          requireExists: true,
          actionVerb: "verify input scope for",
        })
      } else {
        // Re-verify all stored pinned revisions still match their pinned digests in store
        for (const pinned of card.inputScope.inputRevisions) {
          const rev = ctx.store.getRevision({
            id: pinned.id,
            revision: pinned.revision,
          })
          if (!rev || rev.contentSha256 !== pinned.contentDigestSha256) {
            mutatedFields.push(`inputRevisions:${pinned.id}@${pinned.revision}`)
          }
        }
      }

      if (
        input.writeIntent !== undefined &&
        input.writeIntent !== effectiveInputScope.writeIntent
      ) {
        effectiveInputScope = {
          ...effectiveInputScope,
          writeIntent: input.writeIntent,
        }
      }
      if (effectiveInputScope.writeIntent !== card.inputScope.writeIntent) {
        mutatedFields.push("writeIntent")
      }

      const effectiveBudget: ExecResourceBudget =
        input.resourceBudget !== undefined
          ? ExecResourceBudgetSchema.parse(input.resourceBudget)
          : card.resourceBudget

      const candidateBindingDigestSha256 = computeExecBindingDigest({
        projectId: ctx.projectId,
        runId: card.runId,
        codeSha256: effectiveCodeSha256,
        lockfileSha256: effectiveLockfileSha256,
        inputScope: effectiveInputScope,
        resourceBudget: effectiveBudget,
      })

      if (
        mutatedFields.length > 0 ||
        candidateBindingDigestSha256 !== card.bindingDigestSha256 ||
        (input.expectedBindingDigestSha256 !== undefined &&
          input.expectedBindingDigestSha256 !== card.bindingDigestSha256)
      ) {
        if (mutatedFields.length === 0) {
          if (
            sha256CanonicalJson(effectiveInputScope) !==
            sha256CanonicalJson(card.inputScope)
          ) {
            mutatedFields.push("inputScope")
          }
          if (
            sha256CanonicalJson(effectiveBudget) !==
            sha256CanonicalJson(card.resourceBudget)
          ) {
            mutatedFields.push("resourceBudget")
          }
          if (
            input.expectedBindingDigestSha256 !== undefined &&
            input.expectedBindingDigestSha256 !== card.bindingDigestSha256
          ) {
            mutatedFields.push("expectedBindingDigestSha256")
          }
        }

        ctx.store.recordExecRunDiagnosticEvent({
          authorizationId: card.authorizationId,
          projectId: ctx.projectId,
          runId: card.runId,
          actorId: ctx.principal.actorId,
          errorCode: "PERMISSION_DENIED",
          errorMessage: `Execution refused due to binding mismatch (${mutatedFields.join(", ") || "bindingDigestSha256"}).`,
          reason: "EXEC_BINDING_MISMATCH",
          nowIso,
        })

        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Execution payload does not match the cryptographically bound authorization card "${card.authorizationId}"; any change to code, environment, input scope, or budget requires fresh authorization.`,
          {
            details: {
              reason: "EXEC_BINDING_MISMATCH",
              authorizationId: card.authorizationId,
              expectedBindingDigestSha256: card.bindingDigestSha256,
              actualBindingDigestSha256:
                input.expectedBindingDigestSha256 &&
                input.expectedBindingDigestSha256 !== card.bindingDigestSha256
                  ? input.expectedBindingDigestSha256
                  : candidateBindingDigestSha256,
              mutatedFields,
            },
            suggestions: [
              "Submit a new exec.requestAuthorization with the updated parameters and obtain fresh human approval.",
            ],
          },
        )
      }

      // 4. Probe live isolated executor availability BEFORE consuming the one-shot card
      const availabilityProbe = await adapter.checkAvailability()
      const liveExecutorStatus = toExecExecutorStatus(availabilityProbe)
      if (!availabilityProbe.available) {
        ctx.store.recordExecRunDiagnosticEvent({
          authorizationId: card.authorizationId,
          projectId: ctx.projectId,
          runId: card.runId,
          actorId: ctx.principal.actorId,
          errorCode: "WORKER_UNAVAILABLE",
          errorMessage:
            liveExecutorStatus.reason ??
            "Isolated research Python executor is unavailable.",
          reason: "EXEC_EXECUTOR_UNAVAILABLE",
          sandboxKind: liveExecutorStatus.sandboxKind,
          nowIso,
        })
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          liveExecutorStatus.reason ??
            "Isolated research Python executor is unavailable; execution is refused while code draft inspection/export remains available.",
          {
            retryable: true,
            details: {
              reason: "EXEC_EXECUTOR_UNAVAILABLE",
              authorizationId: card.authorizationId,
              sandboxKind: liveExecutorStatus.sandboxKind,
              draftPreserved: true,
            },
          },
        )
      }

      // 5. Require explicit human approval
      if (card.status !== "approved") {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Execution authorization "${card.authorizationId}" has status "${card.status}" and requires explicit human approval before execution.`,
          {
            details: {
              reason: "EXEC_AUTHORIZATION_NOT_APPROVED",
              authorizationId: card.authorizationId,
              status: card.status,
              draftPreserved: true,
            },
          },
        )
      }

      // 6. Verify linked Research Run is still active
      const linkedRun = ctx.store.getResearchRun(card.runId)
      if (!linkedRun || linkedRun.status !== "running") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Linked research run "${card.runId}" is not running (status="${linkedRun?.status ?? "missing"}"); cannot execute.`,
          {
            details: {
              reason: "RUN_NOT_RUNNING",
              runId: card.runId,
              status: linkedRun?.status ?? "missing",
            },
          },
        )
      }

      // 7. Strict Atomic SQLite CAS One-Shot Consumption (concurrency-safe: strictly 1 winner!)
      const executionId = `execrun-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const casNowIso = nowIsoFn()
      const casResult = ctx.store.consumeExecAuthorizationCas({
        authorizationId: card.authorizationId,
        projectId: ctx.projectId,
        actorId: ctx.principal.actorId,
        expectedBindingDigestSha256: card.bindingDigestSha256,
        executionId,
        nowIso: casNowIso,
      })

      if (!casResult.consumed) {
        if (casResult.currentStatus === "consumed") {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Execution authorization "${card.authorizationId}" was already consumed by a concurrent or prior execution (one-shot policy).`,
            {
              details: {
                reason: "EXEC_AUTHORIZATION_ALREADY_CONSUMED",
                authorizationId: card.authorizationId,
              },
            },
          )
        }
        if (casResult.currentStatus === "expired") {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Execution authorization "${card.authorizationId}" expired before consumption.`,
            {
              details: {
                reason: "EXEC_AUTHORIZATION_EXPIRED",
                authorizationId: card.authorizationId,
              },
            },
          )
        }
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Execution authorization "${card.authorizationId}" could not be consumed (current status="${casResult.currentStatus ?? "missing"}").`,
          {
            details: {
              reason: "EXEC_AUTHORIZATION_NOT_APPROVED",
              authorizationId: card.authorizationId,
              status: casResult.currentStatus ?? "missing",
            },
          },
        )
      }

      // 8. Execute through pluggable ResearchExecutorAdapter (mock in MS-64, isolated Python in MS-65)
      const execController = new AbortController()
      const onParentAbort = () => execController.abort()
      if (ctx.signal.aborted) {
        execController.abort()
      } else {
        ctx.signal.addEventListener("abort", onParentAbort, { once: true })
      }

      activeExecutions.set(card.authorizationId, {
        executionId,
        authorizationId: card.authorizationId,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        runId: card.runId,
        requestedBy: card.requestedBy,
        commentGrantId: card.commentGrantId,
        controller: execController,
      })

      const dataBridge = buildExecDataStageBridge({
        registry,
        store: ctx.store,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        executionId,
        card,
        effectivePrincipal: grantCtx.effectivePrincipal,
        nowMs: nowMsFn,
      })

      let adapterResult: Awaited<ReturnType<ResearchExecutorAdapter["execute"]>>
      try {
        adapterResult = await adapter.execute(
          {
            executionId,
            authorizationId: card.authorizationId,
            workspaceId: ctx.workspaceId,
            projectId: ctx.projectId,
            runId: card.runId,
            bindingDigestSha256: card.bindingDigestSha256,
            executedBy: ctx.principal.actorId,
            commentGrantId: card.commentGrantId,
            codeSource: card.codeSource,
            codeSha256: card.codeSha256,
            environmentLock: card.environmentLock,
            inputScope: card.inputScope,
            resourceBudget: card.resourceBudget,
            expectedOutputs: card.expectedOutputs,
          },
          {
            signal: execController.signal,
            dataBridge,
          },
        )
      } catch (err) {
        const sanitizedMsg = sanitizePublicMessage(
          err instanceof Error
            ? err.message
            : "Research executor adapter threw an unexpected error.",
          "Research executor adapter threw an unexpected error.",
        )
        const errorCode =
          err instanceof CoreStoreError ? err.code : "WORKER_FAILED"
        try {
          ctx.store.recordExecExecutionReceipt({
            executionId,
            authorizationId: card.authorizationId,
            projectId: ctx.projectId,
            runId: card.runId,
            bindingDigestSha256: card.bindingDigestSha256,
            executedBy: ctx.principal.actorId,
            sandboxKind: liveExecutorStatus.sandboxKind,
            status: "failed",
            exitCode: -1,
            durationMs: 0,
            outputDigestSha256: null,
            outputByteLength: 0,
            summary: {
              outcome: "failed",
              crashed: true,
              bindingDigestSha256: card.bindingDigestSha256,
            },
            outputArtifacts: [],
            errorCode,
            errorMessage: sanitizedMsg,
            nowIso: nowIsoFn(),
          })
        } catch {
          // Do not mask the primary executor failure if receipt persistence also fails
        }
        if (err instanceof CoreStoreError) {
          throw err
        }
        throw new CoreStoreError("WORKER_FAILED", sanitizedMsg, {
          retryable: false,
          cause: err,
          details: {
            reason: "EXEC_ADAPTER_THREW",
            authorizationId: card.authorizationId,
            executionId,
          },
        })
      } finally {
        activeExecutions.delete(card.authorizationId)
        ctx.signal.removeEventListener("abort", onParentAbort)
      }

      // 9. Persist execution receipt & Research Run audit step (NEVER mutating approvedHead!)
      const receiptSummary: Record<string, unknown> = {
        ...adapterResult.summary,
        ...(adapterResult.outcome !== undefined &&
        adapterResult.summary.outcome === undefined
          ? { outcome: adapterResult.outcome }
          : {}),
      }
      const persisted = ctx.store.recordExecExecutionReceipt({
        executionId,
        authorizationId: card.authorizationId,
        projectId: ctx.projectId,
        runId: card.runId,
        bindingDigestSha256: card.bindingDigestSha256,
        executedBy: ctx.principal.actorId,
        sandboxKind: adapterResult.sandboxKind,
        status: adapterResult.ok ? "succeeded" : "failed",
        exitCode: adapterResult.exitCode,
        durationMs: adapterResult.durationMs,
        outputDigestSha256: adapterResult.outputDigestSha256,
        outputByteLength: adapterResult.outputByteLength,
        summary: receiptSummary,
        outputArtifacts: adapterResult.outputArtifacts ?? [],
        errorCode: adapterResult.errorCode ?? null,
        errorMessage: adapterResult.errorMessage
          ? sanitizePublicMessage(
              adapterResult.errorMessage,
              "Research execution failed.",
            )
          : null,
        nowIso: nowIsoFn(),
      })

      return ExecRunOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        authorization: withLiveExecutorStatus(
          persisted.authorization,
          liveExecutorStatus,
        ),
        receipt: persisted.receipt,
        runEventSeq: persisted.runEventSeq,
        approvedHeadMutated: false,
      })
    },
  })

  // =========================================================================
  // 6. exec.getAvailability (Live Isolated Executor Capability Probe)
  // =========================================================================
  registry.register<ExecGetAvailabilityInput, ExecGetAvailabilityOutput>({
    id: "exec.getAvailability",
    version: "1.0.0",
    description:
      "Probe live isolated Python research executor availability, platform isolation controls, and locked uv environment digest.",
    inputSchema: ExecGetAvailabilityInputSchema,
    outputSchema: ExecGetAvailabilityOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: false,
    async execute(_input, ctx) {
      const probe = await adapter.checkAvailability()
      return ExecGetAvailabilityOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        executorStatus: toExecExecutorStatus(probe),
      })
    },
  })

  // =========================================================================
  // 7. exec.cancel (Active Stop / Cancellation of Running Python Execution)
  // =========================================================================
  registry.register<ExecCancelInput, ExecCancelOutput>({
    id: "exec.cancel",
    version: "1.0.0",
    description:
      "Actively stop an in-flight isolated Python research execution, terminating its process tree and reclaiming all temporary outputs.",
    inputSchema: ExecCancelInputSchema,
    outputSchema: ExecCancelOutputSchema,
    mode: "sync",
    effect: "project-write",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_WRITE],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized({ principal, workspaceId, projectId, rawInput, resolveStore }) {
      if (!projectId) return
      const store = resolveStore(workspaceId)
      const raw =
        rawInput && typeof rawInput === "object"
          ? (rawInput as Record<string, unknown>)
          : {}
      if (
        typeof raw.authorizationId === "string" &&
        raw.authorizationId.trim().length > 0
      ) {
        const parsedId = SafeIdSchema.safeParse(raw.authorizationId.trim())
        if (parsedId.success) {
          const card = store.getExecAuthorization(parsedId.data, {
            nowMs: nowMsFn(),
          })
          if (card) {
            assertCardScopeAuthorizedForPrincipal({
              card,
              principal,
              store,
              projectId,
              actionVerb: "cancel research execution for",
            })
            const isHumanOperator =
              isHumanPrincipal(principal) && !principal.commentGrantId
            const principalGrantId = principal.commentGrantId ?? null
            const isRequester =
              principal.actorId === card.requestedBy &&
              principalGrantId === card.commentGrantId
            if (!isHumanOperator && !isRequester) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Principal "${principal.actorId}" is not authorized to stop execution "${card.authorizationId}".`,
                {
                  details: {
                    reason: "EXEC_ACTOR_MISMATCH",
                    authorizationId: card.authorizationId,
                  },
                },
              )
            }
          }
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "exec.cancel" requires projectId.',
        )
      }
      const card = ctx.store.getExecAuthorization(input.authorizationId, {
        nowMs: nowMsFn(),
      })
      if (!card) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Execution authorization "${input.authorizationId}" does not exist.`,
          { details: { authorizationId: input.authorizationId } },
        )
      }
      assertCardScopeAuthorizedForPrincipal({
        card,
        principal: ctx.principal,
        store: ctx.store,
        projectId: ctx.projectId,
        actionVerb: "cancel research execution for",
      })
      const isHumanOperator =
        isHumanPrincipal(ctx.principal) && !ctx.principal.commentGrantId
      const principalGrantId = ctx.principal.commentGrantId ?? null
      const isRequester =
        ctx.principal.actorId === card.requestedBy &&
        principalGrantId === card.commentGrantId
      if (!isHumanOperator && !isRequester) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Principal "${ctx.principal.actorId}" is not authorized to stop execution "${card.authorizationId}".`,
          {
            details: {
              reason: "EXEC_ACTOR_MISMATCH",
              authorizationId: card.authorizationId,
            },
          },
        )
      }

      const active = activeExecutions.get(card.authorizationId)
      if (active) {
        active.controller.abort()
        return ExecCancelOutputSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId: ctx.projectId,
          authorizationId: card.authorizationId,
          executionId: active.executionId,
          cancelled: true,
          state: "cancelling",
          reason: input.reason?.trim() || "Stopped by operator",
        })
      }

      if (card.executionReceipt) {
        return ExecCancelOutputSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId: ctx.projectId,
          authorizationId: card.authorizationId,
          executionId: card.executionReceipt.executionId,
          cancelled: false,
          state: "already_completed",
          reason: input.reason?.trim() || null,
        })
      }

      return ExecCancelOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        authorizationId: card.authorizationId,
        executionId: null,
        cancelled: false,
        state: "not_running",
        reason: input.reason?.trim() || null,
      })
    },
  })
}
