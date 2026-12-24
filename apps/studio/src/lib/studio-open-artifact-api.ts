import {
  OpenArtifactDeleteResponseSchema,
  OpenArtifactListResponseSchema,
  OpenArtifactOpenResponseSchema,
  OpenArtifactSseEventSchema,
  OpenArtifactStatusResponseSchema,
  OpenArtifactSummarySchema,
  OpenArtifactToolCallResponseSchema,
  type OpenArtifactListResponse,
  type OpenArtifactOpenResponse,
  type OpenArtifactSseEvent,
  type OpenArtifactStatusResponse,
  type OpenArtifactSummary,
  type OpenArtifactToolCallResponse,
  type OpenArtifactToolName,
  type UpdateOpenArtifactConfigRequest,
  type UpdateOpenArtifactMetadataRequest,
} from "@medical-spatial/contracts"
import type { StudioConnectionConfig } from "./studio-types"

export interface BuiltinOpenArtifactTypeMeta {
  readonly id: string
  readonly zhLabel: string
  readonly enLabel: string
  readonly zhDescription: string
  readonly exportLabel: string
  readonly commandText: string
  readonly zhPrompt: string
}

export const OPEN_ARTIFACT_TYPE_CATALOG: readonly BuiltinOpenArtifactTypeMeta[] = [
  {
    id: "slides",
    zhLabel: "演示文稿",
    enLabel: "Slides",
    zhDescription: "16:9 病例汇报、MDT 术前规划与影像教学幻灯片，支持页边批注与 PPTX / PDF 导出。",
    exportLabel: "PPTX / PDF",
    commandText: "/artifact slides ",
    zhPrompt: "请使用 Open Artifacts（slides）结合当前影像与定量结果制作一份 16:9 病例汇报演示文稿：",
  },
  {
    id: "sheets",
    zhLabel: "电子表格",
    enLabel: "Sheets",
    zhDescription: "多 Sheet 体积统计、病灶测量与队列对比表，支持公式与 XLSX / CSV 导出。",
    exportLabel: "XLSX / CSV",
    commandText: "/artifact sheets ",
    zhPrompt: "请使用 Open Artifacts（sheets）整理当前病例的分割体积、测距与定量统计电子表格：",
  },
  {
    id: "docs",
    zhLabel: "协同文档",
    enLabel: "Docs",
    zhDescription: "结构化阅片报告、术前评估与科研方案长文档，支持批注与 DOCX / PDF 导出。",
    exportLabel: "DOCX / PDF",
    commandText: "/artifact docs ",
    zhPrompt: "请使用 Open Artifacts（docs）编写一份结构化的影像评估与术前规划协同文档：",
  },
  {
    id: "data",
    zhLabel: "数据看板",
    enLabel: "Data",
    zhDescription: "多图联动的肝脏分段体积占比、模型对比（Dice/HD95）与队列分析看板。",
    exportLabel: "PNG / PDF",
    commandText: "/artifact data ",
    zhPrompt: "请使用 Open Artifacts（data）搭建一份当前病例的影像定量指标数据看板：",
  },
  {
    id: "whiteboard",
    zhLabel: "无限白板",
    enLabel: "Whiteboard",
    zhDescription: "手术入路推演、解剖分段关系与多学科讨论流程图白板。",
    exportLabel: "PNG / SVG",
    commandText: "/artifact whiteboard ",
    zhPrompt: "请使用 Open Artifacts（whiteboard）绘制一块当前病例的手术路径与解剖关系白板：",
  },
  {
    id: "design",
    zhLabel: "界面画板",
    enLabel: "Design",
    zhDescription: "高保真多画板研究工具与临床界面草图设计。",
    exportLabel: "PNG / HTML",
    commandText: "/artifact design ",
    zhPrompt: "请使用 Open Artifacts（design）设计一组界面画板：",
  },
  {
    id: "design-system",
    zhLabel: "设计系统",
    enLabel: "Design System",
    zhDescription: "色彩令牌、排版比例与视觉规范手册。",
    exportLabel: "Tokens / HTML",
    commandText: "/artifact design-system ",
    zhPrompt: "请使用 Open Artifacts（design-system）整理一套设计规范手册：",
  },
  {
    id: "motion",
    zhLabel: "动态短片",
    enLabel: "Motion",
    zhDescription: "多镜头时间轴病例演示短片与科研宣讲视频，支持 MP4 渲染导出。",
    exportLabel: "MP4 / WebM",
    commandText: "/artifact motion ",
    zhPrompt: "请使用 Open Artifacts（motion）制作一段病例讲解动态短片：",
  },
  {
    id: "page",
    zhLabel: "交互网页",
    enLabel: "Page",
    zhDescription: "独立可交互 HTML 病例报告与可视化微应用。",
    exportLabel: "HTML / PNG",
    commandText: "/artifact page ",
    zhPrompt: "请使用 Open Artifacts（page）制作一个交互式病例展示页面：",
  },
]

