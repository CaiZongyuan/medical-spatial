import {
  AgentRuntimeError,
  classifyEndpointHost,
  evaluateEgressPolicy,
  redactSecrets,
  sanitizeEndpointHost,
  type EgressAuthorizationPolicy,
  type InferenceDestinationClass,
  type ModelCatalogEntry,
  type ModelInferenceDriverPort,
  type ModelToolCallProposal,
  type ModelTurnRequest,
  type ModelTurnResponse,
  type ModelTurnStreamEvent,
  type ToolDescriptor,
} from "@medical-spatial/agent-sdk"
import {
  sanitizePublicMessage,
  type AgentChatCompletionRequest,
  type AgentChatImageAttachment,
  type AgentChatMessage,
  type AgentChatToolDefinition,
  type LlmProviderKind,
  type LlmReasoningEffort,
  type LlmThinkingMode,
} from "@medical-spatial/contracts"
import { streamAgentChat } from "./studio-agent-providers-api"
import type { StudioConnectionConfig } from "./studio-types"

export interface ServerProxyProviderTarget {
  readonly mode: "local-cli" | "byok" | "mock"
  readonly localProviderId?: string
  readonly provider?: LlmProviderKind
  readonly baseUrl?: string
  readonly apiKey?: string
  readonly modelId?: string
  readonly reasoningEffort?: LlmReasoningEffort
  readonly thinkingMode?: LlmThinkingMode
  readonly temperature?: number
  readonly maxTokens?: number
  /**
   * Optional explicit endpoint host/URL used to classify the real inference
   * egress destination (`local_loopback` | `private_lan` | `external_cloud`).
   */
  readonly endpointUrl?: string | null
}

export interface ServerProxyModelDriverOptions {
  readonly connection: StudioConnectionConfig
  readonly target:
    | ServerProxyProviderTarget
    | ((request: ModelTurnRequest) => ServerProxyProviderTarget)
  readonly egressPolicy:
    | EgressAuthorizationPolicy
    | (() => EgressAuthorizationPolicy)
  readonly resolveImageAttachments?: (
    request: ModelTurnRequest,
  ) =>
    | readonly AgentChatImageAttachment[]
    | Promise<readonly AgentChatImageAttachment[]>
  readonly resolveToolResultImages?: (
    request: ModelTurnRequest,
  ) =>
    | readonly AgentChatImageAttachment[]
    | Promise<readonly AgentChatImageAttachment[]>
  readonly buildSystemPrompt?: (request: ModelTurnRequest) => string | null
  readonly explicitMockEnabled?: boolean
  readonly fetchImpl?: typeof globalThis.fetch
  readonly streamChatImpl?: typeof streamAgentChat
}

const DESTINATION_RANK: Record<InferenceDestinationClass, number> = {
  local_loopback: 0,
  private_lan: 1,
  external_cloud: 2,
}

const DEFAULT_OLLAMA_LOOPBACK_URL = "http://127.0.0.1:11434/v1"
const DATA_IMAGE_URI_PATTERN = /data:image\/[a-z0-9.+-]+;base64,/i
const INLINE_IMAGE_MARKER_PATTERN = /\[image:[^\]]+\]/i

function maxDestinationClass(
  left: InferenceDestinationClass,
  right: InferenceDestinationClass,
): InferenceDestinationClass {
  return DESTINATION_RANK[left] >= DESTINATION_RANK[right] ? left : right
}

function safeSanitizeEndpointHost(
  rawUrlOrHost: string | null | undefined,
): string | null {
  if (!rawUrlOrHost || rawUrlOrHost.trim().length === 0) return null
  const trimmed = rawUrlOrHost.trim()
  const direct = sanitizeEndpointHost(trimmed)
  if (direct) return direct
  // Bare host[:port] without scheme: validate cleanly via synthetic https:// URL
  if (!trimmed.includes("://") && !/[\s@\\]/.test(trimmed)) {
    return sanitizeEndpointHost(`https://${trimmed}`)
  }
  return null
}

