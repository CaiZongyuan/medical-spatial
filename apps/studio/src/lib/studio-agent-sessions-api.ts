import {
  StudioAgentSessionDeleteResponseSchema,
  StudioAgentSessionDetailSchema,
  StudioAgentSessionListResponseSchema,
  type StudioAgentSessionDetail,
  type StudioAgentSessionListResponse,
  type StudioAgentSessionUpsertRequest,
} from "@medical-spatial/contracts"
import type { StudioConnectionConfig } from "./studio-types"

function resolveFetch(fetchImpl?: typeof globalThis.fetch): typeof globalThis.fetch {
  return fetchImpl ?? ((...args) => globalThis.fetch(...args))
}

function buildAuthHeaders(
  conn: StudioConnectionConfig,
  extra: Record<string, string> = {},
): Record<string, string> {
  const bearer = conn.sessionToken?.trim() || conn.token?.trim()
  return {
    Accept: "application/json",
    ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    ...extra,
  }
}

function buildUrl(
  conn: StudioConnectionConfig,
  path: string,
  params?: Record<string, string | number | undefined>,
): string {
  const base = conn.baseUrl.replace(/\/+$/, "")
  const qs = new URLSearchParams()
  if (conn.workspaceId) qs.set("workspaceId", conn.workspaceId)
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && String(v).trim() !== "") {
        qs.set(k, String(v))
      }
    }
  }
  const suffix = qs.toString()
  return `${base}${path}${suffix ? `?${suffix}` : ""}`
}

async function parseApiData<T>(
  res: Response,
  fallbackMsg: string,
): Promise<T> {
  const json = (await res.json().catch(() => null)) as
    | { ok?: boolean; data?: T; error?: { message?: string } }
    | null
  if (!res.ok || !json?.ok) {
    throw new Error(json?.error?.message || `${fallbackMsg} (HTTP ${res.status})`)
  }
  return json.data as T
}

export async function listStudioAgentSessions(
  conn: StudioConnectionConfig,
  options: {
    readonly scopeKey?: string
    readonly q?: string
    readonly limit?: number
    readonly fetchImpl?: typeof globalThis.fetch
    readonly signal?: AbortSignal
  } = {},
): Promise<StudioAgentSessionListResponse> {
  const fn = resolveFetch(options.fetchImpl)
  const url = buildUrl(conn, "/v1/agent/sessions", {
    scopeKey: options.scopeKey,
    q: options.q,
    limit: options.limit,
  })
  const res = await fn(url, {
    method: "GET",
    headers: buildAuthHeaders(conn),
    signal: options.signal,
  })
  const data = await parseApiData<unknown>(res, "读取历史会话失败")
  return StudioAgentSessionListResponseSchema.parse(data)
}

export async function getStudioAgentSession(
  conn: StudioConnectionConfig,
  sessionId: string,
  options: {
    readonly fetchImpl?: typeof globalThis.fetch
    readonly signal?: AbortSignal
  } = {},
): Promise<StudioAgentSessionDetail> {
  const fn = resolveFetch(options.fetchImpl)
  const url = buildUrl(
    conn,
    `/v1/agent/sessions/${encodeURIComponent(sessionId)}`,
  )
  const res = await fn(url, {
    method: "GET",
    headers: buildAuthHeaders(conn),
    signal: options.signal,
  })
  const data = await parseApiData<unknown>(res, "读取会话详情失败")
  return StudioAgentSessionDetailSchema.parse(data)
}

export async function saveStudioAgentSession(
  conn: StudioConnectionConfig,
  sessionId: string,
  payload: StudioAgentSessionUpsertRequest,
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<StudioAgentSessionDetail> {
  const fn = resolveFetch(options.fetchImpl)
  const url = buildUrl(
    conn,
    `/v1/agent/sessions/${encodeURIComponent(sessionId)}`,
  )
  const res = await fn(url, {
    method: "PUT",
    headers: buildAuthHeaders(conn, { "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  })
  const data = await parseApiData<unknown>(res, "保存会话失败")
  return StudioAgentSessionDetailSchema.parse(data)
}

export async function renameStudioAgentSession(
  conn: StudioConnectionConfig,
  sessionId: string,
  title: string,
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<StudioAgentSessionDetail> {
  const fn = resolveFetch(options.fetchImpl)
  const url = buildUrl(
    conn,
    `/v1/agent/sessions/${encodeURIComponent(sessionId)}`,
  )
  const res = await fn(url, {
    method: "PATCH",
    headers: buildAuthHeaders(conn, { "Content-Type": "application/json" }),
    body: JSON.stringify({ title }),
  })
  const data = await parseApiData<unknown>(res, "重命名会话失败")
  return StudioAgentSessionDetailSchema.parse(data)
}

export async function forkStudioAgentSession(
  conn: StudioConnectionConfig,
  sessionId: string,
  title?: string,
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<StudioAgentSessionDetail> {
  const fn = resolveFetch(options.fetchImpl)
  const url = buildUrl(
    conn,
    `/v1/agent/sessions/${encodeURIComponent(sessionId)}/fork`,
  )
  const res = await fn(url, {
    method: "POST",
    headers: buildAuthHeaders(conn, { "Content-Type": "application/json" }),
    body: JSON.stringify(title ? { title } : {}),
  })
  const data = await parseApiData<unknown>(res, "创建会话分支失败")
  return StudioAgentSessionDetailSchema.parse(data)
}

export async function deleteStudioAgentSession(
  conn: StudioConnectionConfig,
  sessionId: string,
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<{ readonly deleted: true; readonly sessionId: string }> {
  const fn = resolveFetch(options.fetchImpl)
  const url = buildUrl(
    conn,
    `/v1/agent/sessions/${encodeURIComponent(sessionId)}`,
  )
  const res = await fn(url, {
    method: "DELETE",
    headers: buildAuthHeaders(conn),
  })
  const data = await parseApiData<unknown>(res, "删除会话失败")
  return StudioAgentSessionDeleteResponseSchema.parse(data)
}

export async function exportStudioAgentSessionMarkdown(
  conn: StudioConnectionConfig,
  sessionId: string,
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<{ readonly filename: string; readonly markdown: string }> {
  const fn = resolveFetch(options.fetchImpl)
  const url = buildUrl(
    conn,
    `/v1/agent/sessions/${encodeURIComponent(sessionId)}/export`,
  )
  const res = await fn(url, {
    method: "GET",
    headers: buildAuthHeaders(conn),
  })
  return parseApiData<{ readonly filename: string; readonly markdown: string }>(
    res,
    "导出 Markdown 失败",
  )
}

export async function dismissStudioOpenArtifactWake(
  conn: StudioConnectionConfig,
  sessionId: string,
  wakeId: string,
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<StudioAgentSessionDetail> {
  const fn = resolveFetch(options.fetchImpl)
  const url = buildUrl(
    conn,
    `/v1/agent/sessions/${encodeURIComponent(sessionId)}/wakes/${encodeURIComponent(wakeId)}/dismiss`,
  )
  const res = await fn(url, {
    method: "POST",
    headers: buildAuthHeaders(conn, { "Content-Type": "application/json" }),
    body: "{}",
  })
  const data = await parseApiData<unknown>(res, "清除唤醒通知失败")
  return StudioAgentSessionDetailSchema.parse(data)
}
