import { createMedicalTools, type MedicalTool, type ViewState } from "./agent.js"
import { validateSession, type StudioSession } from "./session.js"
export type { StudioSession } from "./session.js"

const protocol = "medical-spatial.studio.embed"
const protocolVersion = "1.0"
export type Status = "loading" | "ready" | "failed"
export interface ViewerOptions {
  connect(signal: AbortSignal): Promise<StudioSession>
  files?: File[]
  readOnly?: boolean
  permissions?: readonly ("read" | "navigate")[]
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
  const pending = new Map<string, (value?: ViewState) => void>()
  let dirty = false
  let ready = false
  let disposed = false
  let origin = ""
  let sessionId = ""
  let supportsView = false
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
  function view(sliceIndex?: number) {
    return new Promise<ViewState>((resolve, reject) => {
      if (!ready || !supportsView || disposed) return reject(new Error("Studio unavailable"))
      const id = crypto.randomUUID()
      const timer = window.setTimeout(() => pending.get(id)?.(), 4000)
      pending.set(id, value => {
        pending.delete(id)
        window.clearTimeout(timer)
        if (value) resolve(value)
        else reject(new Error("Studio view unavailable"))
      })
      post("view", { sliceIndex }, id)
    })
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
        if (supportsView) options.onTools?.(createMedicalTools({ view }, options.permissions ?? []))
      } else if (data.type === "dirtyChanged") {
        dirty = Boolean(data.payload?.dirty)
        options.onDirty?.(dirty)
      } else if (data.type === "viewState") {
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