function resolveEffectiveEndpoint(
  target: ServerProxyProviderTarget,
  model: ModelCatalogEntry,
): {
  readonly endpointHost: string | null
  readonly destinationClass: InferenceDestinationClass
  readonly pinnedBaseUrl?: string
} {
  const baseUrlTrimmed = target.baseUrl?.trim() || null
  const endpointUrlTrimmed = target.endpointUrl?.trim() || null

  // Collect ALL non-empty declared/configured endpoints and classify WORST-CASE
  // so an empty or loopback endpointUrl can NEVER shadow an external cloud baseUrl.
  const presentCandidates: Array<{
    readonly raw: string
    readonly sanitized: string | null
    readonly cls: InferenceDestinationClass
  }> = []

  for (const raw of [baseUrlTrimmed, endpointUrlTrimmed]) {
    if (!raw) continue
    presentCandidates.push({
      raw,
      sanitized: safeSanitizeEndpointHost(raw),
      cls: classifyEndpointHost(raw),
    })
  }

  if (target.mode === "mock") {
    if (presentCandidates.length > 0) {
      let worst = presentCandidates[0]!
      for (const c of presentCandidates.slice(1)) {
        if (DESTINATION_RANK[c.cls] > DESTINATION_RANK[worst.cls]) {
          worst = c
        }
      }
      return {
        endpointHost: worst.sanitized,
        destinationClass: maxDestinationClass(model.destinationClass, worst.cls),
      }
    }
    return {
      endpointHost: safeSanitizeEndpointHost(model.endpointHost),
      destinationClass: model.destinationClass,
    }
  }

  if (target.mode === "byok" && baseUrlTrimmed === null) {
    if (target.provider === "ollama") {
      // Pin loopback URL explicitly in outgoing payload (even when endpointUrl is also provided)
      // so Core's stored remote credentials cannot override it, while preserving any higher-exposure
      // class declared by model.destinationClass, model.endpointHost, or endpointUrl.
      const endpointClass = endpointUrlTrimmed
        ? classifyEndpointHost(endpointUrlTrimmed)
        : "local_loopback"
      const modelHostClass = model.endpointHost
        ? classifyEndpointHost(model.endpointHost)
        : "local_loopback"
      const worstClass = maxDestinationClass(
        maxDestinationClass(model.destinationClass, modelHostClass),
        endpointClass,
      )
      const effectiveHost =
        worstClass === "local_loopback"
          ? "127.0.0.1:11434"
          : DESTINATION_RANK[endpointClass] >= DESTINATION_RANK[modelHostClass] &&
              endpointUrlTrimmed
            ? safeSanitizeEndpointHost(endpointUrlTrimmed)
            : safeSanitizeEndpointHost(model.endpointHost)
      return {
        endpointHost: effectiveHost,
        destinationClass: worstClass,
        ...(worstClass === "local_loopback"
          ? { pinnedBaseUrl: DEFAULT_OLLAMA_LOOPBACK_URL }
          : {}),
      }
    }
    // Non-ollama BYOK with omitted baseUrl: Core ignores endpointUrl and uses stored?.baseUrl
    // or DEFAULT_BASE_URLS[provider], so NEVER let endpointUrl downgrade below external_cloud.
    return {
      endpointHost: safeSanitizeEndpointHost(
        model.endpointHost ?? endpointUrlTrimmed,
      ),
      destinationClass: "external_cloud",
    }
  }

  if (presentCandidates.length > 0) {
    let worst = presentCandidates[0]!
    for (const c of presentCandidates.slice(1)) {
      if (DESTINATION_RANK[c.cls] > DESTINATION_RANK[worst.cls]) {
        worst = c
      }
    }
    const modelHostClass = model.endpointHost
      ? classifyEndpointHost(model.endpointHost)
      : worst.cls
    const worstClass = maxDestinationClass(
      maxDestinationClass(model.destinationClass, modelHostClass),
      worst.cls,
    )
    const effectiveHost =
      DESTINATION_RANK[modelHostClass] > DESTINATION_RANK[worst.cls]
        ? safeSanitizeEndpointHost(model.endpointHost)
        : worst.sanitized
    return {
      endpointHost: effectiveHost,
      destinationClass: worstClass,
    }
  }

  // local-cli: classify from model.endpointHost (fail closed to external_cloud if unknown)
  const hostClass = classifyEndpointHost(model.endpointHost)
  return {
    endpointHost: safeSanitizeEndpointHost(model.endpointHost),
    destinationClass: maxDestinationClass(model.destinationClass, hostClass),
  }
}

function formatToolDescription(tool: ToolDescriptor): string {
  const unitEntries = tool.units ? Object.entries(tool.units) : []
  const unitSuffix =
    unitEntries.length > 0
      ? ` [units: ${unitEntries.map(([k, v]) => `${k}=${v}`).join(", ")}]`
      : ""
  const full = `${tool.description}${unitSuffix}`
  return full.length > 1000 ? full.slice(0, 997) + "..." : full
}