export function findOpenArtifactTypeMeta(
  typeId: string,
): BuiltinOpenArtifactTypeMeta | undefined {
  return OPEN_ARTIFACT_TYPE_CATALOG.find((item) => item.id === typeId)
}

export function formatOpenArtifactTypeLabel(typeId: string): string {
  const found = findOpenArtifactTypeMeta(typeId)
  return found ? found.zhLabel : typeId
}

export function isTrustedEmbedUrl(
  url: string,
  embedOrigins: readonly string[],
): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
  if (embedOrigins.length === 0) return false
  const targetOrigin = parsed.origin.toLowerCase()
  for (const pattern of embedOrigins) {
    const lower = pattern.toLowerCase()
    if (lower === targetOrigin) return true
    if (lower.includes("*")) {
      const regexBody = lower
        .split("*")
        .map((seg) => seg.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[a-z0-9-]+")
      if (new RegExp(`^${regexBody}$`, "i").test(targetOrigin)) return true
    }
  }
  return false
}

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

function endpoint(conn: StudioConnectionConfig, path: string): string {
  return `${conn.baseUrl.replace(/\/+$/, "")}${path}`
}

async function parseOkData<T>(res: Response, label: string): Promise<T> {
  const json = (await res.json().catch(() => null)) as
    | { ok?: boolean; data?: T; error?: { message?: string } }
    | null
  if (!res.ok || !json?.ok) {
    throw new Error(json?.error?.message || `${label} (HTTP ${res.status})`)
  }
  return json.data as T
}

export async function getOpenArtifactStatus(
  conn: StudioConnectionConfig,
  options: { readonly fetchImpl?: typeof globalThis.fetch; readonly signal?: AbortSignal } = {},
): Promise<OpenArtifactStatusResponse> {
  const fn = resolveFetch(options.fetchImpl)
  const res = await fn(endpoint(conn, "/v1/open-artifact/status"), {
    method: "GET",
    headers: buildAuthHeaders(conn),
    signal: options.signal,
  })
  return OpenArtifactStatusResponseSchema.parse(
    await parseOkData<unknown>(res, "获取 Open Artifacts 状态失败"),
  )
}

