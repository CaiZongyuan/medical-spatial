import {
  type ArtifactRef,
  type CommentIntent,
  type Vec3,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import type { StudioCommitLifecycle } from "./studio-draft-controller"
import type { MprPlane } from "./studio-mpr-geometry"

export const STUDIO_EMBED_PROTOCOL = "medical-spatial.studio.embed" as const
export const STUDIO_EMBED_PROTOCOL_VERSION = "1.0" as const

export interface StudioEmbedBootConfig {
  readonly enabled: boolean
  readonly allowedParentOrigin: string | null
  readonly invalidParentOriginProvided: boolean
  readonly readOnly: boolean
  readonly initialProjectId?: string
  readonly initialVolumeRef?: ArtifactRef
  readonly initialSegmentationRef?: ArtifactRef
  readonly initialCommentId?: string
}

export interface EmbedOpenPayload {
  /** Prefill the import dialog only. Upload starts on the user's submit. */
  readonly importFiles?: readonly File[]
  readonly projectId: string
  readonly workspaceId?: string
  readonly volumeRef?: ArtifactRef
  readonly segmentationRef?: ArtifactRef
  readonly commentId?: string
  readonly authToken?: string
  readonly sessionToken?: string
  readonly readOnly?: boolean
}

export interface EmbedFocusCommentPayload {
  readonly projectId: string
  readonly commentId: string
}

export interface EmbedCloseCheckPayload {
  readonly teardown?: boolean
}

export interface EmbedUnsavedStateSnapshot {
  readonly projectId: string | null
  readonly dirty: boolean
  readonly pendingStrokeCount: number
  readonly activeDraftId: string | null
  readonly commitLifecycle: StudioCommitLifecycle
}

export interface EmbedFrameShownPayload {
  readonly mode?: "study" | "workspace-shell"
  readonly projectId: string
  readonly volumeRef: ArtifactRef | null
  readonly segmentationRef: ArtifactRef | null
  readonly plane: MprPlane
  readonly sliceIndex: number
  readonly widthPx: number
  readonly heightPx: number
}

export interface EmbedRevisionCommittedPayload {
  readonly projectId: string
  readonly artifactRef: ArtifactRef
  readonly revision: number
  readonly previousRef?: ArtifactRef | null
  readonly draftId: string
  readonly operationId: string
  readonly commandId?: string
  readonly approvedHead: ArtifactRef | null
}

export interface EmbedCommentCreatedPayload {
  readonly projectId: string
  readonly commentId: string
  readonly intent: CommentIntent
  readonly targetVolume: ArtifactRef
  readonly targetSegmentation: ArtifactRef | null
  readonly anchorKind: string
  readonly createdAt: string
}

export interface EmbedCommentFocusedPayload {
  readonly projectId: string
  readonly commentId: string
  readonly targetPlane: MprPlane
  readonly targetSlice: number
  readonly targetVoxel: Vec3
}

export interface EmbedErrorPayload {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
  readonly commandType?: string
}

export type StudioEmbedOutboundType =
  | "ready"
  | "frameShown"
  | "viewState"
  | "operationResult"
  | "dirtyChanged"
  | "revisionCommitted"
  | "commentCreated"
  | "commentFocused"
  | "unsavedState"
  | "closeCheckResult"
  | "error"

export interface StudioEmbedOutboundEnvelope<T = unknown> {
  readonly protocol: typeof STUDIO_EMBED_PROTOCOL
  readonly protocolVersion: typeof STUDIO_EMBED_PROTOCOL_VERSION
  readonly sessionId: string
  readonly timestamp: string
  readonly type: StudioEmbedOutboundType
  readonly requestId?: string
  readonly payload: T
}

export type StudyOperation = (action: string) => Promise<Record<string, number> | null>
export interface StudioEmbedBridgeHandlers {
  readonly operate?: StudyOperation
  readonly view?: (sliceIndex?: number) => { sliceIndex: number; sliceCount: number } | null
  readonly onOpen: (
    payload: EmbedOpenPayload,
    ctx: { readonly sessionId: string; readonly requestId?: string },
  ) => Promise<void> | void
  readonly onFocusComment: (
    payload: EmbedFocusCommentPayload,
    ctx: { readonly sessionId: string; readonly requestId?: string },
  ) => Promise<void> | void
  readonly getUnsavedState: () => EmbedUnsavedStateSnapshot
  readonly onCloseTeardown?: () => void
}

export interface StudioEmbedBridgeOptions {
  readonly allowedParentOrigin: string
  readonly readOnly?: boolean
  readonly sessionId?: string
  readonly targetWindow?: Window
  readonly parentWindow?: MessageEventSource | null
  readonly handlers: StudioEmbedBridgeHandlers
}

export interface StudioEmbedBridgeStats {
  readonly sessionId: string
  readonly allowedParentOrigin: string
  readonly disposed: boolean
  readonly rejectedDisallowedOriginCount: number
  readonly rejectedWrongSourceCount: number
  readonly rejectedProtocolVersionCount: number
  readonly rejectedStaleSessionCount: number
  readonly acceptedCommandCount: number
}

const STRICT_ORIGIN_RE = /^https?:\/\/[^/\s?#]+$/i

/**
 * Validates an exact http(s) origin string.
 * Rejects wildcards ("*"), paths, query strings, fragments, and non-http(s) schemes.
 */
export function parseStrictEmbedOrigin(raw?: string | null): string | null {
  if (!raw || typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed === "*" || trimmed.includes("*")) return null
  if (!STRICT_ORIGIN_RE.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.origin !== trimmed ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return null
    }
    return parsed.origin
  } catch {
    return null
  }
}

export function parseEmbedArtifactRef(raw: unknown): ArtifactRef | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    const at = trimmed.lastIndexOf("@")
    if (at <= 0 || at === trimmed.length - 1) return null
    const id = trimmed.slice(0, at).trim()
    const revStr = trimmed.slice(at + 1).trim()
    if (!id || !/^\d+$/.test(revStr)) return null
    const revision = Number(revStr)
    if (!Number.isSafeInteger(revision) || revision < 1) return null
    return { id, revision }
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>
    if (
      typeof obj.id === "string" &&
      obj.id.trim().length > 0 &&
      typeof obj.revision === "number" &&
      Number.isInteger(obj.revision) &&
      obj.revision >= 1
    ) {
      return { id: obj.id.trim(), revision: obj.revision }
    }
  }
  return null
}