function mapToolDescriptors(
  tools: readonly ToolDescriptor[],
): AgentChatToolDefinition[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: formatToolDescription(tool),
    parameters: tool.parameters
      ? { ...tool.parameters }
      : {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
  }))
}

function containsImageDataInValue(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || value === undefined) return false
  if (typeof value === "string") {
    return (
      DATA_IMAGE_URI_PATTERN.test(value) ||
      INLINE_IMAGE_MARKER_PATTERN.test(value)
    )
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsImageDataInValue(item, depth + 1))
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>
    if (
      typeof rec.mimeType === "string" &&
      rec.mimeType.toLowerCase().startsWith("image/")
    ) {
      return true
    }
    if (typeof rec.pngBase64 === "string" && rec.pngBase64.length > 0) {
      return true
    }
    return Object.values(rec).some((entry) =>
      containsImageDataInValue(entry, depth + 1),
    )
  }
  return false
}

function buildChatMessages(
  request: ModelTurnRequest,
  systemPrompt: string | null,
  imageAttachments: readonly AgentChatImageAttachment[],
  toolResultImages: readonly AgentChatImageAttachment[] = [],
): AgentChatMessage[] {
  const messages: AgentChatMessage[] = []

  const sysParts: string[] = []
  if (systemPrompt && systemPrompt.trim().length > 0) {
    sysParts.push(systemPrompt.trim())
  }
  if (request.compactionSummary && request.compactionSummary.trim().length > 0) {
    sysParts.push(
      `Compacted context summary:\n${request.compactionSummary.trim()}`,
    )
  }
  if (sysParts.length > 0) {
    messages.push({
      role: "system",
      content: sysParts.join("\n\n"),
    })
  }

  const isFollowUpWithToolResults =
    (request.toolRounds !== undefined && request.toolRounds.length > 0) ||
    (request.toolResults !== undefined && request.toolResults.length > 0)

  let attachedImagesToUserTurn = false
  let hasCurrentUserTurnInHistory = false

  for (const msg of request.history) {
    // Skip raw role:"tool" summaries for the current turn when we emit properly
    // paired assistant(toolCalls) + tool(toolCallId, toolName) messages below.
    if (
      isFollowUpWithToolResults &&
      msg.role === "tool" &&
      msg.turnId === request.turnId
    ) {
      continue
    }
    // Historical role:"tool" messages from prior turns lack toolCallId in SessionTurnMessage;
    // fold them as assistant context notes so OpenAI/Anthropic APIs never reject orphaned tool roles.
    if (msg.role === "tool") {
      messages.push({
        role: "assistant",
        content: `[Tool result] ${msg.contentText}`,
      })
      continue
    }
    const isCurrentUserTurn =
      msg.role === "user" && msg.turnId === request.turnId
    if (isCurrentUserTurn) {
      hasCurrentUserTurnInHistory = true
      const shouldAttachImages =
        imageAttachments.length > 0 &&
        !isFollowUpWithToolResults &&
        !attachedImagesToUserTurn
      if (shouldAttachImages) attachedImagesToUserTurn = true
      messages.push({
        role: "user",
        content: msg.contentText,
        ...(shouldAttachImages ? { images: [...imageAttachments] } : {}),
      })
      continue
    }
    messages.push({
      role: msg.role,
      content: msg.contentText,
    })
  }

  if (!hasCurrentUserTurnInHistory) {
    const textContent = request.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n")
    if (
      textContent.length > 0 ||
      imageAttachments.length > 0 ||
      messages.length === 0
    ) {
      messages.push({
        role: "user",
        content: textContent || "Inspect current medical context.",
        ...(imageAttachments.length > 0 && !isFollowUpWithToolResults
          ? { images: [...imageAttachments] }
          : {}),
      })
    }
  }

  if (isFollowUpWithToolResults) {
    if (request.toolRounds && request.toolRounds.length > 0) {
      for (const round of request.toolRounds) {
        const assistantCalls = round.toolCalls.map((call) => ({
          id: call.callId,
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        }))
        messages.push({
          role: "assistant",
          content: round.assistantText ? round.assistantText : null,
          toolCalls: assistantCalls,
        })
        for (const receipt of round.toolResults) {
          messages.push({
            role: "tool",
            toolCallId: receipt.toolCallId,
            toolName: receipt.toolName,
            content:
              typeof receipt.output === "string"
                ? receipt.output
                : JSON.stringify(receipt.output ?? {}),
          })
        }
      }
    } else if (request.toolResults) {
      const assistantCalls =
        request.assistantToolCalls && request.assistantToolCalls.length > 0
          ? request.assistantToolCalls.map((call) => ({
              id: call.callId,
              name: call.name,
              arguments: JSON.stringify(call.arguments),
            }))
          : request.toolResults.map((receipt) => ({
              id: receipt.toolCallId,
              name: receipt.toolName,
              arguments: "{}",
            }))
      messages.push({
        role: "assistant",
        content: null,
        toolCalls: assistantCalls,
      })
      for (const receipt of request.toolResults) {
        messages.push({
          role: "tool",
          toolCallId: receipt.toolCallId,
          toolName: receipt.toolName,
          content:
            typeof receipt.output === "string"
              ? receipt.output
              : JSON.stringify(receipt.output ?? {}),
        })
      }
    }
    if (toolResultImages.length > 0) {
      messages.push({
        role: "user",
        content: `以上 ${toolResultImages.length} 张为你刚刚通过视觉工具自主查看的实时 CT 切片画面，请直接基于真实像素表现继续完成分析与回复。`,
        images: [...toolResultImages],
      })
    }
  }

  return messages
}

