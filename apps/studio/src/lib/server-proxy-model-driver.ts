import {
  AgentRuntimeError,
  classifyEndpointHost,
  evaluateEgressPolicy,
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
import type {
  AgentChatCompletionRequest,
  AgentChatImageAttachment,
  AgentChatMessage,
  AgentChatToolDefinition,
  LlmProviderKind,
  LlmReasoningEffort,
  LlmThinkingMode,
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

function maxDestinationClass(
  left: InferenceDestinationClass,
  right: InferenceDestinationClass,
): InferenceDestinationClass {
  return DESTINATION_RANK[left] >= DESTINATION_RANK[right] ? left : right
}

function resolveEffectiveEndpoint(
  target: ServerProxyProviderTarget,
  model: ModelCatalogEntry,
): {
  readonly endpointHost: string | null
  readonly destinationClass: InferenceDestinationClass
} {
  const rawCandidate = target.endpointUrl ?? target.baseUrl ?? null

  if (target.mode === "mock") {
    if (rawCandidate && rawCandidate.trim().length > 0) {
      const hostClass = classifyEndpointHost(rawCandidate)
      return {
        endpointHost: sanitizeEndpointHost(rawCandidate),
        destinationClass: maxDestinationClass(model.destinationClass, hostClass),
      }
    }
    return {
      endpointHost: model.endpointHost,
      destinationClass: model.destinationClass,
    }
  }

  if (rawCandidate && rawCandidate.trim().length > 0) {
    const hostClass = classifyEndpointHost(rawCandidate)
    return {
      endpointHost: sanitizeEndpointHost(rawCandidate) ?? rawCandidate.trim(),
      destinationClass: maxDestinationClass(model.destinationClass, hostClass),
    }
  }

  if (target.mode === "byok") {
    if (target.provider === "ollama") {
      const fallbackUrl = model.endpointHost ?? "http://127.0.0.1:11434"
      const hostClass = classifyEndpointHost(fallbackUrl)
      return {
        endpointHost: sanitizeEndpointHost(fallbackUrl) ?? "127.0.0.1:11434",
        destinationClass: maxDestinationClass(model.destinationClass, hostClass),
      }
    }
    // Fail closed for cloud BYOK providers when no explicit loopback/LAN baseUrl is set
    return {
      endpointHost: model.endpointHost,
      destinationClass: "external_cloud",
    }
  }

  // local-cli: classify from model.endpointHost (fail closed to external_cloud if unknown)
  const hostClass = classifyEndpointHost(model.endpointHost)
  return {
    endpointHost: model.endpointHost,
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

function buildChatMessages(
  request: ModelTurnRequest,
  systemPrompt: string | null,
  imageAttachments: readonly AgentChatImageAttachment[],
): AgentChatMessage[] {
  const messages: AgentChatMessage[] = []

  const sysParts: string[] = []
  if (systemPrompt && systemPrompt.trim().length > 0) {
    sysParts.push(systemPrompt.trim())
  }
  if (request.compactionSummary && request.compactionSummary.trim().length > 0) {
    sysParts.push(`Compacted context summary:\n${request.compactionSummary.trim()}`)
  }
  if (sysParts.length > 0) {
    messages.push({
      role: "system",
      content: sysParts.join("\n\n"),
    })
  }

  for (const msg of request.history) {
    messages.push({
      role: msg.role,
      content: msg.contentText,
    })
  }

  const lastHistory =
    request.history.length > 0
      ? request.history[request.history.length - 1]
      : null
  const historyAlreadyHasCurrentUserTurn =
    lastHistory !== null &&
    lastHistory.role === "user" &&
    lastHistory.turnId === request.turnId

  if (historyAlreadyHasCurrentUserTurn) {
    if (imageAttachments.length > 0) {
      const tail = messages[messages.length - 1]
      if (tail && tail.role === "user") {
        tail.images = [...imageAttachments]
      }
    }
  } else {
    const textContent = request.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n")
    if (textContent.length > 0 || imageAttachments.length > 0 || messages.length === 0) {
      messages.push({
        role: "user",
        content: textContent || "Inspect current medical context.",
        ...(imageAttachments.length > 0
          ? { images: [...imageAttachments] }
          : {}),
      })
    }
  }

  return messages
}

function parseToolArguments(raw: string): Record<string, unknown> {
  if (!raw || raw.trim().length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return {}
  } catch {
    return {}
  }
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

    const resolvedImages = this.#options.resolveImageAttachments
      ? await this.#options.resolveImageAttachments(request)
      : []
    const hasImagePayload =
      resolvedImages.length > 0 ||
      request.parts.some((part) => part.type === "image")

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

    // Fail-closed egress check BEFORE touching `/v1/agent/chat/stream`
    evaluateEgressPolicy({
      model: effectiveModel,
      policy,
      hasImagePayload,
      hasTools: request.tools.length > 0,
      explicitMockEnabled:
        this.#options.explicitMockEnabled ??
        effectiveModel.sourceKind === "explicit_mock",
    })

    const systemPrompt = this.#options.buildSystemPrompt
      ? this.#options.buildSystemPrompt(request)
      : null
    const messages = buildChatMessages(request, systemPrompt, resolvedImages)
    const tools =
      request.model.supportsTools && request.tools.length > 0
        ? mapToolDescriptors(request.tools)
        : undefined

    const payload: AgentChatCompletionRequest = {
      mode: target.mode,
      ...(target.localProviderId
        ? { localProviderId: target.localProviderId }
        : {}),
      ...(target.provider ? { provider: target.provider } : {}),
      ...(target.baseUrl ? { baseUrl: target.baseUrl } : {}),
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
    const result = await streamFn(this.#options.connection, payload, {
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
          onEvent({ type: "error", code: evt.code, message: evt.message })
        }
      },
    })

    const toolCalls: ModelToolCallProposal[] = result.toolCalls.map((tc) => ({
      callId: tc.id,
      name: tc.name,
      arguments: parseToolArguments(tc.arguments),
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
