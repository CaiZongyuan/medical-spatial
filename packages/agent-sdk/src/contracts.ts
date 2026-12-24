import { z } from "zod"

export const THINKING_LEVEL_ORDER = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const

export const thinkingLevelSchema = z.enum(THINKING_LEVEL_ORDER)
export type ThinkingLevel = z.infer<typeof thinkingLevelSchema>

export const thinkingModeSchema = z.enum(["auto", "adaptive", "budget"])
export type ThinkingMode = z.infer<typeof thinkingModeSchema>

export const modelSourceKindSchema = z.enum([
  "server_config",
  "user_config",
  "approved_local_cli",
  "explicit_mock",
])
export type ModelSourceKind = z.infer<typeof modelSourceKindSchema>

export const inferenceDestinationClassSchema = z.enum([
  "local_loopback",
  "private_lan",
  "external_cloud",
])
export type InferenceDestinationClass = z.infer<
  typeof inferenceDestinationClassSchema
>

export const modelApiKindSchema = z.enum([
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
  "google-generative-ai",
  "local-cli",
  "mock",
])
export type ModelApiKind = z.infer<typeof modelApiKindSchema>

export const modelCatalogEntrySchema = z
  .object({
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    displayName: z.string().min(1),
    sourceKind: modelSourceKindSchema,
    api: modelApiKindSchema,
    destinationClass: inferenceDestinationClassSchema,
    endpointHost: z.string().nullable(),
    contextWindow: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
    supportsImages: z.boolean(),
    supportsTools: z.boolean(),
    reasoning: z.boolean(),
    supportedThinkingLevels: z.array(thinkingLevelSchema).min(1),
    defaultThinkingLevel: thinkingLevelSchema,
    supportsAdaptiveThinking: z.boolean(),
    authReady: z.boolean(),
    isDefault: z.boolean().optional(),
  })
  .strict()
export type ModelCatalogEntry = z.infer<typeof modelCatalogEntrySchema>

export const egressAuthorizationPolicySchema = z
  .object({
    allowedDestinations: z.array(inferenceDestinationClassSchema),
    allowCloudText: z.boolean(),
    allowCloudImages: z.boolean(),
    requireExplicitMockOptIn: z.boolean().default(true),
  })
  .strict()
export type EgressAuthorizationPolicy = z.infer<
  typeof egressAuthorizationPolicySchema
>

export const thinkingFallbackResolutionSchema = z
  .object({
    requestedThinkingLevel: thinkingLevelSchema,
    submittedThinkingLevel: thinkingLevelSchema,
    fallbackApplied: z.boolean(),
    reason: z.enum([
      "supported",
      "clamped_down",
      "model_default",
      "reasoning_disabled",
    ]),
  })
  .strict()
export type ThinkingFallbackResolution = z.infer<
  typeof thinkingFallbackResolutionSchema
>

export const modelSelectionStateSchema = z
  .object({
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    sourceKind: modelSourceKindSchema,
    destinationClass: inferenceDestinationClassSchema,
    requestedThinkingLevel: thinkingLevelSchema,
    submittedThinkingLevel: thinkingLevelSchema,
    fallbackApplied: z.boolean(),
    fallbackReason: thinkingFallbackResolutionSchema.shape.reason,
    thinkingMode: thinkingModeSchema,
    supportsImages: z.boolean(),
    supportsTools: z.boolean(),
  })
  .strict()
export type ModelSelectionState = z.infer<typeof modelSelectionStateSchema>

export const hostScopeStatusSchema = z.enum(["active", "expired", "revoked"])
export type HostScopeStatus = z.infer<typeof hostScopeStatusSchema>

export const hostSessionScopeSchema = z
  .object({
    workspaceId: z.string().min(1),
    principalId: z.string().min(1),
    actorRole: z.string().min(1),
    authorizationEpoch: z.string().min(1),
    authorizationExpiresAt: z.string().optional(),
    pinnedRevisions: z.record(z.string(), z.string()),
    domainAttributes: z.record(
      z.string(),
      z.union([z.string(), z.number(), z.boolean(), z.null()]),
    ),
  })
  .strict()
export type HostSessionScope = z.infer<typeof hostSessionScopeSchema>

export const hostScopeRefreshResultSchema = z
  .object({
    status: hostScopeStatusSchema,
    scope: hostSessionScopeSchema,
    staleObservationReason: z.string().optional(),
  })
  .strict()