function parseToolArgumentsStrict(
  toolName: string,
  callId: string,
  raw: string,
): Record<string, unknown> {
  if (!raw || raw.trim().length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new AgentRuntimeError(
      "INVALID_TOOL_ARGUMENTS",
      `Model emitted malformed JSON arguments for tool "${toolName}" (callId=${callId}).`,
      { toolName, callId, reason: "MALFORMED_TOOL_CALL_JSON" },
    )
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AgentRuntimeError(
      "INVALID_TOOL_ARGUMENTS",
      `Model emitted non-object arguments for tool "${toolName}" (callId=${callId}).`,
      { toolName, callId, reason: "NON_OBJECT_TOOL_CALL_ARGUMENTS" },
    )
  }
  return parsed as Record<string, unknown>
}

/**
 * Unified `ModelInferenceDriverPort` implementation backed by Core's
 * `/v1/agent/chat/stream` proxy (`streamAgentChat`).
 *
 * Enforces `evaluateEgressPolicy()` BEFORE forwarding any request or CT PNG
 * `AgentChatImageAttachment`, classifying actual provider destination class
 * (`local_loopback` | `private_lan` | `external_cloud`) fail-closed.
 */
export class ServerProxyModelDriver implements ModelInferenceDriverPort {
  readonly #options: ServerProxyModelDriverOptions

  constructor(options: ServerProxyModelDriverOptions) {
    this.#options = options
  }

  async invokeTurn(request: ModelTurnRequest): Promise<ModelTurnResponse> {
    return this.streamTurn(request, () => {})
  }