export async function updateOpenArtifactConfig(
  conn: StudioConnectionConfig,
  patch: UpdateOpenArtifactConfigRequest,
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<OpenArtifactStatusResponse> {
  const fn = resolveFetch(options.fetchImpl)
  const res = await fn(endpoint(conn, "/v1/open-artifact/config"), {
    method: "PATCH",
    headers: buildAuthHeaders(conn, { "Content-Type": "application/json" }),
    body: JSON.stringify(patch),
  })
  return OpenArtifactStatusResponseSchema.parse(
    await parseOkData<unknown>(res, "更新 Open Artifacts 配置失败"),
  )
}

export async function controlOpenArtifactDaemon(
  conn: StudioConnectionConfig,
  action: "start" | "stop" | "restart",
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<OpenArtifactStatusResponse> {
  const fn = resolveFetch(options.fetchImpl)
  const res = await fn(endpoint(conn, `/v1/open-artifact/daemon/${action}`), {
    method: "POST",
    headers: buildAuthHeaders(conn, { "Content-Type": "application/json" }),
    body: "{}",
  })
  return OpenArtifactStatusResponseSchema.parse(
    await parseOkData<unknown>(res, `守护进程 ${action} 失败`),
  )
}

export async function listOpenArtifacts(
  conn: StudioConnectionConfig,
  options: { readonly fetchImpl?: typeof globalThis.fetch; readonly signal?: AbortSignal } = {},
): Promise<OpenArtifactListResponse> {
  const fn = resolveFetch(options.fetchImpl)
  const res = await fn(endpoint(conn, "/v1/open-artifact/artifacts"), {
    method: "GET",
    headers: buildAuthHeaders(conn),
    signal: options.signal,
  })
  return OpenArtifactListResponseSchema.parse(
    await parseOkData<unknown>(res, "获取作品列表失败"),
  )
}

export async function openOpenArtifact(
  conn: StudioConnectionConfig,
  artifactId: string,
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<OpenArtifactOpenResponse> {
  const fn = resolveFetch(options.fetchImpl)
  const res = await fn(
    endpoint(conn, `/v1/open-artifact/artifacts/${encodeURIComponent(artifactId)}/open`),
    {
      method: "POST",
      headers: buildAuthHeaders(conn, { "Content-Type": "application/json" }),
      body: "{}",
    },
  )
  return OpenArtifactOpenResponseSchema.parse(
    await parseOkData<unknown>(res, "打开 Open Artifacts 作品失败"),
  )
}

export async function updateOpenArtifactMetadata(
  conn: StudioConnectionConfig,
  artifactId: string,
  patch: UpdateOpenArtifactMetadataRequest,
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<OpenArtifactSummary> {
  const fn = resolveFetch(options.fetchImpl)
  const res = await fn(
    endpoint(conn, `/v1/open-artifact/artifacts/${encodeURIComponent(artifactId)}`),
    {
      method: "PATCH",
      headers: buildAuthHeaders(conn, { "Content-Type": "application/json" }),
      body: JSON.stringify(patch),
    },
  )
  const data = await parseOkData<{ artifact: unknown }>(res, "更新作品元数据失败")
  return OpenArtifactSummarySchema.parse(data.artifact)
}

export async function deleteOpenArtifact(
  conn: StudioConnectionConfig,
  artifactId: string,
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<{ readonly deleted: true; readonly id: string }> {
  const fn = resolveFetch(options.fetchImpl)
  const res = await fn(
    endpoint(conn, `/v1/open-artifact/artifacts/${encodeURIComponent(artifactId)}`),
    {
      method: "DELETE",
      headers: buildAuthHeaders(conn),
    },
  )
  return OpenArtifactDeleteResponseSchema.parse(
    await parseOkData<unknown>(res, "删除作品失败"),
  )
}

export async function callOpenArtifactTool(
  conn: StudioConnectionConfig,
  input: {
    readonly toolName: OpenArtifactToolName
    readonly args: Record<string, unknown>
    readonly sessionId: string
    readonly sessionTitle?: string
  },
  options: { readonly fetchImpl?: typeof globalThis.fetch; readonly signal?: AbortSignal } = {},
): Promise<OpenArtifactToolCallResponse> {
  const fn = resolveFetch(options.fetchImpl)
  const res = await fn(endpoint(conn, "/v1/open-artifact/tools/call"), {
    method: "POST",
    headers: buildAuthHeaders(conn, { "Content-Type": "application/json" }),
    body: JSON.stringify(input),
    signal: options.signal,
  })
  return OpenArtifactToolCallResponseSchema.parse(
    await parseOkData<unknown>(res, `调用 ${input.toolName} 失败`),
  )
}

export async function listOpenArtifactFiles(
  conn: StudioConnectionConfig,
  path: string,
  sessionId: string,
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<Array<{ readonly path: string; readonly kind: "file" | "dir"; readonly bytes: number }>> {
  const fn = resolveFetch(options.fetchImpl)
  const res = await fn(endpoint(conn, "/v1/open-artifact/files/list"), {
    method: "POST",
    headers: buildAuthHeaders(conn, { "Content-Type": "application/json" }),
    body: JSON.stringify({ path, sessionId }),
  })
  const data = await parseOkData<{
    entries: Array<{ readonly path: string; readonly kind: "file" | "dir"; readonly bytes: number }>
  }>(res, "列出产物文件失败")
  return data.entries
}

export async function readOpenArtifactFile(
  conn: StudioConnectionConfig,
  path: string,
  sessionId: string,
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<{ readonly path: string; readonly content: string; readonly bytes: number }> {
  const fn = resolveFetch(options.fetchImpl)
  const res = await fn(endpoint(conn, "/v1/open-artifact/files/read"), {
    method: "POST",
    headers: buildAuthHeaders(conn, { "Content-Type": "application/json" }),
    body: JSON.stringify({ path, sessionId }),
  })
  return parseOkData<{ readonly path: string; readonly content: string; readonly bytes: number }>(
    res,
    "读取产物文件失败",
  )
}

export async function writeOpenArtifactFile(
  conn: StudioConnectionConfig,
  path: string,
  content: string,
  sessionId: string,
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<{ readonly path: string; readonly bytes: number; readonly notifiedDaemon: boolean }> {
  const fn = resolveFetch(options.fetchImpl)
  const res = await fn(endpoint(conn, "/v1/open-artifact/files/write"), {
    method: "POST",
    headers: buildAuthHeaders(conn, { "Content-Type": "application/json" }),
    body: JSON.stringify({ path, content, sessionId }),
  })
  return parseOkData<{
    readonly path: string
    readonly bytes: number
    readonly notifiedDaemon: boolean
  }>(res, "写入产物文件失败")
}

export async function attachOpenArtifactSession(
  conn: StudioConnectionConfig,
  sessionId: string,
  title?: string,
  status: "running" | "idle" = "idle",
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<void> {
  const fn = resolveFetch(options.fetchImpl)
  await fn(endpoint(conn, "/v1/open-artifact/sessions/attach"), {
    method: "POST",
    headers: buildAuthHeaders(conn, { "Content-Type": "application/json" }),
    body: JSON.stringify({ sessionId, ...(title ? { title } : {}), status }),
  }).catch(() => undefined)
}

export async function setOpenArtifactSessionStatus(
  conn: StudioConnectionConfig,
  sessionId: string,
  status: "running" | "idle",
  options: { readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<void> {
  const fn = resolveFetch(options.fetchImpl)
  await fn(endpoint(conn, "/v1/open-artifact/sessions/status"), {
    method: "POST",
    headers: buildAuthHeaders(conn, { "Content-Type": "application/json" }),
    body: JSON.stringify({ sessionId, status }),
  }).catch(() => undefined)
}

/**
 * Authenticated SSE subscriber for `/v1/open-artifact/events` using Fetch streams
 * (keeps Bearer token strictly in headers rather than query strings).
 */
export function subscribeOpenArtifactEvents(
  conn: StudioConnectionConfig,
  callbacks: {
    readonly onEvent: (event: OpenArtifactSseEvent) => void
    readonly onError?: () => void
    readonly fetchImpl?: typeof globalThis.fetch
  },
): () => void {
  const controller = new AbortController()
  const fn = resolveFetch(callbacks.fetchImpl)

  const sleepAbortable = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (controller.signal.aborted) {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        controller.signal.removeEventListener("abort", onAbort)
        resolve()
      }, ms)
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      controller.signal.addEventListener("abort", onAbort, { once: true })
    })

  const run = async () => {
    let retryDelayMs = 1_500
    while (!controller.signal.aborted) {
      try {
        const res = await fn(endpoint(conn, "/v1/open-artifact/events"), {
          method: "GET",
          headers: buildAuthHeaders(conn, { Accept: "text/event-stream" }),
          signal: controller.signal,
        })
        if (!res.ok || !res.body) {
          callbacks.onError?.()
          await sleepAbortable(retryDelayMs)
          retryDelayMs = Math.min(15_000, retryDelayMs * 2)
          continue
        }
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ""
        let receivedFrames = 0

        while (!controller.signal.aborted) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const chunks = buffer.split(/\r?\n\r?\n/)
          buffer = chunks.pop() ?? ""
          for (const chunk of chunks) {
            const dataLines = chunk
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim())
            if (dataLines.length === 0) continue
            const raw = dataLines.join("\n")
            if (!raw || raw === "{}") continue
            try {
              const parsed = OpenArtifactSseEventSchema.safeParse(JSON.parse(raw))
              if (parsed.success) {
                receivedFrames += 1
                callbacks.onEvent(parsed.data)
              }
            } catch {
              // Ignore malformed frames
            }
          }
        }
        if (receivedFrames > 0) {
          retryDelayMs = 1_500
        }
        if (!controller.signal.aborted) {
          await sleepAbortable(retryDelayMs)
          retryDelayMs = Math.min(15_000, retryDelayMs * 2)
        }
      } catch {
        if (controller.signal.aborted) break
        callbacks.onError?.()
        await sleepAbortable(retryDelayMs)
        retryDelayMs = Math.min(15_000, retryDelayMs * 2)
      }
    }
  }

  void run()
  return () => {
    controller.abort()
  }
}