export type HostScopeRefreshResult = z.infer<typeof hostScopeRefreshResultSchema>

export const turnContentPartSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("text"),
      text: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("image"),
      mimeType: z.string().min(1),
      byteLength: z.number().int().nonnegative(),
      digest: z.string().min(1),
      label: z.string().optional(),
    })
    .strict(),
])
export type TurnContentPart = z.infer<typeof turnContentPartSchema>

export const toolSideEffectKindSchema = z.enum([
  "read",
  "draft",
  "write",
  "compute",
])
export type ToolSideEffectKind = z.infer<typeof toolSideEffectKindSchema>

export const toolApprovalRecordSchema = z
  .object({
    approvalId: z.string().min(1),
    sessionId: z.string().min(1),
    turnId: z.string().min(1),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
    idempotencyKey: z.string().min(1),
    argumentsJson: z.string(),
    argumentsDigest: z.string().min(1),
    /**
     * Explicitly distinguishes tool/compute execution approval from
     * domain-level medical revision approval owned by the host/Core.
     */
    approvalRecordKind: z.literal("tool_execution_approval"),
    boundAuthorizationEpoch: z.string().min(1),
    boundPinnedRevisions: z.record(z.string(), z.string()),
    status: z.enum(["pending", "allowed", "denied", "expired"]),
    createdAt: z.string(),
    decidedBy: z.string().optional(),
    decidedAt: z.string().optional(),
    reason: z.string().optional(),
  })
  .strict()
export type ToolApprovalRecord = z.infer<typeof toolApprovalRecordSchema>

export const toolExecutionReceiptSchema = z
  .object({
    receiptId: z.string().min(1),
    idempotencyKey: z.string().min(1),
    sessionId: z.string().min(1),
    turnId: z.string().min(1),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
    sideEffectKind: toolSideEffectKindSchema,
    argumentsDigest: z.string().min(1),
    status: z.enum(["completed", "failed", "denied"]),
    output: z.unknown(),
    externalReceiptId: z.string().optional(),
    approvalId: z.string().optional(),
    authorizationEpoch: z.string().min(1),
    executedAt: z.string(),
    replayed: z.boolean().optional(),
  })
  .strict()
export type ToolExecutionReceipt = z.infer<typeof toolExecutionReceiptSchema>

export const contextCompactionSnapshotSchema = z
  .object({
    snapshotId: z.string().min(1),
    sessionId: z.string().min(1),
    sequence: z.number().int().positive(),
    trigger: z.enum(["manual", "auto_budget"]),
    createdAt: z.string(),
    compactedTurnCount: z.number().int().nonnegative(),
    reclaimedTokens: z.number().int().nonnegative(),
    summaryTokens: z.number().int().nonnegative(),
    summaryText: z.string(),
    pinnedScope: hostSessionScopeSchema,
    pinnedRevisions: z.record(z.string(), z.string()),
    preservedToolReceiptIds: z.array(z.string()),
    preservedPendingApprovalIds: z.array(z.string()),
  })
  .strict()
export type ContextCompactionSnapshot = z.infer<
  typeof contextCompactionSnapshotSchema
>

export const turnUsageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
  })
  .strict()
export type TurnUsage = z.infer<typeof turnUsageSchema>

export const turnReceiptSchema = z
  .object({
    turnId: z.string().min(1),
    sessionId: z.string().min(1),
    sequence: z.number().int().positive(),
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    sourceKind: modelSourceKindSchema,
    destinationClass: inferenceDestinationClassSchema,
    requestedThinkingLevel: thinkingLevelSchema,
    submittedThinkingLevel: thinkingLevelSchema,
    fallbackApplied: z.boolean(),
    fallbackReason: thinkingFallbackResolutionSchema.shape.reason,
    thinkingMode: thinkingModeSchema,
    supportsImages: z.boolean(),
    supportsTools: z.boolean(),
    hadImagePayload: z.boolean(),
    status: z.enum([
      "completed",
      "awaiting_tool_approval",
      "awaiting_rebind",
      "stopped",
      "error",
    ]),
    assistantText: z.string(),
    toolReceiptIds: z.array(z.string()),
    pendingApprovalId: z.string().optional(),
    errorCode: z.string().optional(),
    warnings: z.array(z.string()),
    usage: turnUsageSchema,
    completedAt: z.string(),
  })
  .strict()
export type TurnReceipt = z.infer<typeof turnReceiptSchema>

