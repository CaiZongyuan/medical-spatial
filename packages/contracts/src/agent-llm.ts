import { z } from "zod"

export const LlmCatalogApiSchema = z.enum([
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
  "google-generative-ai",
  "mock",
])
export type LlmCatalogApi = z.infer<typeof LlmCatalogApiSchema>

export const LlmProviderKindSchema = z.enum([
  "openai-compatible",
  "anthropic",
  "gemini",
  "ollama",
  "mock",
])
export type LlmProviderKind = z.infer<typeof LlmProviderKindSchema>

export const LlmByokProviderKindSchema = z.enum([
  "openai-compatible",
  "anthropic",
  "gemini",
  "ollama",
])
export type LlmByokProviderKind = z.infer<typeof LlmByokProviderKindSchema>

export const LlmRuntimeModeSchema = z.enum([
  "local-tools",
  "local-cli",
  "byok",
  "mock",
])
export type LlmRuntimeMode = z.infer<typeof LlmRuntimeModeSchema>

export const LlmReasoningEffortSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
])
export type LlmReasoningEffort = z.infer<typeof LlmReasoningEffortSchema>

export const LlmThinkingModeSchema = z.enum(["auto", "adaptive", "budget"])
export type LlmThinkingMode = z.infer<typeof LlmThinkingModeSchema>

export const LlmLocalProviderSourceSchema = z.enum(["pi", "claude", "codex"])
export type LlmLocalProviderSource = z.infer<typeof LlmLocalProviderSourceSchema>

export const LlmAuthKindSchema = z.enum([
  "none",
  "api-key",
  "bearer-token",
  "oauth",
  "env-var",
])
export type LlmAuthKind = z.infer<typeof LlmAuthKindSchema>

export const LlmCatalogModelSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(240),
  api: LlmCatalogApiSchema,
  contextWindow: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
  reasoning: z.boolean(),
  supportedThinkingLevels: z.array(LlmReasoningEffortSchema).min(1),
  supportsAdaptiveThinking: z.boolean(),
  defaultThinkingLevel: LlmReasoningEffortSchema.optional(),
  isDefault: z.boolean().optional(),
})
export type LlmCatalogModel = z.infer<typeof LlmCatalogModelSchema>

export const LlmLocalProviderSummarySchema = z.object({
  id: z.string().min(1).max(160),
  source: LlmLocalProviderSourceSchema,
  providerKey: z.string().min(1).max(120),
  displayName: z.string().min(1).max(200),
  api: LlmCatalogApiSchema,
  baseUrlHost: z.string().max(240).nullable(),
  originPath: z.string().min(1).max(240),
  authReady: z.boolean(),
  authKind: LlmAuthKindSchema,
  defaultModelId: z.string().max(200).nullable(),
  defaultThinkingLevel: LlmReasoningEffortSchema.nullable(),
  models: z.array(LlmCatalogModelSchema),
})
export type LlmLocalProviderSummary = z.infer<typeof LlmLocalProviderSummarySchema>

export const LlmStoredCredentialStatusSchema = z.object({
  configured: z.boolean(),
  keyPreview: z.string().max(64).nullable(),
  baseUrlHost: z.string().max(240).nullable(),
  updatedAt: z.string().nullable(),
})
export type LlmStoredCredentialStatus = z.infer<
  typeof LlmStoredCredentialStatusSchema
>

export const LlmProviderCatalogDataSchema = z.object({
  discoveryEnabled: z.boolean(),
  scannedAt: z.string(),
  localProviders: z.array(LlmLocalProviderSummarySchema),
  byokCredentials: z.object({
    "openai-compatible": LlmStoredCredentialStatusSchema,
    anthropic: LlmStoredCredentialStatusSchema,
    gemini: LlmStoredCredentialStatusSchema,
    ollama: LlmStoredCredentialStatusSchema,
  }),
})
export type LlmProviderCatalogData = z.infer<typeof LlmProviderCatalogDataSchema>

export const SaveLlmCredentialRequestSchema = z.object({
  provider: LlmByokProviderKindSchema,
  apiKey: z.string().trim().min(1).max(4096),
  baseUrl: z.string().trim().max(500).optional(),
})
export type SaveLlmCredentialRequest = z.infer<
  typeof SaveLlmCredentialRequestSchema
>

