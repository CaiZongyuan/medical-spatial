import { createMedicalTools, type MedicalTool, type Permission, type ViewState } from "./agent.js"
import { validateSession, type StudioSession } from "./session.js"
export type { StudioSession } from "./session.js"

const protocol = "medical-spatial.studio.embed"
const protocolVersion = "1.0"
export type Status = "loading" | "ready" | "failed"
export interface ViewerOptions {
  connect(signal: AbortSignal): Promise<StudioSession>
  files?: File[]
  readOnly?: boolean
  permissions?: readonly Permission[]
  onStatus?(status: Status): void
  onDirty?(dirty: boolean): void
  onTools?(tools: MedicalTool[]): void
}

export function mountStudio(container: HTMLElement, options: ViewerOptions) {
  const frame = document.createElement("iframe")
  frame.title = "Medical Spatial Studio"
  frame.referrerPolicy = "no-referrer"
  frame.style.cssText = "display:block;width:100%;height:100%;border:0"
  const controller = new AbortController()
  const { signal } = controller
  const pending = new Map<string, (value?: unknown) => void>()
  let dirty = false
  let ready = false
  let disposed = false
  let origin = ""
  let sessionId = ""
  let supportsView = false
  let supportsOperations = false
  let timeout: number

  function reset() {
    window.clearTimeout(timeout)
    ready = false
    for (const finish of pending.values()) finish()
    options.onTools?.([])
  }
  function dispose() {
    if (disposed) return
    disposed = true
    controller.abort()
    reset()
    frame.remove()
  }
  function fail() {
    if (disposed) return
    dispose()
    options.onStatus?.("failed")
  }
  function post(type: string, payload: unknown, requestId: string) {
    frame.contentWindow?.postMessage({ protocol, protocolVersion, sessionId, requestId, type, payload }, origin)
  }
  function request<T>(type: string, payload: unknown, timeoutMs: number) {
    return new Promise<T>((resolve, reject) => {
      if (!ready || !supportsView || disposed) return reject(new Error("Studio unavailable"))
      const id = crypto.randomUUID()
      const timer = window.setTimeout(() => pending.get(id)?.(), timeoutMs)
      pending.set(id, value => {
        pending.delete(id)
        window.clearTimeout(timer)
        if (value) resolve(value as T)
        else reject(new Error("Studio view unavailable"))
      })
      post(type, payload, id)
    })
  }
  function view(sliceIndex?: number) {
    return request<ViewState>("view", { sliceIndex }, 4000)
  }
  function operate(action: string) {
    return request<Record<string, number>>("operate", { action }, 60000)
  }
  async function connect() {
    const { origin: target, ...project } = validateSession(await options.connect(signal))
    if (disposed) return
    origin = target
    window.addEventListener("message", event => {
      const data = event.data
      if (event.source !== frame.contentWindow || event.origin !== origin || data?.protocol !== protocol ||
          data.protocolVersion !== protocolVersion || typeof data.sessionId !== "string" || !data.sessionId) return
      if (data.type === "ready") {
        if (data.sessionId === sessionId) return
        reset()
        sessionId = data.sessionId
        supportsOperations = data.payload?.capabilities?.operate === true
        supportsView = data.payload?.capabilities?.view === true
        timeout = window.setTimeout(fail, 60000)
        post("open", { ...project, readOnly: !!options.readOnly, importFiles: options.files }, crypto.randomUUID())
        return
      }
      if (data.sessionId !== sessionId) return
      if (data.type === "frameShown" && !ready) {
        ready = true
        window.clearTimeout(timeout)
        options.onStatus?.("ready")
        const permissions = options.permissions?.filter(permission => !options.readOnly || permission !== "compute") ?? []
        if (supportsView) options.onTools?.(createMedicalTools({ view, operate: supportsOperations ? operate : undefined }, permissions))
      } else if (data.type === "dirtyChanged") {
        dirty = Boolean(data.payload?.dirty)
        options.onDirty?.(dirty)
      } else if (data.type === "viewState" || data.type === "operationResult") {
        pending.get(data.requestId)?.(data.payload)
      } else if (data.type === "error") {
        pending.get(data.requestId)?.()
        if (data.payload?.commandType === "open") fail()
      }
    }, { signal })
    const url = new URL(origin)
    url.searchParams.set("embed", "1")
    url.searchParams.set("parentOrigin", location.origin)
    url.searchParams.set("workspaceId", project.workspaceId)
    if (options.readOnly) url.searchParams.set("readOnly", "1")
    frame.src = url.href
    container.append(frame)
  }
  window.addEventListener("pagehide", event => { if (!event.persisted) dispose() }, { signal })
  options.onStatus?.("loading")
  timeout = window.setTimeout(fail, 65000)
  void connect().catch(fail)
  return { dispose, view, get dirty() { return dirty } }
}