export const sessionStatusSchema = z.enum([
  "idle",
  "running",
  "awaiting_tool_approval",
  "awaiting_rebind",
  "compacting",
  "stopped",
  "error",
])
export type SessionStatus = z.infer<typeof sessionStatusSchema>

export const sessionTurnMessageSchema = z
  .object({
    turnId: z.string().min(1),
    role: z.enum(["user", "assistant", "tool"]),
    contentText: z.string(),
    estimatedTokens: z.number().int().nonnegative(),
    authorizationEpoch: z.string().min(1),
    createdAt: z.string(),
  })
  .strict()
export type SessionTurnMessage = z.infer<typeof sessionTurnMessageSchema>

export const sessionObservationRecordSchema = z
  .object({
    observationId: z.string().min(1),
    toolName: z.string().min(1),
    receiptId: z.string().min(1),
    authorizationEpoch: z.string().min(1),
    pinnedRevisions: z.record(z.string(), z.string()),
    valid: z.boolean(),
    invalidatedReason: z.string().optional(),
    recordedAt: z.string(),
  })
  .strict()
export type SessionObservationRecord = z.infer<
  typeof sessionObservationRecordSchema
>

export const durableSessionRecordSchema = z
  .object({
    sessionId: z.string().min(1),
    title: z.string().min(1),
    status: sessionStatusSchema,
    sequence: z.number().int().nonnegative(),
    createdAt: z.string(),
    updatedAt: z.string(),
    scope: hostSessionScopeSchema,
    scopeStatus: hostScopeStatusSchema,
    modelSelection: modelSelectionStateSchema,
    activeMessages: z.array(sessionTurnMessageSchema),
    latestCompactionSnapshotId: z.string().nullable(),
    latestCompactionSummary: z.string().nullable(),
    compactionCount: z.number().int().nonnegative(),
    turnReceipts: z.array(turnReceiptSchema),
    pendingApprovals: z.array(toolApprovalRecordSchema),
    observations: z.array(sessionObservationRecordSchema),
    staleObservationsInvalidatedBeforeEpoch: z.string().nullable(),
  })
  .strict()
export type DurableSessionRecord = z.infer<typeof durableSessionRecordSchema>

export const agentSessionEventTypeSchema = z.enum([
  "session.created",
  "model.selected",
  "turn.started",
  "turn.text_delta",
  "turn.completed",
  "turn.failed",
  "tool.approval_requested",
  "tool.approval_resolved",
  "tool.executed",
  "tool.replayed",
  "context.compacted",
  "scope.refreshed",
  "scope.rebind_required",
  "scope.rebound",
  "session.stopped",
  "session.snapshot",
])
export type AgentSessionEventType = z.infer<typeof agentSessionEventTypeSchema>

export const agentSessionEventSchema = z
  .object({
    sessionId: z.string().min(1),
    sequence: z.number().int().positive(),
    timestamp: z.string(),
    type: agentSessionEventTypeSchema,
    payload: z.record(z.string(), z.unknown()),
  })
  .strict()
export type AgentSessionEvent = z.infer<typeof agentSessionEventSchema>

export type AgentRuntimeErrorCode =
  | "MODEL_NOT_FOUND"
  | "MOCK_NOT_EXPLICITLY_ENABLED"
  | "EGRESS_DESTINATION_DENIED"
  | "MODEL_IMAGE_UNSUPPORTED"
  | "MODEL_TOOLS_UNSUPPORTED"
  | "SESSION_NOT_FOUND"
  | "SESSION_ACCESS_DENIED"
  | "SESSION_STOPPED"
  | "SESSION_AWAITING_REBIND"
  | "SESSION_AWAITING_TOOL_APPROVAL"
  | "APPROVAL_NOT_FOUND"
  | "APPROVAL_ALREADY_RESOLVED"
  | "APPROVAL_SCOPE_STALE"
  | "TOOL_NOT_FOUND"
  | "INVALID_TOOL_ARGUMENTS"
  | "MODEL_INVOCATION_FAILED"
  | "IDEMPOTENCY_CONFLICT"
  | "INVALID_REBIND_SCOPE"

export class AgentRuntimeError extends Error {
  readonly code: AgentRuntimeErrorCode
  readonly details: Record<string, unknown>

  constructor(
    code: AgentRuntimeErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = "AgentRuntimeError"
    this.code = code
    this.details = details
  }
}
