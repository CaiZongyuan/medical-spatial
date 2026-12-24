import { createMedicalTools, type MedicalTool, type Permission, type ViewState } from "./agent.js"
import { validateSession, type StudioSession } from "./session.js"
export type { StudioSession } from "./session.js"

const protocol = "medical-spatial.studio.embed"
const protocolVersion = "1.0"

export type Status = "loading" | "ready" | "failed"

export interface ArtifactRefSpec {
  id: string
  revision: number
}

export interface OpenCommandOptions {
  projectId?: string
  workspaceId?: string
  volumeRef?: string | ArtifactRefSpec
  segmentationRef?: string | ArtifactRefSpec
  commentId?: string
  authToken?: string
  sessionToken?: string
  readOnly?: boolean
  importFiles?: File[]
}

export interface FrameShownEvent {
  mode?: "study" | "workspace-shell"
  projectId: string
  volumeRef: ArtifactRefSpec | null
  segmentationRef: ArtifactRefSpec | null
  plane: string
  sliceIndex: number
  widthPx: number
  heightPx: number
}

export interface CommentFocusedResult {
  projectId: string
  commentId: string
  targetPlane: string
  targetSlice: number
  targetVoxel: [number, number, number]
}

export interface CloseCheckResult {
  canCloseImmediately: boolean
  projectId: string | null
  dirty: boolean
  pendingStrokeCount: number
  activeDraftId: string | null
  commitLifecycle: string
}

export class StudioEmbedError extends Error {
  readonly code: string
  readonly retryable: boolean
  readonly commandType?: string

  constructor(options: {
    code: string
    message: string
    retryable?: boolean
    commandType?: string
  }) {
    super(options.message)
    this.name = "StudioEmbedError"
    this.code = options.code
    this.retryable = Boolean(options.retryable)
    this.commandType = options.commandType
  }
}

export interface ViewerOptions {
  connect(signal: AbortSignal): Promise<StudioSession>
  files?: File[]
  readOnly?: boolean
  permissions?: readonly Permission[]
  onStatus?(status: Status): void
  onDirty?(dirty: boolean): void
  onTools?(tools: MedicalTool[]): void
  onError?(error: StudioEmbedError): void
}

export interface StudioHandle {
  dispose(): void
  open(options: OpenCommandOptions): Promise<FrameShownEvent>
  view(sliceIndex?: number): Promise<ViewState>
  operate(action: string): Promise<Record<string, number>>
  focusComment(
    comment: string | { projectId?: string; commentId: string },
  ): Promise<CommentFocusedResult>
  closeCheck(options?: { teardown?: boolean }): Promise<CloseCheckResult>
  readonly dirty: boolean
}

interface PendingOpenTarget {
  readonly requestId: string
  readonly projectId: string
  readonly workspaceId: string
  readonly sessionToken: string
  readonly volumeId: string | null
  readonly volumeRefStr?: string
  readonly segmentationRefStr?: string
}

interface PendingEntry {
  readonly commandType: string
  resolve(value: unknown): void
  reject(error: StudioEmbedError): void
}

function extractRefId(ref: string | ArtifactRefSpec | undefined): string | null {
  if (!ref) return null
  if (typeof ref === "string") {
    const at = ref.lastIndexOf("@")
    return at > 0 ? ref.slice(0, at) : ref
  }
  return ref.id || null
}

function formatRefSpec(ref: string | ArtifactRefSpec | undefined): string | undefined {
  if (!ref) return undefined
  if (typeof ref === "string") return ref
  return `${ref.id}@${ref.revision}`
}

function toEmbedError(
  raw: unknown,
  fallbackCommandType?: string,
): StudioEmbedError {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const code =
    typeof obj.code === "string" && obj.code.trim() ? obj.code.trim() : "EMBED_ERROR"
  const message =
    typeof obj.message === "string" && obj.message.trim()
      ? obj.message.trim()
      : "Studio embed command failed"
  const commandType =
    typeof obj.commandType === "string" && obj.commandType.trim()
      ? obj.commandType.trim()
      : fallbackCommandType
  return new StudioEmbedError({
    code,
    message,
    retryable: Boolean(obj.retryable),
    commandType,
  })
}