  async streamTurn(
    request: ModelTurnRequest,
    onEvent: (event: ModelTurnStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<ModelTurnResponse> {
    const target =
      typeof this.#options.target === "function"
        ? this.#options.target(request)
        : this.#options.target
    const policy =
      typeof this.#options.egressPolicy === "function"
        ? this.#options.egressPolicy()
        : this.#options.egressPolicy

    const isFollowUpWithToolResults =
      (Array.isArray(request.toolRounds) && request.toolRounds.length > 0) ||
      (Array.isArray(request.toolResults) && request.toolResults.length > 0)

    const resolvedImages = this.#options.resolveImageAttachments
      ? await this.#options.resolveImageAttachments(request)
      : []
    const resolvedToolImages =
      isFollowUpWithToolResults && this.#options.resolveToolResultImages
        ? await this.#options.resolveToolResultImages(request)
        : []

    const hasImagePayload =
      resolvedImages.length > 0 ||
      resolvedToolImages.length > 0 ||
      request.parts.some((part) => part.type === "image") ||
      request.history.some((msg) => containsImageDataInValue(msg.contentText)) ||
      (request.toolResults?.some((receipt) =>
        containsImageDataInValue(receipt.output),
      ) ??
        false) ||
      (request.toolRounds?.some((round) =>
        round.toolResults.some((receipt) =>
          containsImageDataInValue(receipt.output),
        ),
      ) ??
        false)

    if (
      hasImagePayload &&
      request.scope.domainAttributes.modelPixelAccessAuthorized === false
    ) {
      throw new AgentRuntimeError(
        "EGRESS_DESTINATION_DENIED",
        "Model pixel access is not authorized in the active host scope; refusing to transmit CT image attachment.",
        {
          reason: "MODEL_PIXEL_ACCESS_DENIED",
          providerId: request.model.providerId,
          modelId: target.modelId ?? request.model.modelId,
        },
      )
    }

    const effectiveEndpoint = resolveEffectiveEndpoint(target, request.model)
    const effectiveModel: ModelCatalogEntry = {
      ...request.model,
      sourceKind:
        target.mode === "mock" ? "explicit_mock" : request.model.sourceKind,
      endpointHost: effectiveEndpoint.endpointHost,
      destinationClass: effectiveEndpoint.destinationClass,
    }

    // Fail-closed egress check BEFORE touching `/v1/agent/chat/stream`.
    // Never bypass requireExplicitMockOptIn: explicitMockEnabled must be explicitly opted in.
    evaluateEgressPolicy({
      model: effectiveModel,
      policy,
      hasImagePayload,
      hasTools: request.tools.length > 0,
      explicitMockEnabled: this.#options.explicitMockEnabled === true,
    })

    const systemPrompt = this.#options.buildSystemPrompt
      ? this.#options.buildSystemPrompt(request)
      : null
    const messages = buildChatMessages(
      request,
      systemPrompt,
      resolvedImages,
      resolvedToolImages,
    )
    const tools =
      request.model.supportsTools && request.tools.length > 0
        ? mapToolDescriptors(request.tools)
        : undefined

    const outgoingBaseUrl =
      target.baseUrl?.trim() || effectiveEndpoint.pinnedBaseUrl

    const payload: AgentChatCompletionRequest = {
      mode: target.mode,
      ...(target.localProviderId
        ? { localProviderId: target.localProviderId }
        : {}),
      ...(target.provider ? { provider: target.provider } : {}),
      ...(outgoingBaseUrl ? { baseUrl: outgoingBaseUrl } : {}),
      ...(target.apiKey ? { apiKey: target.apiKey } : {}),
      modelId: target.modelId ?? request.model.modelId,
      reasoningEffort:
        target.reasoningEffort ?? request.submittedThinkingLevel,
      thinkingMode: target.thinkingMode ?? request.thinkingMode,
      ...(target.temperature !== undefined
        ? { temperature: target.temperature }
        : {}),
      ...(target.maxTokens !== undefined
        ? { maxTokens: target.maxTokens }
        : {}),
      messages,
      ...(tools ? { tools } : {}),
    }

    const streamFn = this.#options.streamChatImpl ?? streamAgentChat
    let result
    try {
      result = await streamFn(this.#options.connection, payload, {
        fetchImpl: this.#options.fetchImpl,
        signal,
        onEvent: (evt) => {
          if (evt.type === "start") {
            onEvent({
              type: "start",
              providerId: evt.provider,
              modelId: evt.modelId,
            })
          } else if (evt.type === "thinking_delta") {
            onEvent({ type: "thinking_delta", delta: evt.delta })
          } else if (evt.type === "text_delta") {
            onEvent({ type: "text_delta", delta: evt.delta })
          } else if (evt.type === "error") {
            onEvent({
              type: "error",
              code: evt.code,
              message: sanitizePublicMessage(
                redactSecrets(evt.message),
                "Model proxy stream error.",
              ),
            })
          }
        },
      })
    } catch (err) {
      if (err instanceof AgentRuntimeError) throw err
      const safeMsg = sanitizePublicMessage(
        redactSecrets(
          err instanceof Error ? err.message : "Model proxy request failed.",
        ),
        "Model proxy request failed.",
      )
      throw new AgentRuntimeError("MODEL_INVOCATION_FAILED", safeMsg, {
        providerId: request.model.providerId,
        modelId: target.modelId ?? request.model.modelId,
      })
    }

    const toolCalls: ModelToolCallProposal[] = result.toolCalls.map((tc) => ({
      callId: tc.id,
      name: tc.name,
      arguments: parseToolArgumentsStrict(tc.name, tc.id, tc.arguments),
    }))
    for (const tc of toolCalls) {
      onEvent({ type: "tool_call", toolCall: tc })
    }

    const response: ModelTurnResponse = {
      assistantText: result.content,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(result.usage
        ? {
            usage: {
              inputTokens: result.usage.promptTokens,
              outputTokens: result.usage.completionTokens,
              totalTokens:
                result.usage.promptTokens + result.usage.completionTokens,
            },
          }
        : {}),
    }
    onEvent({ type: "done", response })
    return response
  }
}
