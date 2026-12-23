import type {
  AgentChatCompletionRequest,
  AgentChatCompletionResult,
  AgentChatImageAttachment,
  AgentChatMessage,
  AgentChatStreamEvent,
  AgentChatToolCall,
  AgentChatToolDefinition,
  LlmByokProviderKind,
  LlmCatalogApi,
  LlmProviderCatalogData,
  LlmProviderKind,
  LlmReasoningEffort,
  LlmThinkingMode,
  TestLlmProviderRequest,
  TestLlmProviderResult,
} from "@medical-spatial/contracts"
import {
  LocalCliProviderStore,
  redactLlmSecrets,
  type LocalCliProviderDiscoveryOptions,
} from "./local-cli-providers.js"
import { ServerLlmCredentialStore } from "./llm-credential-store.js"

export interface AgentLlmRuntimeOptions {
  readonly localCli?: LocalCliProviderDiscoveryOptions
  readonly credentialStateDir?: string
  readonly fetchImpl?: typeof globalThis.fetch
}

interface ResolvedLiveTarget {
  readonly publicProvider: string
  readonly api: Exclude<LlmCatalogApi, "mock">
  readonly baseUrl: string
  readonly modelId: string
  readonly apiKey?: string
  readonly useBearerHeader: boolean
  readonly headers?: Readonly<Record<string, string>>
  readonly reasoningEffort?: LlmReasoningEffort
  readonly thinkingMode?: LlmThinkingMode
  readonly secrets: readonly string[]
}

const DEFAULT_BASE_URLS: Record<LlmByokProviderKind, string> = {
  "openai-compatible": "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  ollama: "http://127.0.0.1:11434/v1",
}

const DEFAULT_MODELS: Record<LlmByokProviderKind, string> = {
  "openai-compatible": "gpt-4.1-mini",
  anthropic: "claude-sonnet-4-5",
  gemini: "gemini-2.5-flash",
  ollama: "qwen3:32b",
}

function defaultApiForByok(
  provider: LlmByokProviderKind,
): Exclude<LlmCatalogApi, "mock"> {
  switch (provider) {
    case "anthropic":
      return "anthropic-messages"
    case "gemini":
      return "google-generative-ai"
    case "ollama":
    case "openai-compatible":
      return "openai-completions"
  }
}

function classifyLlmError(message: string): {
  readonly code: string
  readonly message: string
} {
  const lower = message.toLowerCase()
  if (
    lower.includes("401") ||
    lower.includes("403") ||
    lower.includes("unauthorized") ||
    lower.includes("invalid_api_key") ||
    lower.includes("authentication")
  ) {
    return { code: "LLM_AUTH_FAILED", message }
  }
  if (
    lower.includes("unconfigured") ||
    lower.includes("missing api key") ||
    lower.includes("未配置")
  ) {
    return { code: "LLM_PROVIDER_UNCONFIGURED", message }
  }
  if (
    lower.includes("429") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    lower.includes("quota")
  ) {
    return { code: "LLM_RATE_LIMITED", message }
  }
  if (
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("aborted")
  ) {
    return { code: "LLM_TIMEOUT", message }
  }
  return { code: "LLM_REQUEST_FAILED", message }
}

function parseDataUrlImage(
  attachment: AgentChatImageAttachment,
): { readonly mediaType: string; readonly base64: string; readonly dataUrl: string } | null {
  const raw = attachment.dataUrl.trim()
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(raw)
  if (!match) return null
  const mediaType = match[1]!.toLowerCase()
  const base64 = match[2]!.replace(/\s+/g, "")
  if (base64.length < 16) return null
  return {
    mediaType,
    base64,
    dataUrl: `data:${mediaType};base64,${base64}`,
  }
}

function extractSystemText(messages: readonly AgentChatMessage[]): string {
  return messages
    .filter((m) => m.role === "system" && typeof m.content === "string")
    .map((m) => m.content!.trim())
    .filter(Boolean)
    .join("\n\n")
}

function mapEffortToOpenAi(
  effort: LlmReasoningEffort | undefined,
): "low" | "medium" | "high" | undefined {
  if (!effort || effort === "off") return undefined
  if (effort === "minimal" || effort === "low") return "low"
  if (effort === "medium") return "medium"
  return "high"
}

function mapEffortToBudgetTokens(effort: LlmReasoningEffort): number {
  switch (effort) {
    case "minimal":
      return 1024
    case "low":
      return 2048
    case "medium":
      return 6144
    case "high":
      return 12288
    case "xhigh":
      return 20480
    case "max":
      return 32000
    default:
      return 0
  }
}

function computeTokensPerSecond(
  completionTokens: number | undefined,
  contentChars: number,
  thinkingChars: number,
  startMs: number,
  firstTokenMs: number | null,
): number | undefined {
  const genDurationMs = Math.max(
    50,
    Date.now() - (firstTokenMs ?? startMs),
  )
  const effectiveTokens =
    completionTokens && completionTokens > 0
      ? completionTokens
      : Math.max(1, Math.round((contentChars + thinkingChars) / 3.2))
  const tps = (effectiveTokens * 1000) / genDurationMs
  return Number.isFinite(tps) && tps > 0 ? Math.round(tps * 10) / 10 : undefined
}

async function* iterateSseLines(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx = buffer.indexOf("\n")
      while (idx !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, "")
        buffer = buffer.slice(idx + 1)
        yield line
        idx = buffer.indexOf("\n")
      }
    }
    buffer += decoder.decode()
    if (buffer.length > 0) {
      for (const tail of buffer.split(/\r?\n/)) {
        yield tail
      }
    }
  } finally {
    reader.releaseLock()
  }
}

function parseSseResponsesPayload(rawText: string): {
  content: string
  thinking?: string
  toolCalls: AgentChatToolCall[]
  usage?: {
    promptTokens: number
    completionTokens: number
    cacheReadTokens?: number
  }
} {
  let completedResponse: Record<string, unknown> | null = null
  const textDeltas: string[] = []
  const thinkingDeltas: string[] = []

  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("data:")) continue
    const dataStr = trimmed.slice(5).trim()
    if (!dataStr || dataStr === "[DONE]") continue
    try {
      const evt = JSON.parse(dataStr) as Record<string, unknown>
      if (
        evt.type === "response.completed" &&
        typeof evt.response === "object" &&
        evt.response
      ) {
        completedResponse = evt.response as Record<string, unknown>
      } else if (
        evt.type === "response.output_text.delta" &&
        typeof evt.delta === "string"
      ) {
        textDeltas.push(evt.delta)
      } else if (
        (evt.type === "response.reasoning_summary_text.delta" ||
          evt.type === "response.reasoning.delta") &&
        typeof evt.delta === "string"
      ) {
        thinkingDeltas.push(evt.delta)
      }
    } catch {
      // Ignore partial SSE lines
    }
  }

  if (completedResponse) {
    return extractOpenAiResponsesObject(completedResponse)
  }
  return {
    content: textDeltas.join(""),
    ...(thinkingDeltas.length > 0 ? { thinking: thinkingDeltas.join("") } : {}),
    toolCalls: [],
  }
}