export function mountStudio(container: HTMLElement, options: ViewerOptions): StudioHandle {
  const frame = document.createElement("iframe")
  frame.title = "Medical Spatial Studio"
  frame.referrerPolicy = "no-referrer"
  frame.style.cssText = "display:block;width:100%;height:100%;border:0"
  const controller = new AbortController()
  const { signal } = controller
  const pending = new Map<string, PendingEntry>()
  let dirty = false
  let ready = false
  let disposed = false
  let origin = ""
  let sessionId = ""
  let activeProject: Omit<StudioSession, "origin"> | null = null
  let activeOpen: PendingOpenTarget | null = null
  let supportsOpen = false
  let supportsView = false
  let supportsOperations = false
  let supportsFocusComment = false
  let supportsCloseCheck = false
  let timeout: number

  function rejectAllPending(code: string, message: string) {
    const entries = [...pending.values()]
    pending.clear()
    activeOpen = null
    for (const entry of entries) {
      entry.reject(
        new StudioEmbedError({
          code,
          message,
          retryable: false,
          commandType: entry.commandType,
        }),
      )
    }
  }

  function reset(code = "SESSION_RESET", message = "Studio session reset") {
    window.clearTimeout(timeout)
    ready = false
    rejectAllPending(code, message)
    options.onTools?.([])
  }

  function dispose() {
    if (disposed) return
    disposed = true
    controller.abort()
    reset("DISPOSED", "Studio session disposed")
    frame.remove()
  }

  function fail() {
    if (disposed) return
    dispose()
    options.onStatus?.("failed")
  }

  function post(type: string, payload: unknown, requestId: string) {
    frame.contentWindow?.postMessage(
      { protocol, protocolVersion, sessionId, requestId, type, payload },
      origin,
    )
  }

  function request<T>(
    type: string,
    payload: unknown,
    timeoutMs: number,
    supported: boolean,
    onAssignId?: (id: string) => void,
  ): Promise<T> {
    return new Promise<T>((resolvePromise, rejectPromise) => {
      if (disposed || !sessionId || !ready) {
        rejectPromise(
          new StudioEmbedError({
            code: "STUDIO_UNAVAILABLE",
            message: "Studio unavailable",
            retryable: true,
            commandType: type,
          }),
        )
        return
      }
      if (!supported) {
        rejectPromise(
          new StudioEmbedError({
            code: "UNSUPPORTED_COMMAND",
            message: `Studio does not support embed command "${type}"`,
            retryable: false,
            commandType: type,
          }),
        )
        return
      }
      const id = crypto.randomUUID()
      const timer = window.setTimeout(() => {
        const entry = pending.get(id)
        if (!entry) return
        pending.delete(id)
        if (activeOpen?.requestId === id) activeOpen = null
        entry.reject(
          new StudioEmbedError({
            code: "TIMEOUT",
            message: `Studio command "${type}" timed out`,
            retryable: true,
            commandType: type,
          }),
        )
      }, timeoutMs)

      pending.set(id, {
        commandType: type,
        resolve(value) {
          pending.delete(id)
          if (activeOpen?.requestId === id) activeOpen = null
          window.clearTimeout(timer)
          resolvePromise(value as T)
        },
        reject(error) {
          pending.delete(id)
          if (activeOpen?.requestId === id) activeOpen = null
          window.clearTimeout(timer)
          rejectPromise(error)
        },
      })
      onAssignId?.(id)
      post(type, payload, id)
    })
  }

  function open(openOptions: OpenCommandOptions): Promise<FrameShownEvent> {
    if (options.readOnly && openOptions.readOnly === false) {
      return Promise.reject(
        new StudioEmbedError({
          code: "PERMISSION_DENIED",
          message: "Cannot downgrade a read-only Studio mount to writable.",
          retryable: false,
          commandType: "open",
        }),
      )
    }
    const projectId = openOptions.projectId ?? activeProject?.projectId
    if (!projectId) {
      return Promise.reject(
        new StudioEmbedError({
          code: "INVALID_ARGUMENT",
          message: 'Embed command "open" requires a non-empty "projectId".',
          retryable: false,
          commandType: "open",
        }),
      )
    }

    // Deterministically reject any superseded in-flight open() before issuing the new open
    if (activeOpen) {
      const superseded = pending.get(activeOpen.requestId)
      activeOpen = null
      superseded?.reject(
        new StudioEmbedError({
          code: "SUPERSEDED",
          message: 'Superseded by a newer "open" command.',
          retryable: false,
          commandType: "open",
        }),
      )
    }

    const effectiveReadOnly = Boolean(options.readOnly || openOptions.readOnly)
    const workspaceId = openOptions.workspaceId ?? activeProject?.workspaceId ?? ""
    const sessionToken = openOptions.sessionToken ?? activeProject?.sessionToken ?? ""
    const payload = {
      ...(workspaceId ? { workspaceId } : {}),
      ...(sessionToken ? { sessionToken } : {}),
      ...openOptions,
      projectId,
      readOnly: effectiveReadOnly,
    }
    return request<FrameShownEvent>("open", payload, 60_000, supportsOpen, (id) => {
      activeOpen = {
        requestId: id,
        projectId,
        workspaceId,
        sessionToken,
        volumeId: extractRefId(openOptions.volumeRef),
        volumeRefStr: formatRefSpec(openOptions.volumeRef),
        segmentationRefStr: formatRefSpec(openOptions.segmentationRef),
      }
    })
  }

  function view(sliceIndex?: number): Promise<ViewState> {
    return request<ViewState>("view", { sliceIndex }, 4_000, supportsView)
  }

  function operate(action: string): Promise<Record<string, number>> {
    return request<Record<string, number>>(
      "operate",
      { action },
      60_000,
      supportsOperations,
    )
  }

  function focusComment(
    comment: string | { projectId?: string; commentId: string },
  ): Promise<CommentFocusedResult> {
    const commentId = typeof comment === "string" ? comment : comment?.commentId
    const projectId =
      typeof comment === "string"
        ? activeProject?.projectId
        : comment?.projectId ?? activeProject?.projectId
    if (!projectId || !commentId) {
      return Promise.reject(
        new StudioEmbedError({
          code: "INVALID_ARGUMENT",
          message: 'Embed command "focusComment" requires non-empty "projectId" and "commentId".',
          retryable: false,
          commandType: "focusComment",
        }),
      )
    }
    return request<CommentFocusedResult>(
      "focusComment",
      { projectId, commentId },
      15_000,
      supportsFocusComment,
    )
  }

  function closeCheck(
    closeOptions?: { teardown?: boolean },
  ): Promise<CloseCheckResult> {
    return request<CloseCheckResult>(
      "closeCheck",
      { teardown: Boolean(closeOptions?.teardown) },
      10_000,
      supportsCloseCheck,
    )
  }

  async function connect() {
    const { origin: target, ...project } = validateSession(await options.connect(signal))
    if (disposed) return
    origin = target
    activeProject = project
    window.addEventListener(
      "message",
      (event) => {
        const data = event.data
        if (
          event.source !== frame.contentWindow ||
          event.origin !== origin ||
          data?.protocol !== protocol ||
          data.protocolVersion !== protocolVersion ||
          typeof data.sessionId !== "string" ||
          !data.sessionId
        ) {
          return
        }
        if (data.type === "ready") {
          if (data.sessionId === sessionId) return
          reset()
          sessionId = data.sessionId
          const caps = data.payload?.capabilities ?? {}
          supportsOpen = caps.open !== false
          supportsOperations = caps.operate === true
          supportsView = caps.view === true
          supportsFocusComment = caps.focusComment === true
          supportsCloseCheck = caps.closeCheck === true
          timeout = window.setTimeout(fail, 60_000)
          post(
            "open",
            { ...project, readOnly: Boolean(options.readOnly), importFiles: options.files },
            crypto.randomUUID(),
          )
          return
        }
        if (data.sessionId !== sessionId) return

        if (data.type === "frameShown") {
          if (!ready) {
            ready = true
            window.clearTimeout(timeout)
            options.onStatus?.("ready")
            const permissions =
              options.permissions?.filter(
                (permission) => !options.readOnly || permission !== "compute",
              ) ?? []
            if (supportsView) {
              options.onTools?.(
                createMedicalTools(
                  { view, operate: supportsOperations ? operate : undefined },
                  permissions,
                ),
              )
            }
          }

          let matchedOpen: PendingEntry | undefined
          let matchedTarget: PendingOpenTarget | null = null
          if (typeof data.requestId === "string") {
            const candidate = pending.get(data.requestId)
            if (candidate?.commandType === "open") {
              matchedOpen = candidate
              matchedTarget = activeOpen?.requestId === data.requestId ? activeOpen : null
            }
          } else if (activeOpen) {
            // Fallback for older Studio builds without requestId echo: match target project & volume
            const payloadProject = data.payload?.projectId
            const payloadVolId = data.payload?.volumeRef?.id ?? null
            if (
              payloadProject === activeOpen.projectId &&
              (activeOpen.volumeId === null || payloadVolId === activeOpen.volumeId)
            ) {
              matchedOpen = pending.get(activeOpen.requestId)
              matchedTarget = activeOpen
            }
          }

          if (matchedOpen) {
            if (matchedTarget) {
              activeProject = {
                workspaceId: matchedTarget.workspaceId || activeProject?.workspaceId || "",
                projectId: matchedTarget.projectId,
                sessionToken: matchedTarget.sessionToken || activeProject?.sessionToken || "",
                ...(matchedTarget.volumeRefStr ? { volumeRef: matchedTarget.volumeRefStr } : {}),
                ...(matchedTarget.segmentationRefStr
                  ? { segmentationRef: matchedTarget.segmentationRefStr }
                  : {}),
              }
            } else if (typeof data.payload?.projectId === "string" && activeProject) {
              activeProject = {
                ...activeProject,
                projectId: data.payload.projectId,
              }
            }
            matchedOpen.resolve(data.payload)
          }
        } else if (data.type === "dirtyChanged") {
          dirty = Boolean(data.payload?.dirty)
          options.onDirty?.(dirty)
        } else if (
          data.type === "viewState" ||
          data.type === "operationResult" ||
          data.type === "commentFocused" ||
          data.type === "closeCheckResult"
        ) {
          if (typeof data.requestId === "string") {
            pending.get(data.requestId)?.resolve(data.payload)
          }
        } else if (data.type === "error") {
          const matched =
            (typeof data.requestId === "string" ? pending.get(data.requestId) : undefined) ??
            (data.payload?.commandType === "open" && !data.requestId && activeOpen
              ? pending.get(activeOpen.requestId)
              : undefined)
          const embedError = toEmbedError(data.payload, matched?.commandType)
          options.onError?.(embedError)
          if (matched) {
            matched.reject(embedError)
          }
          if (!ready && embedError.commandType === "open") {
            fail()
          }
        }
      },
      { signal },
    )
    const url = new URL(origin)
    url.searchParams.set("embed", "1")
    url.searchParams.set("parentOrigin", location.origin)
    url.searchParams.set("workspaceId", project.workspaceId)
    if (options.readOnly) url.searchParams.set("readOnly", "1")
    frame.src = url.href
    container.append(frame)
  }

  window.addEventListener(
    "pagehide",
    (event) => {
      if (!event.persisted) dispose()
    },
    { signal },
  )
  options.onStatus?.("loading")
  timeout = window.setTimeout(fail, 65_000)
  void connect().catch(fail)

  return {
    dispose,
    open,
    view,
    operate,
    focusComment,
    closeCheck,
    get dirty() {
      return dirty
    },
  }
}