function extractBridgeError(
  err: unknown,
  fallbackCode: string,
  fallbackMessage: string,
): { readonly code: string; readonly message: string } {
  const code =
    err && typeof err === "object" && "code" in err && typeof err.code === "string"
      ? err.code
      : fallbackCode
  const message =
    err instanceof Error
      ? err.message
      : err && typeof err === "object" && "message" in err && typeof err.message === "string"
        ? err.message
        : fallbackMessage
  return { code, message }
}

function generateMountSessionId(): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 14)}`
  return `embed-sess-${rand}`
}

function resolveDefaultParentWindow(targetWin: Window): MessageEventSource | null {
  try {
    if (targetWin.parent && targetWin.parent !== targetWin) {
      return targetWin.parent
    }
  } catch {
    // Cross-origin access to parent reference itself is allowed in browsers,
    // while reading properties on it is not; fall through cleanly.
  }
  return null
}

/**
 * Full-editor `iframe` postMessage bridge (MS-63 AC2 & AC3, plan §11.3).
 *
 * Security invariants enforced on EVERY inbound and outbound message:
 * 1. Exact `allowedParentOrigin` match (NEVER `"*"`).
 * 2. Exact `event.source === parentWindow` match.
 * 3. Exact `protocolVersion === "1.0"` check.
 * 4. Strict per-mount `sessionId` binding (stale/previous-mount sessionIds are rejected).
 * 5. Zero listener leaks on `dispose()`, and zero late callbacks after unmount.
 */
export class StudioEmbedBridge {
  readonly sessionId: string
  readonly allowedParentOrigin: string
  private readonly targetWindow: Window
  private readonly parentWindow: MessageEventSource | null
  private readonly handlers: StudioEmbedBridgeHandlers
  private readOnly: boolean
  private disposed = false

  private rejectedDisallowedOriginCount = 0
  private rejectedWrongSourceCount = 0
  private rejectedProtocolVersionCount = 0
  private rejectedStaleSessionCount = 0
  private acceptedCommandCount = 0

  private lastDirtySignature: string | null = null
  private lastFrameSignature: string | null = null
  private pendingOpen: {
    readonly requestId: string
    readonly projectId: string
    readonly volumeId: string | null
  } | null = null

  private readonly boundOnMessage: (event: MessageEvent) => void

  constructor(options: StudioEmbedBridgeOptions) {
    const validOrigin = parseStrictEmbedOrigin(options.allowedParentOrigin)
    if (!validOrigin) {
      throw new Error(
        "StudioEmbedBridge requires an exact http(s) allowedParentOrigin (wildcards are forbidden).",
      )
    }
    this.allowedParentOrigin = validOrigin
    this.sessionId = options.sessionId?.trim() || generateMountSessionId()
    this.readOnly = Boolean(options.readOnly)
    this.targetWindow = options.targetWindow ?? window
    this.parentWindow =
      options.parentWindow !== undefined
        ? options.parentWindow
        : resolveDefaultParentWindow(this.targetWindow)
    this.handlers = options.handlers

    this.boundOnMessage = (event: MessageEvent) => {
      this.handleMessageEvent(event)
    }
    this.targetWindow.addEventListener("message", this.boundOnMessage)
  }

  isDisposed(): boolean {
    return this.disposed
  }

  setReadOnly(next: boolean): void {
    this.readOnly = Boolean(next)
  }

  getStats(): StudioEmbedBridgeStats {
    return {
      sessionId: this.sessionId,
      allowedParentOrigin: this.allowedParentOrigin,
      disposed: this.disposed,
      rejectedDisallowedOriginCount: this.rejectedDisallowedOriginCount,
      rejectedWrongSourceCount: this.rejectedWrongSourceCount,
      rejectedProtocolVersionCount: this.rejectedProtocolVersionCount,
      rejectedStaleSessionCount: this.rejectedStaleSessionCount,
      acceptedCommandCount: this.acceptedCommandCount,
    }
  }

  private postToParent<T>(
    type: StudioEmbedOutboundType,
    payload: T,
    requestId?: string,
  ): boolean {
    if (this.disposed || !this.parentWindow) return false
    const envelope: StudioEmbedOutboundEnvelope<T> = {
      protocol: STUDIO_EMBED_PROTOCOL,
      protocolVersion: STUDIO_EMBED_PROTOCOL_VERSION,
      sessionId: this.sessionId,
      timestamp: new Date().toISOString(),
      type,
      ...(requestId ? { requestId } : {}),
      payload,
    }
    try {
      const target = this.parentWindow as {
        postMessage?: (message: unknown, targetOrigin: string) => void
      }
      if (typeof target.postMessage !== "function") return false
      // Strictly target the validated allowedParentOrigin — NEVER "*"!
      target.postMessage(envelope, this.allowedParentOrigin)
      return true
    } catch {
      return false
    }
  }

  emitReady(): boolean {
    return this.postToParent("ready", {
      sessionId: this.sessionId,
      protocolVersion: STUDIO_EMBED_PROTOCOL_VERSION,
      capabilities: {
        open: true,
        focusComment: true,
        queryUnsavedState: true,
        view: Boolean(this.handlers.view),
        operate: Boolean(this.handlers.operate),
        closeCheck: true,
        readOnly: this.readOnly,
      },
    })
  }

  /**
   * Emits `frameShown` ONLY after actual medical pixels have been drawn on canvas.
   * Deduplicates identical consecutive frame notifications while always emitting
   * on first render, slice change, study switch, or revision switch.
   */
  emitFrameShown(payload: EmbedFrameShownPayload): boolean {
    if (this.disposed) return false
    const sig = [
      payload.mode ?? "study",
      payload.projectId,
      payload.volumeRef ? `${payload.volumeRef.id}@${payload.volumeRef.revision}` : "none",
      payload.segmentationRef
        ? `${payload.segmentationRef.id}@${payload.segmentationRef.revision}`
        : "none",
      payload.plane,
      payload.sliceIndex,
    ].join("|")
    if (sig === this.lastFrameSignature) return false
    this.lastFrameSignature = sig
    let openRequestId: string | undefined
    if (
      this.pendingOpen &&
      payload.projectId === this.pendingOpen.projectId &&
      (this.pendingOpen.volumeId === null ||
        payload.volumeRef?.id === this.pendingOpen.volumeId)
    ) {
      openRequestId = this.pendingOpen.requestId
      this.pendingOpen = null
    }
    return this.postToParent("frameShown", payload, openRequestId)
  }

  resetFrameSignature(): void {
    this.lastFrameSignature = null
  }

  emitDirtyChanged(snapshot: EmbedUnsavedStateSnapshot): boolean {
    if (this.disposed) return false
    const sig = [
      snapshot.projectId ?? "",
      snapshot.dirty ? "1" : "0",
      snapshot.pendingStrokeCount,
      snapshot.activeDraftId ?? "",
      snapshot.commitLifecycle,
    ].join("|")
    if (sig === this.lastDirtySignature) return false
    this.lastDirtySignature = sig
    return this.postToParent("dirtyChanged", snapshot)
  }

  emitRevisionCommitted(payload: EmbedRevisionCommittedPayload): boolean {
    if (this.disposed) return false
    return this.postToParent("revisionCommitted", payload)
  }

  emitCommentCreated(payload: EmbedCommentCreatedPayload): boolean {
    if (this.disposed) return false
    return this.postToParent("commentCreated", payload)
  }

  emitCommentFocused(
    payload: EmbedCommentFocusedPayload,
    requestId?: string,
  ): boolean {
    if (this.disposed) return false
    return this.postToParent("commentFocused", payload, requestId)
  }

  emitError(payload: EmbedErrorPayload, requestId?: string): boolean {
    if (this.disposed) return false
    if (
      payload.commandType === "open" &&
      this.pendingOpen &&
      (!requestId || requestId === this.pendingOpen.requestId)
    ) {
      this.pendingOpen = null
    }
    return this.postToParent(
      "error",
      {
        code: payload.code,
        message: sanitizePublicMessage(payload.message, `Embed error (${payload.code}).`),
        retryable: Boolean(payload.retryable),
        ...(payload.commandType ? { commandType: payload.commandType } : {}),
      },
      requestId,
    )
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.pendingOpen = null
    this.targetWindow.removeEventListener("message", this.boundOnMessage)
  }

  private handleMessageEvent(event: MessageEvent): void {
    if (this.disposed) return

    const raw = event.data
    if (!raw || typeof raw !== "object") return
    const data = raw as Record<string, unknown>
    if (data.protocol !== STUDIO_EMBED_PROTOCOL) return

    // 1. Exact source window check — silently drop untrusted windows (never reply!).
    if (!this.parentWindow || event.source !== this.parentWindow) {
      this.rejectedWrongSourceCount += 1
      return
    }

    // 2. Exact parent origin check — silently drop disallowed origins (never reply!).
    if (event.origin !== this.allowedParentOrigin) {
      this.rejectedDisallowedOriginCount += 1
      return
    }

    const requestId =
      typeof data.requestId === "string" && data.requestId.trim().length > 0
        ? data.requestId.trim()
        : undefined
    const commandType =
      typeof data.type === "string" ? data.type.trim() : undefined

    // 3. Strict protocolVersion check.
    if (data.protocolVersion !== STUDIO_EMBED_PROTOCOL_VERSION) {
      this.rejectedProtocolVersionCount += 1
      this.emitError(
        {
          code: "UNSUPPORTED_PROTOCOL_VERSION",
          message: `Unsupported embed protocolVersion "${sanitizePublicMessage(String(data.protocolVersion ?? ""), "unknown")}". Expected "${STUDIO_EMBED_PROTOCOL_VERSION}".`,
          retryable: false,
          commandType,
        },
        requestId,
      )
      return
    }

    // 4. Strict per-mount sessionId check (rejects stale/previous-mount sessionIds!).
    if (typeof data.sessionId !== "string" || data.sessionId !== this.sessionId) {
      this.rejectedStaleSessionCount += 1
      this.emitError(
        {
          code: "STALE_SESSION_ID",
          message:
            "Embed command rejected because sessionId does not match the active mount session.",
          retryable: false,
          commandType,
        },
        requestId,
      )
      return
    }

    // 5. Dispatch validated command.
    const payloadObj =
      data.payload && typeof data.payload === "object"
        ? (data.payload as Record<string, unknown>)
        : {}

    if (commandType === "view" && this.handlers.view) {
      const index = payloadObj.sliceIndex
      const valid = index === undefined || (typeof index === "number" && Number.isSafeInteger(index) && index >= 0)
      const view = valid ? this.handlers.view(index as number | undefined) : null
      if (!view) {
        this.emitError({ code: "INVALID_ARGUMENT", message: "No active view or invalid slice.", retryable: false, commandType }, requestId)
        return
      }
      this.acceptedCommandCount += 1
      this.postToParent("viewState", view, requestId)
      return
    }

    if (commandType === "operate" && this.handlers.operate) {
      const action = payloadObj.action
      if (typeof action !== "string" || !action.trim()) {
        this.emitError(
          {
            code: "INVALID_ARGUMENT",
            message: 'Embed command "operate" requires a non-empty string "action".',
            retryable: false,
            commandType,
          },
          requestId,
        )
        return
      }
      if (this.readOnly && (action === "volume" || action === "reconstruct")) {
        this.emitError(
          {
            code: "PERMISSION_DENIED",
            message: `Study operation "${action}" is disabled in read-only embed mode.`,
            retryable: false,
            commandType,
          },
          requestId,
        )
        return
      }
      if (this.handlers.getUnsavedState().dirty) {
        this.emitError(
          {
            code: "UNSAVED_CHANGES",
            message: "Save or discard unsaved changes before running study operations.",
            retryable: true,
            commandType,
          },
          requestId,
        )
        return
      }
      this.acceptedCommandCount += 1
      void Promise.resolve(this.handlers.operate(action)).then(
        (result) => {
          if (this.disposed) return
          if (result) {
            this.postToParent("operationResult", result, requestId)
          } else {
            this.emitError(
              {
                code: "INVALID_ARGUMENT",
                message: "Study operation unavailable.",
                retryable: false,
                commandType,
              },
              requestId,
            )
          }
        },
        (err) => {
          if (this.disposed) return
          const { code, message } = extractBridgeError(
            err,
            "INTERNAL_ERROR",
            "Study operation failed.",
          )
          this.emitError({ code, message, retryable: false, commandType }, requestId)
        },
      )
      return
    }

    if (commandType === "queryUnsavedState") {
      this.acceptedCommandCount += 1
      const snap = this.handlers.getUnsavedState()
      this.postToParent("unsavedState", snap, requestId)
      return
    }

    if (commandType === "closeCheck") {
      this.acceptedCommandCount += 1
      const snap = this.handlers.getUnsavedState()
      const canCloseImmediately = !snap.dirty
      this.postToParent(
        "closeCheckResult",
        {
          canCloseImmediately,
          ...snap,
        },
        requestId,
      )
      if (payloadObj.teardown === true && canCloseImmediately) {
        this.handlers.onCloseTeardown?.()
        this.dispose()
      }
      return
    }

    if (commandType === "open") {
      const projectId =
        typeof payloadObj.projectId === "string" ? payloadObj.projectId.trim() : ""
      if (!projectId) {
        this.emitError(
          {
            code: "INVALID_ARGUMENT",
            message: 'Embed command "open" requires a non-empty "projectId".',
            retryable: false,
            commandType: "open",
          },
          requestId,
        )
        return
      }

      let volumeRef: ArtifactRef | undefined
      if (payloadObj.volumeRef !== undefined && payloadObj.volumeRef !== null) {
        const parsedVol = parseEmbedArtifactRef(payloadObj.volumeRef)
        if (!parsedVol) {
          this.emitError(
            {
              code: "INVALID_ARGUMENT",
              message:
                'Embed command "open" received an invalid "volumeRef" (expected "{ id, revision }" or "id@rev").',
              retryable: false,
              commandType: "open",
            },
            requestId,
          )
          return
        }
        volumeRef = parsedVol
      }

      let segmentationRef: ArtifactRef | undefined
      if (
        payloadObj.segmentationRef !== undefined &&
        payloadObj.segmentationRef !== null
      ) {
        const parsedSeg = parseEmbedArtifactRef(payloadObj.segmentationRef)
        if (!parsedSeg) {
          this.emitError(
            {
              code: "INVALID_ARGUMENT",
              message:
                'Embed command "open" received an invalid "segmentationRef" (expected "{ id, revision }" or "id@rev").',
              retryable: false,
              commandType: "open",
            },
            requestId,
          )
          return
        }
        segmentationRef = parsedSeg
      }

      const files = payloadObj.importFiles
      if (files !== undefined && (
        this.readOnly || payloadObj.readOnly === true || !Array.isArray(files) || !files.length ||
        files.length > 10000 || typeof File === "undefined" ||
        !files.every(file => file instanceof File && file.size > 0) ||
        files.reduce((total, file) => total + file.size, 0) > 256 * 1024 * 1024
      )) {
        this.emitError({
          code: "INVALID_ARGUMENT",
          message: "Unable to prefill study import for this session.",
          retryable: false,
          commandType: "open",
        }, requestId)
        return
      }
      const openPayload: EmbedOpenPayload = {
        ...(Array.isArray(files) ? { importFiles: files } : {}),
        projectId,
        ...(typeof payloadObj.workspaceId === "string" && payloadObj.workspaceId.trim()
          ? { workspaceId: payloadObj.workspaceId.trim() }
          : {}),
        ...(volumeRef ? { volumeRef } : {}),
        ...(segmentationRef ? { segmentationRef } : {}),
        ...(typeof payloadObj.commentId === "string" && payloadObj.commentId.trim()
          ? { commentId: payloadObj.commentId.trim() }
          : {}),
        ...(typeof payloadObj.authToken === "string" && payloadObj.authToken.trim()
          ? { authToken: payloadObj.authToken.trim() }
          : {}),
        ...(typeof payloadObj.sessionToken === "string" && payloadObj.sessionToken.trim()
          ? { sessionToken: payloadObj.sessionToken.trim() }
          : {}),
        ...(typeof payloadObj.readOnly === "boolean"
          ? { readOnly: payloadObj.readOnly }
          : {}),
      }

      this.acceptedCommandCount += 1
      this.lastFrameSignature = null
      this.pendingOpen = requestId
        ? {
            requestId,
            projectId,
            volumeId: volumeRef?.id ?? null,
          }
        : null
      Promise.resolve(
        this.handlers.onOpen(openPayload, { sessionId: this.sessionId, requestId }),
      ).catch((err) => {
        if (this.disposed) return
        const { code, message } = extractBridgeError(
          err,
          "INTERNAL_ERROR",
          "Failed to open requested project/study.",
        )
        this.emitError(
          {
            code,
            message,
            retryable: false,
            commandType: "open",
          },
          requestId,
        )
      })
      return
    }

    if (commandType === "focusComment") {
      const projectId =
        typeof payloadObj.projectId === "string" ? payloadObj.projectId.trim() : ""
      const commentId =
        typeof payloadObj.commentId === "string" ? payloadObj.commentId.trim() : ""
      if (!projectId || !commentId) {
        this.emitError(
          {
            code: "INVALID_ARGUMENT",
            message:
              'Embed command "focusComment" requires non-empty "projectId" and "commentId".',
            retryable: false,
            commandType: "focusComment",
          },
          requestId,
        )
        return
      }
      this.acceptedCommandCount += 1
      Promise.resolve(
        this.handlers.onFocusComment(
          { projectId, commentId },
          { sessionId: this.sessionId, requestId },
        ),
      ).catch((err) => {
        if (this.disposed) return
        const { code, message } = extractBridgeError(
          err,
          "RESOURCE_NOT_FOUND",
          "Failed to locate requested spatial comment.",
        )
        this.emitError(
          {
            code,
            message,
            retryable: false,
            commandType: "focusComment",
          },
          requestId,
        )
      })
      return
    }

    this.emitError(
      {
        code: "UNSUPPORTED_COMMAND",
        message: `Unsupported embed command "${sanitizePublicMessage(commandType ?? "", "unknown")}".`,
        retryable: false,
        commandType,
      },
      requestId,
    )
  }
}
