import type {
  AgentChatCompletionRequest,
  AgentChatCompletionResult,
  AgentChatStreamEvent,
  LlmByokProviderKind,
  LlmProviderCatalogData,
  LlmStoredCredentialStatus,
  SaveLlmCredentialRequest,
  TestLlmProviderRequest,
  TestLlmProviderResult,
} from "@medical-spatial/contracts"
import type { StudioConnectionConfig } from "@/lib/studio-types"

function buildAuthHeaders(
  connection: StudioConnectionConfig,
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  }
  if (connection.sessionToken) {
    headers["X-MS-Session"] = connection.sessionToken
  } else if (connection.token) {
    headers.Authorization = `Bearer ${connection.token}`
  }
  return headers
}

function resolveApiUrl(connection: StudioConnectionConfig, path: string): string {
  const base = connection.baseUrl.replace(/\/+$/, "")
  return `${base}${path}`
}

async function parseApiJson<T>(resp: Response, fallbackMessage: string): Promise<T> {
  const raw = (await resp.json().catch(() => null)) as
    | { ok?: boolean; data?: T; error?: { message?: string; code?: string } }
    | null
  if (!resp.ok || !raw || raw.ok === false) {
    const code = raw?.error?.code ? ` (${raw.error.code})` : ""
    const msg = raw?.error?.message ?? `${fallbackMessage} [HTTP ${resp.status}]`
    throw new Error(`${msg}${code}`)
  }
  if (raw.data === undefined) {
    throw new Error(fallbackMessage)
  }
  return raw.data
}

export async function fetchLlmProviderCatalog(
  connection: StudioConnectionConfig,
  options: {
    readonly refresh?: boolean
    readonly fetchImpl?: typeof globalThis.fetch
    readonly signal?: AbortSignal
  } = {},
): Promise<LlmProviderCatalogData> {
  const fetchFn: typeof globalThis.fetch =
    options.fetchImpl ?? ((...args) => globalThis.fetch(...args))
  const qs = options.refresh ? "?refresh=1" : ""
  const resp = await fetchFn(
    resolveApiUrl(connection, `/v1/agent/providers/catalog${qs}`),
    {
      method: "GET",
      headers: buildAuthHeaders(connection),
      signal: options.signal,
    },
  )
  return parseApiJson<LlmProviderCatalogData>(
    resp,
    "无法读取本机 CLI 与服务商目录。",
  )
}