export const TestLlmProviderRequestSchema = z.object({
  mode: LlmRuntimeModeSchema,
  localProviderId: z.string().trim().min(1).max(160).optional(),
  provider: LlmProviderKindSchema.optional(),
  baseUrl: z.string().trim().max(500).optional(),
  modelId: z.string().trim().max(200).optional(),
  apiKey: z.string().trim().max(4096).optional(),
  reasoningEffort: LlmReasoningEffortSchema.optional(),
  thinkingMode: LlmThinkingModeSchema.optional(),
})
export type TestLlmProviderRequest = z.infer<typeof TestLlmProviderRequestSchema>

export const TestLlmProviderResultSchema = z.object({
  ok: z.boolean(),
  provider: z.string(),
  modelId: z.string(),
  api: LlmCatalogApiSchema.optional(),
  latencyMs: z.number().int().nonnegative(),
  errorCode: z.string().optional(),
  message: z.string(),
  replyPreview: z.string().optional(),
})
export type TestLlmProviderResult = z.infer<typeof TestLlmProviderResultSchema>

export const AgentChatToolDefinitionSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(1000),
  parameters: z.record(z.string(), z.unknown()),
})
export type AgentChatToolDefinition = z.infer<
  typeof AgentChatToolDefinitionSchema
>

export const AgentChatToolCallSchema = z.object({
  id: z.string().min(1).max(160),
  name: z.string().min(1).max(120),
  arguments: z.string(),
})
export type AgentChatToolCall = z.infer<typeof AgentChatToolCallSchema>

export const AgentChatImageAttachmentSchema = z.object({
  dataUrl: z.string().min(20).max(12_000_000),
  label: z.string().max(160).optional(),
})
export type AgentChatImageAttachment = z.infer<
  typeof AgentChatImageAttachmentSchema
>

export const AgentChatMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string().nullable().optional(),
  images: z.array(AgentChatImageAttachmentSchema).max(6).optional(),
  toolCallId: z.string().max(160).optional(),
  toolName: z.string().max(120).optional(),
  toolCalls: z.array(AgentChatToolCallSchema).optional(),
})
export type AgentChatMessage = z.infer<typeof AgentChatMessageSchema>

export const AgentChatCompletionRequestSchema = z.object({
  mode: z.enum(["local-cli", "byok", "mock"]),
  localProviderId: z.string().trim().min(1).max(160).optional(),
  provider: LlmProviderKindSchema.optional(),
  baseUrl: z.string().trim().max(500).optional(),
  modelId: z.string().trim().max(200).optional(),
  apiKey: z.string().trim().max(4096).optional(),
  reasoningEffort: LlmReasoningEffortSchema.optional(),
  thinkingMode: LlmThinkingModeSchema.optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(16).max(32768).optional(),
  messages: z.array(AgentChatMessageSchema).min(1).max(80),
  tools: z.array(AgentChatToolDefinitionSchema).max(64).optional(),
})
export type AgentChatCompletionRequest = z.infer<
  typeof AgentChatCompletionRequestSchema
>

export const AgentChatCompletionResultSchema = z.object({
  provider: z.string(),
  modelId: z.string(),
  api: LlmCatalogApiSchema,
  latencyMs: z.number().int().nonnegative(),
  ttftMs: z.number().int().nonnegative().optional(),
  tokensPerSecond: z.number().nonnegative().optional(),
  content: z.string(),
  thinking: z.string().optional(),
  toolCalls: z.array(AgentChatToolCallSchema),
  usage: z
    .object({
      promptTokens: z.number().int().nonnegative(),
      completionTokens: z.number().int().nonnegative(),
      cacheReadTokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
})
export type AgentChatCompletionResult = z.infer<
  typeof AgentChatCompletionResultSchema
>

export const AgentChatStreamEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("start"),
    provider: z.string(),
    modelId: z.string(),
    api: LlmCatalogApiSchema,
  }),
  z.object({
    type: z.literal("thinking_delta"),
    delta: z.string(),
  }),
  z.object({
    type: z.literal("text_delta"),
    delta: z.string(),
  }),
  z.object({
    type: z.literal("done"),
    result: AgentChatCompletionResultSchema,
  }),
  z.object({
    type: z.literal("error"),
    code: z.string(),
    message: z.string(),
  }),
])
export type AgentChatStreamEvent = z.infer<typeof AgentChatStreamEventSchema>