function extractOpenAiResponsesObject(data: Record<string, unknown>): {
  content: string
  thinking?: string
  toolCalls: AgentChatToolCall[]
  usage?: {
    promptTokens: number
    completionTokens: number
    cacheReadTokens?: number
  }
} {
  const texts: string[] = []
  const thinkings: string[] = []
  const toolCalls: AgentChatToolCall[] = []

  if (typeof data.output_text === "string" && data.output_text.length > 0) {
    texts.push(data.output_text)
  }

  const output = Array.isArray(data.output) ? data.output : []
  for (const item of output) {
    if (!item || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    if (rec.type === "message" && Array.isArray(rec.content)) {
      for (const part of rec.content) {
        if (!part || typeof part !== "object") continue
        const p = part as Record<string, unknown>
        if (
          (p.type === "output_text" || p.type === "text") &&
          typeof p.text === "string"
        ) {
          texts.push(p.text)
        }
      }
    } else if (rec.type === "reasoning" && Array.isArray(rec.summary)) {
      for (const s of rec.summary) {
        if (
          s &&
          typeof s === "object" &&
          typeof (s as Record<string, unknown>).text === "string"
        ) {
          thinkings.push((s as Record<string, unknown>).text as string)
        }
      }
    } else if (rec.type === "function_call") {
      const name = typeof rec.name === "string" ? rec.name : ""
      if (name) {
        toolCalls.push({
          id:
            typeof rec.call_id === "string"
              ? rec.call_id
              : typeof rec.id === "string"
                ? rec.id
                : `call_${toolCalls.length + 1}`,
          name,
          arguments:
            typeof rec.arguments === "string"
              ? rec.arguments
              : JSON.stringify(rec.arguments ?? {}),
        })
      }
    }
  }

  let usage:
    | {
        promptTokens: number
        completionTokens: number
        cacheReadTokens?: number
      }
    | undefined
  if (data.usage && typeof data.usage === "object") {
    const u = data.usage as Record<string, unknown>
    const inputTokens =
      typeof u.input_tokens === "number" ? u.input_tokens : 0
    const outputTokens =
      typeof u.output_tokens === "number" ? u.output_tokens : 0
    const cached =
      u.input_tokens_details &&
      typeof u.input_tokens_details === "object" &&
      typeof (u.input_tokens_details as Record<string, unknown>)
        .cached_tokens === "number"
        ? ((u.input_tokens_details as Record<string, unknown>)
            .cached_tokens as number)
        : undefined
    if (inputTokens > 0 || outputTokens > 0) {
      usage = {
        promptTokens: inputTokens,
        completionTokens: outputTokens,
        ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
      }
    }
  }

  return {
    content: texts.join("\n").trim(),
    ...(thinkings.length > 0 ? { thinking: thinkings.join("\n").trim() } : {}),
    toolCalls,
    ...(usage ? { usage } : {}),
  }
}

export class AgentLlmRuntime {
  readonly #localCli: LocalCliProviderStore
  readonly #credentials: ServerLlmCredentialStore
  readonly #fetch: typeof globalThis.fetch

  constructor(options: AgentLlmRuntimeOptions = {}) {
    this.#localCli = new LocalCliProviderStore(
      options.localCli ?? { enabled: true },
    )
    this.#credentials = new ServerLlmCredentialStore(options.credentialStateDir)
    this.#fetch = options.fetchImpl ?? globalThis.fetch
  }

  getCatalog(
    options: { readonly force?: boolean } = {},
  ): LlmProviderCatalogData {
    const scan = this.#localCli.scan({ force: options.force === true })
    return {
      discoveryEnabled: this.#localCli.enabled,
      scannedAt: scan.scannedAt,
      localProviders: scan.providers,
      byokCredentials: this.#credentials.getStatus(),
    }
  }

  saveCredential(
    provider: LlmByokProviderKind,
    apiKey: string,
    baseUrl?: string,
  ) {
    return this.#credentials.save(provider, apiKey, baseUrl)
  }

  deleteCredential(provider: LlmByokProviderKind) {
    return this.#credentials.delete(provider)
  }

  #resolveLiveTarget(input: {
    readonly mode: "local-cli" | "byok"
    readonly localProviderId?: string
    readonly provider?: LlmProviderKind
    readonly baseUrl?: string
    readonly modelId?: string
    readonly apiKey?: string
    readonly reasoningEffort?: LlmReasoningEffort
    readonly thinkingMode?: LlmThinkingMode
  }): ResolvedLiveTarget {
    if (input.mode === "local-cli") {
      if (!this.#localCli.enabled) {
        throw new Error("当前服务实例未开启宿主机本地 CLI 服务商发现。")
      }
      if (!input.localProviderId) {
        throw new Error("未指定本地 CLI 服务商 ID。")
      }
      const resolved = this.#localCli.resolveModelRuntime(
        input.localProviderId,
        input.modelId,
      )
      if (!resolved) {
        throw new Error(
          `未找到本地 CLI 服务商「${input.localProviderId}」，请点击重新扫描后再试。`,
        )
      }
      const hasAuthHeader =
        resolved.headers !== undefined &&
        Object.keys(resolved.headers).some((k) => {
          const lower = k.toLowerCase()
          return lower === "authorization" || lower === "x-api-key"
        })
      if (!resolved.apiKey && !hasAuthHeader) {
        throw new Error(
          `本地服务商「${resolved.providerDisplayName}」未配置可用凭证（missing api key）。`,
        )
      }
      return {
        publicProvider: resolved.providerId,
        api: resolved.api,
        baseUrl: resolved.baseUrl,
        modelId: resolved.model.id,
        ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
        useBearerHeader: resolved.useBearerHeader,
        ...(resolved.headers ? { headers: resolved.headers } : {}),
        reasoningEffort: input.reasoningEffort,
        thinkingMode: input.thinkingMode,
        secrets: [...resolved.secrets, ...this.#credentials.getKnownSecrets()],
      }
    }

    const providerKind: LlmByokProviderKind =
      input.provider && input.provider !== "mock"
        ? input.provider
        : "openai-compatible"
    const stored = this.#credentials.resolve(providerKind)
    const effectiveKey = input.apiKey?.trim() || stored?.apiKey
    const effectiveBaseUrl =
      input.baseUrl?.trim() || stored?.baseUrl || DEFAULT_BASE_URLS[providerKind]
    const effectiveModel = input.modelId?.trim() || DEFAULT_MODELS[providerKind]

    if (providerKind !== "ollama" && !effectiveKey) {
      throw new Error(
        `服务商 ${providerKind} 尚未配置 API Key（unconfigured）。请在设置中心加密保存服务端密钥或选择本地 CLI 服务商。`,
      )
    }

    const secrets = [
      ...(effectiveKey ? [effectiveKey] : []),
      ...this.#credentials.getKnownSecrets(),
    ]

    return {
      publicProvider: providerKind,
      api: defaultApiForByok(providerKind),
      baseUrl: effectiveBaseUrl,
      modelId: effectiveModel,
      ...(effectiveKey ? { apiKey: effectiveKey } : {}),
      useBearerHeader: providerKind !== "anthropic",
      reasoningEffort: input.reasoningEffort,
      thinkingMode: input.thinkingMode,
      secrets,
    }
  }

  async testConnection(
    request: TestLlmProviderRequest,
    signal?: AbortSignal,
  ): Promise<TestLlmProviderResult> {
    const start = Date.now()

    if (request.mode === "mock" || request.mode === "local-tools") {
      return {
        ok: true,
        provider: request.mode === "mock" ? "mock" : "local-tools",
        modelId: request.modelId?.trim() || "local-platform-orchestrator-v1",
        api: "mock",
        latencyMs: Math.max(1, Date.now() - start),
        message: "本地平台编排引擎已就绪（零网络外发，确定性执行 UI/Core 工具）。",
        replyPreview: "OK (local orchestrator ready)",
      }
    }

    let target: ResolvedLiveTarget
    try {
      target = this.#resolveLiveTarget({
        mode: request.mode,
        localProviderId: request.localProviderId,
        provider: request.provider,
        baseUrl: request.baseUrl,
        modelId: request.modelId,
        apiKey: request.apiKey,
        reasoningEffort: request.reasoningEffort,
        thinkingMode: request.thinkingMode,
      })
    } catch (err) {
      const msg = redactLlmSecrets(
        err instanceof Error ? err.message : String(err),
        this.#credentials.getKnownSecrets(),
      )
      const classified = classifyLlmError(msg)
      return {
        ok: false,
        provider: request.localProviderId ?? request.provider ?? "unknown",
        modelId: request.modelId ?? "default",
        latencyMs: Date.now() - start,
        errorCode: classified.code,
        message: classified.message,
      }
    }

    try {
      const result = await this.#invokeLiveTarget(
        target,
        {
          messages: [
            { role: "system", content: "Reply briefly with OK." },
            { role: "user", content: "Connection check. Reply with OK." },
          ],
          maxTokens: 32,
          temperature: 0,
        },
        undefined,
        signal,
      )
      return {
        ok: true,
        provider: target.publicProvider,
        modelId: result.modelId,
        api: target.api,
        latencyMs: Date.now() - start,
        message: `连接成功（协议：${target.api}，模型：${result.modelId}）。`,
        replyPreview: (result.content || "OK").slice(0, 120),
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err)
      const safe = redactLlmSecrets(raw, target.secrets)
      const classified = classifyLlmError(safe)
      return {
        ok: false,
        provider: target.publicProvider,
        modelId: target.modelId,
        api: target.api,
        latencyMs: Date.now() - start,
        errorCode: classified.code,
        message: classified.message,
      }
    }
  }

  async completeChat(
    request: AgentChatCompletionRequest,
    signal?: AbortSignal,
  ): Promise<AgentChatCompletionResult> {
    const start = Date.now()
    if (request.mode === "mock") {
      return {
        provider: "mock",
        modelId: request.modelId?.trim() || "mock-medical-spatial-v1",
        api: "mock",
        latencyMs: Math.max(1, Date.now() - start),
        ttftMs: 12,
        tokensPerSecond: 120,
        content: "Mock 模式：已收到空间影像上下文与平台工具清单。",
        thinking: "使用确定性 Mock 模式完成响应。",
        toolCalls: [],
        usage: { promptTokens: 120, completionTokens: 28 },
      }
    }

    const target = this.#resolveLiveTarget({
      mode: request.mode,
      localProviderId: request.localProviderId,
      provider: request.provider,
      baseUrl: request.baseUrl,
      modelId: request.modelId,
      apiKey: request.apiKey,
      reasoningEffort: request.reasoningEffort,
      thinkingMode: request.thinkingMode,
    })

    try {
      return await this.#invokeLiveTarget(
        target,
        {
          messages: request.messages,
          tools: request.tools,
          temperature: request.temperature,
          maxTokens: request.maxTokens,
        },
        undefined,
        signal,
      )
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err)
      throw new Error(redactLlmSecrets(raw, target.secrets))
    }
  }

  /**
   * True token-by-token streaming across OpenAI Completions, OpenAI Responses /
   * Codex Responses, Anthropic Messages, Google Gemini, and Mock mode.
   */
  async streamChat(
    request: AgentChatCompletionRequest,
    onEvent: (event: AgentChatStreamEvent) => Promise<void> | void,
    signal?: AbortSignal,
  ): Promise<AgentChatCompletionResult> {
    const start = Date.now()
    if (request.mode === "mock") {
      const modelId = request.modelId?.trim() || "mock-medical-spatial-v1"
      await onEvent({ type: "start", provider: "mock", modelId, api: "mock" })
      const thinking = "正在分析当前空间上下文与附带切片图像，组织结构化影像结论…"
      await onEvent({ type: "thinking_delta", delta: thinking })
      const chunks = [
        "### Mock 流式阅片回复\n\n",
        "- 已收到实时 **PlatformViewContext**",
        request.messages.some((m) => (m.images?.length ?? 0) > 0)
          ? " 与 **多模态 CT 切片图像**。\n"
          : "。\n",
        "- 当前处于确定性 Mock 流式演示模式。",
      ]
      for (const ch of chunks) {
        await onEvent({ type: "text_delta", delta: ch })
      }
      const result: AgentChatCompletionResult = {
        provider: "mock",
        modelId,
        api: "mock",
        latencyMs: Math.max(1, Date.now() - start),
        ttftMs: 12,
        tokensPerSecond: 140,
        content: chunks.join(""),
        thinking,
        toolCalls: [],
        usage: { promptTokens: 160, completionTokens: 48 },
      }
      await onEvent({ type: "done", result })
      return result
    }

    const target = this.#resolveLiveTarget({
      mode: request.mode,
      localProviderId: request.localProviderId,
      provider: request.provider,
      baseUrl: request.baseUrl,
      modelId: request.modelId,
      apiKey: request.apiKey,
      reasoningEffort: request.reasoningEffort,
      thinkingMode: request.thinkingMode,
    })

    await onEvent({
      type: "start",
      provider: target.publicProvider,
      modelId: target.modelId,
      api: target.api,
    })

    try {
      const result = await this.#invokeLiveTarget(
        target,
        {
          messages: request.messages,
          tools: request.tools,
          temperature: request.temperature,
          maxTokens: request.maxTokens,
        },
        onEvent,
        signal,
      )
      await onEvent({ type: "done", result })
      return result
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err)
      const safe = redactLlmSecrets(raw, target.secrets)
      const classified = classifyLlmError(safe)
      await onEvent({
        type: "error",
        code: classified.code,
        message: classified.message,
      })
      throw new Error(classified.message)
    }
  }

  async #invokeLiveTarget(
    target: ResolvedLiveTarget,
    payload: {
      readonly messages: readonly AgentChatMessage[]
      readonly tools?: readonly AgentChatToolDefinition[]
      readonly temperature?: number
      readonly maxTokens?: number
    },
    onEvent: ((event: AgentChatStreamEvent) => Promise<void> | void) | undefined,
    signal?: AbortSignal,
  ): Promise<AgentChatCompletionResult> {
    const start = Date.now()
    const timeoutSignal = AbortSignal.timeout(90_000)
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal

    if (target.api === "anthropic-messages") {
      return this.#callAnthropicMessages(
        target,
        payload,
        onEvent,
        combinedSignal,
        start,
      )
    }
    if (target.api === "google-generative-ai") {
      return this.#callGoogleGemini(
        target,
        payload,
        onEvent,
        combinedSignal,
        start,
      )
    }
    if (
      target.api === "openai-responses" ||
      target.api === "openai-codex-responses"
    ) {
      return this.#callOpenAiResponses(
        target,
        payload,
        onEvent,
        combinedSignal,
        start,
      )
    }
    return this.#callOpenAiCompletions(
      target,
      payload,
      onEvent,
      combinedSignal,
      start,
    )
  }

  async #callOpenAiCompletions(
    target: ResolvedLiveTarget,
    payload: {
      readonly messages: readonly AgentChatMessage[]
      readonly tools?: readonly AgentChatToolDefinition[]
      readonly temperature?: number
      readonly maxTokens?: number
    },
    onEvent: ((event: AgentChatStreamEvent) => Promise<void> | void) | undefined,
    signal: AbortSignal,
    startMs: number,
  ): Promise<AgentChatCompletionResult> {
    const url = `${target.baseUrl.replace(/\/+$/, "")}/chat/completions`
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(target.headers ?? {}),
    }
    if (target.apiKey && !headers.Authorization && !headers.authorization) {
      headers.Authorization = `Bearer ${target.apiKey}`
    }

    const mappedMessages = payload.messages.map((m) => {
      if (m.role === "tool") {
        return {
          role: "tool",
          tool_call_id: m.toolCallId ?? "call_1",
          content: m.content ?? "",
        }
      }
      if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
        return {
          role: "assistant",
          content: m.content ?? "",
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.arguments },
          })),
        }
      }
      const validImages = (m.images ?? [])
        .map(parseDataUrlImage)
        .filter((x): x is NonNullable<typeof x> => x !== null)
      if (m.role === "user" && validImages.length > 0) {
        const parts: Array<Record<string, unknown>> = []
        if (m.content && m.content.trim().length > 0) {
          parts.push({ type: "text", text: m.content })
        }
        for (let idx = 0; idx < validImages.length; idx += 1) {
          const img = validImages[idx]!
          const label = m.images?.[idx]?.label
          if (label) {
            parts.push({ type: "text", text: `[附带图像 ${idx + 1}: ${label}]` })
          }
          parts.push({
            type: "image_url",
            image_url: { url: img.dataUrl },
          })
        }
        return { role: "user", content: parts }
      }
      return { role: m.role, content: m.content ?? "" }
    })

    const streaming = onEvent !== undefined
    const effort = mapEffortToOpenAi(target.reasoningEffort)
    const buildBody = (includeEffort: boolean): Record<string, unknown> => {
      const body: Record<string, unknown> = {
        model: target.modelId,
        messages: mappedMessages,
        ...(streaming
          ? { stream: true, stream_options: { include_usage: true } }
          : {}),
        ...(payload.temperature !== undefined
          ? { temperature: payload.temperature }
          : {}),
        ...(payload.maxTokens !== undefined
          ? { max_tokens: payload.maxTokens }
          : {}),
        ...(includeEffort && effort ? { reasoning_effort: effort } : {}),
      }
      if (payload.tools && payload.tools.length > 0) {
        body.tools = payload.tools.map((t) => ({
          type: "function",
          function: {
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          },
        }))
        body.tool_choice = "auto"
      }
      return body
    }

    let resp = await this.#fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(buildBody(true)),
      signal,
    })

    // Graceful retry if an OpenAI-compatible gateway rejects `reasoning_effort` or `stream_options`
    if (!resp.ok && resp.status === 400 && effort) {
      const errText = await resp.text().catch(() => "")
      if (/reasoning_effort|stream_options|unknown|unsupported/i.test(errText)) {
        const retryBody = buildBody(false)
        delete retryBody.stream_options
        resp = await this.#fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(retryBody),
          signal,
        })
      } else {
        throw new Error(`HTTP 400: ${errText.slice(0, 320)}`)
      }
    }

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "")
      throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 320)}`)
    }

    const ct = resp.headers.get("content-type")?.toLowerCase() ?? ""
    if (streaming && resp.body && ct.includes("text/event-stream")) {
      let resolvedModel = target.modelId
      let content = ""
      let thinking = ""
      let firstTokenMs: number | null = null
      let usage:
        | {
            promptTokens: number
            completionTokens: number
            cacheReadTokens?: number
          }
        | undefined
      const tcAcc = new Map<
        number,
        { id: string; name: string; arguments: string }
      >()

      for await (const rawLine of iterateSseLines(resp.body)) {
        const line = rawLine.trim()
        if (!line.startsWith("data:")) continue
        const dataStr = line.slice(5).trim()
        if (!dataStr || dataStr === "[DONE]") continue
        let chunk: {
          model?: string
          usage?: {
            prompt_tokens?: number
            completion_tokens?: number
            prompt_tokens_details?: { cached_tokens?: number }
          }
          choices?: Array<{
            delta?: {
              content?: string | null
              reasoning_content?: string | null
              reasoning?: string | null
              tool_calls?: Array<{
                index?: number
                id?: string
                function?: { name?: string; arguments?: string }
              }>
            }
          }>
        }
        try {
          chunk = JSON.parse(dataStr)
        } catch {
          continue
        }
        if (chunk.model) resolvedModel = chunk.model
        if (chunk.usage?.prompt_tokens !== undefined) {
          usage = {
            promptTokens: chunk.usage.prompt_tokens,
            completionTokens: chunk.usage.completion_tokens ?? 0,
            ...(chunk.usage.prompt_tokens_details?.cached_tokens !== undefined
              ? { cacheReadTokens: chunk.usage.prompt_tokens_details.cached_tokens }
              : {}),
          }
        }
        const delta = chunk.choices?.[0]?.delta
        if (!delta) continue

        const thinkDelta =
          typeof delta.reasoning_content === "string"
            ? delta.reasoning_content
            : typeof delta.reasoning === "string"
              ? delta.reasoning
              : ""
        if (thinkDelta.length > 0) {
          if (firstTokenMs === null) firstTokenMs = Date.now()
          thinking += thinkDelta
          await onEvent({ type: "thinking_delta", delta: thinkDelta })
        }

        if (typeof delta.content === "string" && delta.content.length > 0) {
          if (firstTokenMs === null) firstTokenMs = Date.now()
          content += delta.content
          await onEvent({ type: "text_delta", delta: delta.content })
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = typeof tc.index === "number" ? tc.index : 0
            const prev = tcAcc.get(idx) ?? {
              id: tc.id ?? `call_${idx + 1}`,
              name: "",
              arguments: "",
            }
            if (tc.id) prev.id = tc.id
            if (tc.function?.name) prev.name += tc.function.name
            if (tc.function?.arguments) prev.arguments += tc.function.arguments
            tcAcc.set(idx, prev)
          }
        }
      }

      const toolCalls: AgentChatToolCall[] = [...tcAcc.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => v)
        .filter((v) => v.name.length > 0)

      return {
        provider: target.publicProvider,
        modelId: resolvedModel,
        api: target.api,
        latencyMs: Date.now() - startMs,
        ...(firstTokenMs !== null ? { ttftMs: firstTokenMs - startMs } : {}),
        ...(computeTokensPerSecond(
          usage?.completionTokens,
          content.length,
          thinking.length,
          startMs,
          firstTokenMs,
        ) !== undefined
          ? {
              tokensPerSecond: computeTokensPerSecond(
                usage?.completionTokens,
                content.length,
                thinking.length,
                startMs,
                firstTokenMs,
              ),
            }
          : {}),
        content: content.trim(),
        ...(thinking.trim().length > 0 ? { thinking: thinking.trim() } : {}),
        toolCalls,
        ...(usage ? { usage } : {}),
      }
    }

    // Non-SSE JSON fallback
    const text = await resp.text()
    const data = JSON.parse(text) as {
      model?: string
      usage?: {
        prompt_tokens?: number
        completion_tokens?: number
        prompt_tokens_details?: { cached_tokens?: number }
      }
      choices?: Array<{
        message?: {
          content?: string | null
          reasoning_content?: string | null
          reasoning?: string | null
          tool_calls?: Array<{
            id?: string
            function?: { name?: string; arguments?: string }
          }>
        }
      }>
    }
    const msg = data.choices?.[0]?.message
    const thinkingStr = (
      msg?.reasoning_content ??
      msg?.reasoning ??
      ""
    ).trim()
    const contentStr = msg?.content?.trim() ?? ""
    if (onEvent) {
      if (thinkingStr) {
        await onEvent({ type: "thinking_delta", delta: thinkingStr })
      }
      if (contentStr) {
        await onEvent({ type: "text_delta", delta: contentStr })
      }
    }
    const toolCalls: AgentChatToolCall[] = (msg?.tool_calls ?? [])
      .filter((tc) => Boolean(tc.function?.name))
      .map((tc, idx) => ({
        id: tc.id ?? `call_${idx + 1}`,
        name: tc.function!.name!,
        arguments: tc.function?.arguments ?? "{}",
      }))

    return {
      provider: target.publicProvider,
      modelId: data.model ?? target.modelId,
      api: target.api,
      latencyMs: Date.now() - startMs,
      content: contentStr,
      ...(thinkingStr ? { thinking: thinkingStr } : {}),
      toolCalls,
      ...(data.usage?.prompt_tokens !== undefined
        ? {
            usage: {
              promptTokens: data.usage.prompt_tokens,
              completionTokens: data.usage.completion_tokens ?? 0,
              ...(data.usage.prompt_tokens_details?.cached_tokens !== undefined
                ? {
                    cacheReadTokens:
                      data.usage.prompt_tokens_details.cached_tokens,
                  }
                : {}),
            },
          }
        : {}),
    }
  }

  async #callOpenAiResponses(
    target: ResolvedLiveTarget,
    payload: {
      readonly messages: readonly AgentChatMessage[]
      readonly tools?: readonly AgentChatToolDefinition[]
      readonly temperature?: number
      readonly maxTokens?: number
    },
    onEvent: ((event: AgentChatStreamEvent) => Promise<void> | void) | undefined,
    signal: AbortSignal,
    startMs: number,
  ): Promise<AgentChatCompletionResult> {
    const cleanBase = target.baseUrl.replace(/\/+$/, "")
    const url =
      target.api === "openai-codex-responses" &&
      cleanBase.endsWith("/backend-api")
        ? `${cleanBase}/codex/responses`
        : `${cleanBase}/responses`

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(target.headers ?? {}),
    }
    if (target.apiKey && !headers.Authorization && !headers.authorization) {
      headers.Authorization = `Bearer ${target.apiKey}`
    }

    const instructions = extractSystemText(payload.messages)
    const inputItems: Array<Record<string, unknown>> = []
    for (const m of payload.messages) {
      if (m.role === "system") continue
      if (m.role === "tool") {
        inputItems.push({
          type: "function_call_output",
          call_id: m.toolCallId ?? "call_1",
          output: m.content ?? "",
        })
      } else if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
        if (m.content) {
          inputItems.push({ role: "assistant", content: m.content })
        }
        for (const tc of m.toolCalls) {
          inputItems.push({
            type: "function_call",
            call_id: tc.id,
            name: tc.name,
            arguments: tc.arguments,
          })
        }
      } else {
        const validImages = (m.images ?? [])
          .map(parseDataUrlImage)
          .filter((x): x is NonNullable<typeof x> => x !== null)
        if (m.role === "user" && validImages.length > 0) {
          const parts: Array<Record<string, unknown>> = []
          if (m.content && m.content.trim().length > 0) {
            parts.push({ type: "input_text", text: m.content })
          }
          for (let idx = 0; idx < validImages.length; idx += 1) {
            const img = validImages[idx]!
            const label = m.images?.[idx]?.label
            if (label) {
              parts.push({ type: "input_text", text: `[附带图像 ${idx + 1}: ${label}]` })
            }
            parts.push({ type: "input_image", image_url: img.dataUrl })
          }
          inputItems.push({ role: "user", content: parts })
        } else {
          inputItems.push({ role: m.role, content: m.content ?? "" })
        }
      }
    }

    const isCodexBackend = target.api === "openai-codex-responses"
    const streaming = onEvent !== undefined || isCodexBackend
    const body: Record<string, unknown> = {
      model: target.modelId,
      ...(instructions ? { instructions } : {}),
      input: inputItems,
      ...(isCodexBackend ? { store: false } : {}),
      ...(streaming ? { stream: true } : {}),
      ...(payload.maxTokens !== undefined && !isCodexBackend
        ? { max_output_tokens: payload.maxTokens }
        : {}),
      ...(target.reasoningEffort && target.reasoningEffort !== "off"
        ? {
            reasoning: {
              effort:
                target.reasoningEffort === "max"
                  ? "high"
                  : target.reasoningEffort === "minimal"
                    ? "low"
                    : target.reasoningEffort,
              summary: "auto",
            },
          }
        : {}),
    }

    if (payload.tools && payload.tools.length > 0) {
      body.tools = payload.tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }))
    }

    const resp = await this.#fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    })
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "")
      throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 320)}`)
    }

    const ct = resp.headers.get("content-type")?.toLowerCase() ?? ""
    if (onEvent && resp.body && ct.includes("text/event-stream")) {
      let content = ""
      let thinking = ""
      let firstTokenMs: number | null = null
      let completedObj: Record<string, unknown> | null = null

      for await (const rawLine of iterateSseLines(resp.body)) {
        const line = rawLine.trim()
        if (!line.startsWith("data:")) continue
        const dataStr = line.slice(5).trim()
        if (!dataStr || dataStr === "[DONE]") continue
        let evt: Record<string, unknown>
        try {
          evt = JSON.parse(dataStr) as Record<string, unknown>
        } catch {
          continue
        }
        if (
          evt.type === "response.output_text.delta" &&
          typeof evt.delta === "string" &&
          evt.delta.length > 0
        ) {
          if (firstTokenMs === null) firstTokenMs = Date.now()
          content += evt.delta
          await onEvent({ type: "text_delta", delta: evt.delta })
        } else if (
          (evt.type === "response.reasoning_summary_text.delta" ||
            evt.type === "response.reasoning.delta") &&
          typeof evt.delta === "string" &&
          evt.delta.length > 0
        ) {
          if (firstTokenMs === null) firstTokenMs = Date.now()
          thinking += evt.delta
          await onEvent({ type: "thinking_delta", delta: evt.delta })
        } else if (
          evt.type === "response.completed" &&
          evt.response &&
          typeof evt.response === "object"
        ) {
          completedObj = evt.response as Record<string, unknown>
        }
      }

      const extracted = completedObj
        ? extractOpenAiResponsesObject(completedObj)
        : { content: content.trim(), thinking: thinking.trim() || undefined, toolCalls: [] }
      const finalContent = content.trim() || extracted.content
      const finalThinking = thinking.trim() || extracted.thinking

      return {
        provider: target.publicProvider,
        modelId: target.modelId,
        api: target.api,
        latencyMs: Date.now() - startMs,
        ...(firstTokenMs !== null ? { ttftMs: firstTokenMs - startMs } : {}),
        ...(computeTokensPerSecond(
          extracted.usage?.completionTokens,
          finalContent.length,
          finalThinking?.length ?? 0,
          startMs,
          firstTokenMs,
        ) !== undefined
          ? {
              tokensPerSecond: computeTokensPerSecond(
                extracted.usage?.completionTokens,
                finalContent.length,
                finalThinking?.length ?? 0,
                startMs,
                firstTokenMs,
              ),
            }
          : {}),
        content: finalContent,
        ...(finalThinking ? { thinking: finalThinking } : {}),
        toolCalls: extracted.toolCalls,
        ...(extracted.usage ? { usage: extracted.usage } : {}),
      }
    }

    const text = await resp.text()
    const parsed =
      ct.includes("text/event-stream") ||
      text.trimStart().startsWith("event:") ||
      text.trimStart().startsWith("data:")
        ? parseSseResponsesPayload(text)
        : extractOpenAiResponsesObject(
            JSON.parse(text) as Record<string, unknown>,
          )
    if (onEvent) {
      if (parsed.thinking) {
        await onEvent({ type: "thinking_delta", delta: parsed.thinking })
      }
      if (parsed.content) {
        await onEvent({ type: "text_delta", delta: parsed.content })
      }
    }

    return {
      provider: target.publicProvider,
      modelId: target.modelId,
      api: target.api,
      latencyMs: Date.now() - startMs,
      content: parsed.content,
      ...(parsed.thinking ? { thinking: parsed.thinking } : {}),
      toolCalls: parsed.toolCalls,
      ...(parsed.usage ? { usage: parsed.usage } : {}),
    }
  }

  async #callAnthropicMessages(
    target: ResolvedLiveTarget,
    payload: {
      readonly messages: readonly AgentChatMessage[]
      readonly tools?: readonly AgentChatToolDefinition[]
      readonly temperature?: number
      readonly maxTokens?: number
    },
    onEvent: ((event: AgentChatStreamEvent) => Promise<void> | void) | undefined,
    signal: AbortSignal,
    startMs: number,
  ): Promise<AgentChatCompletionResult> {
    const cleanBase = target.baseUrl.replace(/\/+$/, "")
    const url = cleanBase.endsWith("/v1")
      ? `${cleanBase}/messages`
      : `${cleanBase}/v1/messages`

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(target.headers ?? {}),
    }
    if (target.apiKey) {
      if (target.useBearerHeader) {
        headers.Authorization = `Bearer ${target.apiKey}`
      } else {
        headers["x-api-key"] = target.apiKey
      }
    }

    const system = extractSystemText(payload.messages)
    const anthMessages: Array<{ role: string; content: Array<Record<string, unknown>> }> = []
    const pushAnthropicMsg = (role: string, blocks: Array<Record<string, unknown>>) => {
      if (blocks.length === 0) return
      const last = anthMessages[anthMessages.length - 1]
      if (last && last.role === role) {
        last.content.push(...blocks)
      } else {
        anthMessages.push({ role, content: [...blocks] })
      }
    }
    for (const m of payload.messages) {
      if (m.role === "system") continue
      if (m.role === "tool") {
        pushAnthropicMsg("user", [
          {
            type: "tool_result",
            tool_use_id: m.toolCallId ?? "call_1",
            content: m.content ?? "",
          },
        ])
      } else if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
        const blocks: Array<Record<string, unknown>> = []
        if (m.content) {
          blocks.push({ type: "text", text: m.content })
        }
        for (const tc of m.toolCalls) {
          let parsedInput: unknown = {}
          try {
            parsedInput = JSON.parse(tc.arguments || "{}")
          } catch {
            parsedInput = {}
          }
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.name,
            input: parsedInput,
          })
        }
        pushAnthropicMsg("assistant", blocks)
      } else {
        const validImages = (m.images ?? [])
          .map(parseDataUrlImage)
          .filter((x): x is NonNullable<typeof x> => x !== null)
        if (m.role === "user" && validImages.length > 0) {
          const blocks: Array<Record<string, unknown>> = []
          for (let idx = 0; idx < validImages.length; idx += 1) {
            const img = validImages[idx]!
            blocks.push({
              type: "image",
              source: {
                type: "base64",
                media_type: img.mediaType,
                data: img.base64,
              },
            })
            const label = m.images?.[idx]?.label
            if (label) {
              blocks.push({ type: "text", text: `[附带图像 ${idx + 1}: ${label}]` })
            }
          }
          if (m.content && m.content.trim().length > 0) {
            blocks.push({ type: "text", text: m.content })
          }
          pushAnthropicMsg("user", blocks)
        } else {
          pushAnthropicMsg(m.role, [{ type: "text", text: m.content ?? "" }])
        }
      }
    }

    const streaming = onEvent !== undefined
    const effort = target.reasoningEffort
    const budgetTokens =
      effort && effort !== "off" ? mapEffortToBudgetTokens(effort) : 0
    const maxTokens = Math.max(
      payload.maxTokens ?? 4096,
      budgetTokens > 0 ? budgetTokens + 2048 : 4096,
    )

    const body: Record<string, unknown> = {
      model: target.modelId,
      max_tokens: maxTokens,
      ...(streaming ? { stream: true } : {}),
      ...(system ? { system } : {}),
      messages: anthMessages,
      ...(budgetTokens > 0 && target.thinkingMode === "budget"
        ? { thinking: { type: "enabled", budget_tokens: budgetTokens } }
        : payload.temperature !== undefined
          ? { temperature: payload.temperature }
          : {}),
    }
    if (payload.tools && payload.tools.length > 0) {
      body.tools = payload.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }))
    }

    const resp = await this.#fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    })
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "")
      throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 320)}`)
    }

    const ct = resp.headers.get("content-type")?.toLowerCase() ?? ""
    if (streaming && resp.body && ct.includes("text/event-stream")) {
      let resolvedModel = target.modelId
      let content = ""
      let thinking = ""
      let firstTokenMs: number | null = null
      let promptTokens = 0
      let completionTokens = 0
      let cacheReadTokens: number | undefined
      const blockToolCalls = new Map<
        number,
        { id: string; name: string; arguments: string }
      >()

      for await (const rawLine of iterateSseLines(resp.body)) {
        const line = rawLine.trim()
        if (!line.startsWith("data:")) continue
        const dataStr = line.slice(5).trim()
        if (!dataStr || dataStr === "[DONE]") continue
        let evt: Record<string, unknown>
        try {
          evt = JSON.parse(dataStr) as Record<string, unknown>
        } catch {
          continue
        }
        if (evt.type === "message_start" && evt.message && typeof evt.message === "object") {
          const m = evt.message as {
            model?: string
            usage?: { input_tokens?: number; cache_read_input_tokens?: number }
          }
          if (m.model) resolvedModel = m.model
          if (typeof m.usage?.input_tokens === "number") {
            promptTokens = m.usage.input_tokens
          }
          if (typeof m.usage?.cache_read_input_tokens === "number") {
            cacheReadTokens = m.usage.cache_read_input_tokens
          }
        } else if (
          evt.type === "content_block_start" &&
          typeof evt.index === "number" &&
          evt.content_block &&
          typeof evt.content_block === "object"
        ) {
          const cb = evt.content_block as { type?: string; id?: string; name?: string }
          if (cb.type === "tool_use" && cb.name) {
            blockToolCalls.set(evt.index, {
              id: cb.id ?? `call_${evt.index + 1}`,
              name: cb.name,
              arguments: "",
            })
          }
        } else if (
          evt.type === "content_block_delta" &&
          evt.delta &&
          typeof evt.delta === "object"
        ) {
          const d = evt.delta as {
            type?: string
            text?: string
            thinking?: string
            partial_json?: string
          }
          if (d.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking.length > 0) {
            if (firstTokenMs === null) firstTokenMs = Date.now()
            thinking += d.thinking
            await onEvent({ type: "thinking_delta", delta: d.thinking })
          } else if (d.type === "text_delta" && typeof d.text === "string" && d.text.length > 0) {
            if (firstTokenMs === null) firstTokenMs = Date.now()
            content += d.text
            await onEvent({ type: "text_delta", delta: d.text })
          } else if (
            d.type === "input_json_delta" &&
            typeof d.partial_json === "string" &&
            typeof evt.index === "number"
          ) {
            const acc = blockToolCalls.get(evt.index)
            if (acc) acc.arguments += d.partial_json
          }
        } else if (evt.type === "message_delta" && evt.usage && typeof evt.usage === "object") {
          const u = evt.usage as { output_tokens?: number }
          if (typeof u.output_tokens === "number") {
            completionTokens = u.output_tokens
          }
        }
      }

      const toolCalls = [...blockToolCalls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => ({ ...v, arguments: v.arguments || "{}" }))

      return {
        provider: target.publicProvider,
        modelId: resolvedModel,
        api: target.api,
        latencyMs: Date.now() - startMs,
        ...(firstTokenMs !== null ? { ttftMs: firstTokenMs - startMs } : {}),
        ...(computeTokensPerSecond(
          completionTokens,
          content.length,
          thinking.length,
          startMs,
          firstTokenMs,
        ) !== undefined
          ? {
              tokensPerSecond: computeTokensPerSecond(
                completionTokens,
                content.length,
                thinking.length,
                startMs,
                firstTokenMs,
              ),
            }
          : {}),
        content: content.trim(),
        ...(thinking.trim().length > 0 ? { thinking: thinking.trim() } : {}),
        toolCalls,
        ...(promptTokens > 0 || completionTokens > 0
          ? {
              usage: {
                promptTokens,
                completionTokens,
                ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
              },
            }
          : {}),
      }
    }

    const text = await resp.text()
    const data = JSON.parse(text) as {
      model?: string
      content?: Array<{
        type?: string
        text?: string
        thinking?: string
        id?: string
        name?: string
        input?: unknown
      }>
      usage?: {
        input_tokens?: number
        output_tokens?: number
        cache_read_input_tokens?: number
      }
    }

    const textParts: string[] = []
    const thinkingParts: string[] = []
    const toolCalls: AgentChatToolCall[] = []
    for (const block of data.content ?? []) {
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text)
      } else if (
        block.type === "thinking" &&
        typeof block.thinking === "string"
      ) {
        thinkingParts.push(block.thinking)
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        toolCalls.push({
          id: block.id ?? `call_${toolCalls.length + 1}`,
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        })
      }
    }
    const finalThinking = thinkingParts.join("\n").trim()
    const finalContent = textParts.join("\n").trim()
    if (onEvent) {
      if (finalThinking) {
        await onEvent({ type: "thinking_delta", delta: finalThinking })
      }
      if (finalContent) {
        await onEvent({ type: "text_delta", delta: finalContent })
      }
    }

    return {
      provider: target.publicProvider,
      modelId: data.model ?? target.modelId,
      api: target.api,
      latencyMs: Date.now() - startMs,
      content: finalContent,
      ...(finalThinking ? { thinking: finalThinking } : {}),
      toolCalls,
      ...(data.usage?.input_tokens !== undefined
        ? {
            usage: {
              promptTokens: data.usage.input_tokens,
              completionTokens: data.usage.output_tokens ?? 0,
              ...(data.usage.cache_read_input_tokens !== undefined
                ? { cacheReadTokens: data.usage.cache_read_input_tokens }
                : {}),
            },
          }
        : {}),
    }
  }

  async #callGoogleGemini(
    target: ResolvedLiveTarget,
    payload: {
      readonly messages: readonly AgentChatMessage[]
      readonly tools?: readonly AgentChatToolDefinition[]
      readonly temperature?: number
      readonly maxTokens?: number
    },
    onEvent: ((event: AgentChatStreamEvent) => Promise<void> | void) | undefined,
    signal: AbortSignal,
    startMs: number,
  ): Promise<AgentChatCompletionResult> {
    const cleanBase = target.baseUrl.replace(/\/+$/, "")
    const modelPath = target.modelId.startsWith("models/")
      ? target.modelId
      : `models/${target.modelId}`
    const streaming = onEvent !== undefined
    const url = streaming
      ? `${cleanBase}/${modelPath}:streamGenerateContent?alt=sse`
      : `${cleanBase}/${modelPath}:generateContent`

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(target.headers ?? {}),
    }
    if (target.apiKey) {
      headers["x-goog-api-key"] = target.apiKey
    }

    const system = extractSystemText(payload.messages)
    const contents: Array<Record<string, unknown>> = []
    for (const m of payload.messages) {
      if (m.role === "system") continue
      if (m.role === "tool") {
        let parsedResp: Record<string, unknown> = { result: m.content ?? "" }
        try {
          const j = JSON.parse(m.content ?? "")
          if (j && typeof j === "object" && !Array.isArray(j)) {
            parsedResp = j as Record<string, unknown>
          }
        } catch {
          // keep wrapped
        }
        contents.push({
          role: "user",
          parts: [
            {
              functionResponse: {
                name: m.toolName ?? "tool",
                response: parsedResp,
              },
            },
          ],
        })
      } else if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
        const parts: Array<Record<string, unknown>> = []
        if (m.content) parts.push({ text: m.content })
        for (const tc of m.toolCalls) {
          let parsedArgs: unknown = {}
          try {
            parsedArgs = JSON.parse(tc.arguments || "{}")
          } catch {
            parsedArgs = {}
          }
          parts.push({
            functionCall: {
              name: tc.name,
              args: parsedArgs,
            },
          })
        }
        contents.push({ role: "model", parts })
      } else {
        const parts: Array<Record<string, unknown>> = []
        const validImages = (m.images ?? [])
          .map(parseDataUrlImage)
          .filter((x): x is NonNullable<typeof x> => x !== null)
        for (let idx = 0; idx < validImages.length; idx += 1) {
          const img = validImages[idx]!
          parts.push({
            inlineData: { mimeType: img.mediaType, data: img.base64 },
          })
          const label = m.images?.[idx]?.label
          if (label) {
            parts.push({ text: `[附带图像 ${idx + 1}: ${label}]` })
          }
        }
        if (m.content && m.content.trim().length > 0) {
          parts.push({ text: m.content })
        }
        contents.push({
          role: m.role === "assistant" ? "model" : "user",
          parts: parts.length > 0 ? parts : [{ text: "" }],
        })
      }
    }

    const budget =
      target.reasoningEffort && target.reasoningEffort !== "off"
        ? mapEffortToBudgetTokens(target.reasoningEffort)
        : 0

    const body: Record<string, unknown> = {
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      contents,
      generationConfig: {
        ...(payload.temperature !== undefined
          ? { temperature: payload.temperature }
          : {}),
        ...(payload.maxTokens !== undefined
          ? { maxOutputTokens: payload.maxTokens }
          : {}),
        ...(budget > 0
          ? { thinkingConfig: { includeThoughts: true, thinkingBudget: budget } }
          : {}),
      },
    }
    if (payload.tools && payload.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: payload.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ]
    }

    const resp = await this.#fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    })
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "")
      throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 320)}`)
    }

    const ct = resp.headers.get("content-type")?.toLowerCase() ?? ""
    if (streaming && resp.body && ct.includes("text/event-stream")) {
      let content = ""
      let thinking = ""
      let firstTokenMs: number | null = null
      const toolCalls: AgentChatToolCall[] = []
      let usage:
        | {
            promptTokens: number
            completionTokens: number
            cacheReadTokens?: number
          }
        | undefined

      for await (const rawLine of iterateSseLines(resp.body)) {
        const line = rawLine.trim()
        if (!line.startsWith("data:")) continue
        const dataStr = line.slice(5).trim()
        if (!dataStr || dataStr === "[DONE]") continue
        let data: {
          candidates?: Array<{
            content?: {
              parts?: Array<{
                text?: string
                thought?: boolean
                functionCall?: { name?: string; args?: unknown }
              }>
            }
          }>
          usageMetadata?: {
            promptTokenCount?: number
            candidatesTokenCount?: number
            cachedContentTokenCount?: number
          }
        }
        try {
          data = JSON.parse(dataStr)
        } catch {
          continue
        }
        for (const part of data.candidates?.[0]?.content?.parts ?? []) {
          if (part.thought && typeof part.text === "string" && part.text.length > 0) {
            if (firstTokenMs === null) firstTokenMs = Date.now()
            thinking += part.text
            await onEvent({ type: "thinking_delta", delta: part.text })
          } else if (typeof part.text === "string" && part.text.length > 0) {
            if (firstTokenMs === null) firstTokenMs = Date.now()
            content += part.text
            await onEvent({ type: "text_delta", delta: part.text })
          } else if (part.functionCall?.name) {
            toolCalls.push({
              id: `call_${toolCalls.length + 1}`,
              name: part.functionCall.name,
              arguments: JSON.stringify(part.functionCall.args ?? {}),
            })
          }
        }
        if (data.usageMetadata?.promptTokenCount !== undefined) {
          usage = {
            promptTokens: data.usageMetadata.promptTokenCount,
            completionTokens: data.usageMetadata.candidatesTokenCount ?? 0,
            ...(data.usageMetadata.cachedContentTokenCount !== undefined
              ? { cacheReadTokens: data.usageMetadata.cachedContentTokenCount }
              : {}),
          }
        }
      }

      return {
        provider: target.publicProvider,
        modelId: target.modelId,
        api: target.api,
        latencyMs: Date.now() - startMs,
        ...(firstTokenMs !== null ? { ttftMs: firstTokenMs - startMs } : {}),
        ...(computeTokensPerSecond(
          usage?.completionTokens,
          content.length,
          thinking.length,
          startMs,
          firstTokenMs,
        ) !== undefined
          ? {
              tokensPerSecond: computeTokensPerSecond(
                usage?.completionTokens,
                content.length,
                thinking.length,
                startMs,
                firstTokenMs,
              ),
            }
          : {}),
        content: content.trim(),
        ...(thinking.trim().length > 0 ? { thinking: thinking.trim() } : {}),
        toolCalls,
        ...(usage ? { usage } : {}),
      }
    }

    const text = await resp.text()
    const data = JSON.parse(text) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string
            thought?: boolean
            functionCall?: { name?: string; args?: unknown }
          }>
        }
      }>
      usageMetadata?: {
        promptTokenCount?: number
        candidatesTokenCount?: number
        cachedContentTokenCount?: number
      }
    }

    const parts = data.candidates?.[0]?.content?.parts ?? []
    const texts: string[] = []
    const thinkings: string[] = []
    const toolCalls: AgentChatToolCall[] = []
    for (const part of parts) {
      if (part.thought && typeof part.text === "string") {
        thinkings.push(part.text)
      } else if (typeof part.text === "string") {
        texts.push(part.text)
      } else if (part.functionCall?.name) {
        toolCalls.push({
          id: `call_${toolCalls.length + 1}`,
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args ?? {}),
        })
      }
    }
    const finalThinking = thinkings.join("\n").trim()
    const finalContent = texts.join("\n").trim()
    if (onEvent) {
      if (finalThinking) {
        await onEvent({ type: "thinking_delta", delta: finalThinking })
      }
      if (finalContent) {
        await onEvent({ type: "text_delta", delta: finalContent })
      }
    }

    return {
      provider: target.publicProvider,
      modelId: target.modelId,
      api: target.api,
      latencyMs: Date.now() - startMs,
      content: finalContent,
      ...(finalThinking ? { thinking: finalThinking } : {}),
      toolCalls,
      ...(data.usageMetadata?.promptTokenCount !== undefined
        ? {
            usage: {
              promptTokens: data.usageMetadata.promptTokenCount,
              completionTokens: data.usageMetadata.candidatesTokenCount ?? 0,
              ...(data.usageMetadata.cachedContentTokenCount !== undefined
                ? { cacheReadTokens: data.usageMetadata.cachedContentTokenCount }
                : {}),
            },
          }
        : {}),
    }
  }
}