export async function saveLlmProviderCredential(
  connection: StudioConnectionConfig,
  payload: SaveLlmCredentialRequest,
  fetchImpl?: typeof globalThis.fetch,
): Promise<{
  readonly provider: LlmByokProviderKind
  readonly status: LlmStoredCredentialStatus
}> {
  const fetchFn: typeof globalThis.fetch =
    fetchImpl ?? ((...args) => globalThis.fetch(...args))
  const resp = await fetchFn(
    resolveApiUrl(connection, "/v1/agent/providers/credentials"),
    {
      method: "POST",
      headers: {
        ...buildAuthHeaders(connection),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    },
  )
  return parseApiJson(resp, "保存服务端加密密钥失败。")
}

export async function deleteLlmProviderCredential(
  connection: StudioConnectionConfig,
  provider: LlmByokProviderKind,
  fetchImpl?: typeof globalThis.fetch,
): Promise<{
  readonly provider: LlmByokProviderKind
  readonly status: LlmStoredCredentialStatus
}> {
  const fetchFn: typeof globalThis.fetch =
    fetchImpl ?? ((...args) => globalThis.fetch(...args))
  const resp = await fetchFn(
    resolveApiUrl(
      connection,
      `/v1/agent/providers/credentials/${encodeURIComponent(provider)}`,
    ),
    {
      method: "DELETE",
      headers: buildAuthHeaders(connection),
    },
  )
  return parseApiJson(resp, "清除服务端密钥失败。")
}

export async function testLlmProviderConnection(
  connection: StudioConnectionConfig,
  payload: TestLlmProviderRequest,
  options: {
    readonly fetchImpl?: typeof globalThis.fetch
    readonly signal?: AbortSignal
  } = {},
): Promise<TestLlmProviderResult> {
  const fetchFn: typeof globalThis.fetch =
    options.fetchImpl ?? ((...args) => globalThis.fetch(...args))
  const resp = await fetchFn(
    resolveApiUrl(connection, "/v1/agent/providers/test"),
    {
      method: "POST",
      headers: {
        ...buildAuthHeaders(connection),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: options.signal,
    },
  )
  return parseApiJson<TestLlmProviderResult>(resp, "连接测试请求失败。")
}

export async function completeAgentChat(
  connection: StudioConnectionConfig,
  payload: AgentChatCompletionRequest,
  options: {
    readonly fetchImpl?: typeof globalThis.fetch
    readonly signal?: AbortSignal
  } = {},
): Promise<AgentChatCompletionResult> {
  const fetchFn: typeof globalThis.fetch =
    options.fetchImpl ?? ((...args) => globalThis.fetch(...args))
  const resp = await fetchFn(
    resolveApiUrl(connection, "/v1/agent/chat/completions"),
    {
      method: "POST",
      headers: {
        ...buildAuthHeaders(connection),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: options.signal,
    },
  )
  return parseApiJson<AgentChatCompletionResult>(
    resp,
    "模型补全请求失败。",
  )
}

export async function streamAgentChat(
  connection: StudioConnectionConfig,
  payload: AgentChatCompletionRequest,
  options: {
    readonly onEvent: (event: AgentChatStreamEvent) => void
    readonly fetchImpl?: typeof globalThis.fetch
    readonly signal?: AbortSignal
  },
): Promise<AgentChatCompletionResult> {
  const fetchFn: typeof globalThis.fetch =
    options.fetchImpl ?? ((...args) => globalThis.fetch(...args))
  const resp = await fetchFn(
    resolveApiUrl(connection, "/v1/agent/chat/stream"),
    {
      method: "POST",
      headers: {
        ...buildAuthHeaders(connection),
        Accept: "text/event-stream, application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: options.signal,
    },
  )

  if (!resp.ok) {
    const raw = (await resp.json().catch(() => null)) as
      | { error?: { message?: string; code?: string } }
      | null
    const code = raw?.error?.code ? ` (${raw.error.code})` : ""
    const msg = raw?.error?.message ?? `流式模型请求失败 [HTTP ${resp.status}]`
    throw new Error(`${msg}${code}`)
  }

  const ct = resp.headers.get("content-type")?.toLowerCase() ?? ""
  if (!resp.body || !ct.includes("text/event-stream")) {
    const result = await parseApiJson<AgentChatCompletionResult>(
      resp,
      "模型流式补全请求失败。",
    )
    if (result.thinking) {
      options.onEvent({ type: "thinking_delta", delta: result.thinking })
    }
    if (result.content) {
      options.onEvent({ type: "text_delta", delta: result.content })
    }
    options.onEvent({ type: "done", result })
    return result
  }

  const reader = resp.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let finalResult: AgentChatCompletionResult | null = null
  let streamError: string | null = null

  const processLine = (rawLine: string) => {
    const line = rawLine.trim()
    if (!line.startsWith("data:")) return
    const dataStr = line.slice(5).trim()
    if (!dataStr || dataStr === "[DONE]") return
    let evt: AgentChatStreamEvent
    try {
      evt = JSON.parse(dataStr) as AgentChatStreamEvent
    } catch {
      return
    }
    options.onEvent(evt)
    if (evt.type === "done") {
      finalResult = evt.result
    } else if (evt.type === "error") {
      streamError = evt.message
    }
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx = buffer.indexOf("\n")
      while (idx !== -1) {
        processLine(buffer.slice(0, idx).replace(/\r$/, ""))
        buffer = buffer.slice(idx + 1)
        idx = buffer.indexOf("\n")
      }
    }
    buffer += decoder.decode()
    if (buffer.trim().length > 0) {
      for (const tail of buffer.split(/\r?\n/)) {
        processLine(tail)
      }
    }
  } finally {
    reader.releaseLock()
  }

  if (streamError) {
    throw new Error(streamError)
  }
  if (!finalResult) {
    throw new Error("流式连接提前结束，未收到最终响应。")
  }
  return finalResult
}
