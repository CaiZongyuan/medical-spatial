import * as React from "react"
import { OPEN_ARTIFACT_HARNESS_NAME } from "@medical-spatial/contracts"
import {
  embedArtifact,
  type EmbedSavedState,
  type EmbeddedArtifact,
} from "@openartifactsai/harness-kit/embed"
import {
  AlertTriangleIcon,
  CheckIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  XIcon,
} from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  formatOpenArtifactTypeLabel,
  isTrustedEmbedUrl,
} from "@/lib/studio-open-artifact-api"
import { openArtifactTypeIcon } from "./OpenArtifactCard"

const WIDTH_STORAGE_KEY = "ms-studio-open-artifact-width"
const DEFAULT_WIDTH = 560
const MIN_WIDTH = 380
const MAX_WIDTH = 920

function loadFrameWidth(): number {
  try {
    const raw = window.localStorage.getItem(WIDTH_STORAGE_KEY)
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= MIN_WIDTH && parsed <= MAX_WIDTH) {
      return parsed
    }
  } catch {
    // ignore
  }
  return DEFAULT_WIDTH
}

function readHostColorScheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light"
  const root = document.documentElement
  if (root.classList.contains("dark") || root.dataset.theme === "dark") {
    return "dark"
  }
  return "light"
}

export interface OpenArtifactFrameProps {
  readonly artifactId: string
  readonly url: string
  readonly viewUrl: string
  readonly title: string
  readonly artifactType: string
  readonly embedOrigins: readonly string[]
  readonly agentName?: string
  readonly onClose: () => void
  readonly onRefreshUrl?: () => void
  readonly onNewSession?: (prompt: string) => void
  readonly onOpenSession?: (sessionId: string) => void
  readonly onCommentSent?: (text: string) => void
}

/**
 * ClinMesh-aligned embedded Open Artifacts Shell frame:
 * - Strict `embedOrigins` allowlist check before mounting iframe
 * - Official `@openartifactsai/harness-kit/embed` postMessage handshake
 * - Live light/dark theme sync with Studio
 * - Unsaved-changes guard before closing/refreshing
 * - Resizable left edge + two-way comment/Ask callbacks into Agent Sidebar
 */
export function OpenArtifactFrame({
  artifactId,
  viewUrl,
  title,
  artifactType,
  embedOrigins,
  agentName = "Medical Spatial Studio",
  onClose,
  onRefreshUrl,
  onNewSession,
  onOpenSession,
  onCommentSent,
}: OpenArtifactFrameProps): React.JSX.Element {
  const [width, setWidth] = React.useState<number>(() => loadFrameWidth())
  const iframeRef = React.useRef<HTMLIFrameElement | null>(null)
  const embeddedRef = React.useRef<EmbeddedArtifact | null>(null)
  const dragStartRef = React.useRef<{ x: number; width: number } | null>(null)

  const [shellReady, setShellReady] = React.useState(false)
  const [resolvedTitle, setResolvedTitle] = React.useState(title)
  const [resolvedType, setResolvedType] = React.useState(artifactType)
  const [savedState, setSavedState] = React.useState<EmbedSavedState | null>(null)
  const [pendingUnsavedAction, setPendingUnsavedAction] = React.useState<
    "close" | "refresh" | null
  >(null)
  const [frameError, setFrameError] = React.useState<string | null>(null)
  const [refreshNonce, setRefreshNonce] = React.useState(0)

  const trusted = isTrustedEmbedUrl(viewUrl, embedOrigins)
  const Icon = openArtifactTypeIcon(resolvedType)
  const typeLabel = formatOpenArtifactTypeLabel(resolvedType)

  const persistWidth = React.useCallback((next: number) => {
    const clamped = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(next)))
    setWidth(clamped)
    try {
      window.localStorage.setItem(WIDTH_STORAGE_KEY, String(clamped))
    } catch {
      // ignore
    }
  }, [])

  React.useEffect(() => {
    setResolvedTitle(title)
  }, [artifactId, title, viewUrl])

  React.useEffect(() => {
    setResolvedType(artifactType)
  }, [artifactId, artifactType, viewUrl])

  React.useEffect(() => {
    setPendingUnsavedAction(null)
    setFrameError(null)
    setShellReady(false)
    setSavedState(null)
  }, [artifactId, viewUrl])

  const executeRefresh = React.useCallback(() => {
    setFrameError(null)
    setShellReady(false)
    setSavedState(null)
    setPendingUnsavedAction(null)
    setRefreshNonce((n) => n + 1)
    onRefreshUrl?.()
  }, [onRefreshUrl])

  const requestRefresh = React.useCallback(() => {
    if (savedState?.leaveLosesWork && pendingUnsavedAction !== "refresh") {
      setPendingUnsavedAction("refresh")
      return
    }
    executeRefresh()
  }, [executeRefresh, pendingUnsavedAction, savedState?.leaveLosesWork])

  const requestClose = React.useCallback(() => {
    if (savedState?.leaveLosesWork && pendingUnsavedAction !== "close") {
      setPendingUnsavedAction("close")
      return
    }
    onClose()
  }, [onClose, pendingUnsavedAction, savedState?.leaveLosesWork])

  const callbacksRef = React.useRef({
    onCommentSent,
    onNewSession,
    onOpenSession,
    requestClose,
  })
  callbacksRef.current = {
    onCommentSent,
    onNewSession,
    onOpenSession,
    requestClose,
  }

  React.useEffect(() => {
    if (!trusted) return
    const iframe = iframeRef.current
    if (!iframe) return

    const view = embedArtifact(iframe, {
      url: viewUrl,
      harness: OPEN_ARTIFACT_HARNESS_NAME,
      agentName,
      toolbar: true,
      switcher: true,
      theme: { scheme: readHostColorScheme() },
      onReady: (info) => {
        setShellReady(true)
        if (info.title) setResolvedTitle(info.title)
        if (info.type) setResolvedType(info.type)
      },
      onSaved: (state) => {
        setSavedState(state)
        if (!state.leaveLosesWork) {
          setPendingUnsavedAction(null)
        }
      },
      onNewSession: ({ prompt }) => {
        if (prompt) callbacksRef.current.onNewSession?.(prompt)
      },
      onOpenSession: ({ session }) => {
        if (session) callbacksRef.current.onOpenSession?.(session)
      },
      onCommentSent: ({ text }) => {
        if (text) callbacksRef.current.onCommentSent?.(text)
      },
      onClose: () => {
        callbacksRef.current.requestClose()
      },
      onError: (err) => {
        setFrameError(err instanceof Error ? err.message : String(err))
      },
    })
    embeddedRef.current = view

    const observer = new MutationObserver(() => {
      view.setTheme({ scheme: readHostColorScheme() })
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme"],
    })

    return () => {
      observer.disconnect()
      view.destroy()
      embeddedRef.current = null
    }
  }, [agentName, artifactId, refreshNonce, trusted, viewUrl])

  return (
    <aside
      aria-label={`Open Artifacts：${resolvedTitle}`}
      data-testid="open-artifact-frame"
      data-open-artifact-id={artifactId}
      className="relative m-1.5 ml-0 flex shrink-0 overflow-hidden rounded-[14px] border border-border bg-card shadow-xs"
      style={{ width }}
    >
      {/* Resizable left edge */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整协作画布宽度（双击重置）"
        aria-valuemin={MIN_WIDTH}
        aria-valuemax={MAX_WIDTH}
        aria-valuenow={width}
        tabIndex={0}
        onDoubleClick={() => persistWidth(DEFAULT_WIDTH)}
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
          e.preventDefault()
          const step = e.shiftKey ? 32 : 12
          persistWidth(width + (e.key === "ArrowLeft" ? step : -step))
        }}
        onPointerDown={(e) => {
          dragStartRef.current = { x: e.clientX, width }
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          if (!dragStartRef.current) return
          const delta = dragStartRef.current.x - e.clientX
          persistWidth(dragStartRef.current.width + delta)
        }}
        onPointerUp={() => {
          dragStartRef.current = null
        }}
        onPointerCancel={() => {
          dragStartRef.current = null
        }}
        className="group relative z-10 w-2 shrink-0 cursor-col-resize select-none outline-none"
      >
        <div className="mx-auto h-full w-px bg-border transition-colors group-hover:bg-brand-clay/60" />
      </div>

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Header */}
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-selected-clay/70 text-warm-clay">
              <Icon aria-hidden="true" className="size-3.5" />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-xs font-semibold text-foreground">
                  {resolvedTitle}
                </span>
                <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-[9.5px]">
                  {typeLabel}
                </Badge>
              </div>
              <div className="flex items-center gap-1.5 text-[10.5px] text-muted-foreground">
                <span>Open Artifacts</span>
                {savedState?.leaveLosesWork ? (
                  <Badge variant="outline" className="h-4 px-1 text-[9.5px] text-amber-600">
                    未保存更改
                  </Badge>
                ) : shellReady ? (
                  <span className="inline-flex items-center gap-0.5 text-emerald-600 dark:text-emerald-400">
                    <CheckIcon aria-hidden="true" className="size-3" />
                    <span>已就绪</span>
                  </span>
                ) : trusted ? (
                  <span className="inline-flex items-center gap-0.5 text-muted-foreground">
                    <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" />
                    <span>正在加载…</span>
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            {onRefreshUrl ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="刷新编辑器连接"
                title="刷新编辑器连接"
                onClick={requestRefresh}
              >
                <RefreshCwIcon className="size-3.5" />
              </Button>
            ) : null}
            {trusted ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="在新标签页打开"
                title="在新标签页打开"
                data-testid="open-artifact-open-external-btn"
                onClick={() => window.open(viewUrl, "_blank", "noopener,noreferrer")}
              >
                <ExternalLinkIcon className="size-3.5" />
              </Button>
            ) : null}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="关闭 Open Artifacts 面板"
              title="关闭面板"
              data-testid="open-artifact-close-btn"
              onClick={requestClose}
            >
              <XIcon className="size-3.5" />
            </Button>
          </div>
        </div>

        {/* Unsaved confirmation bar */}
        {pendingUnsavedAction !== null ? (
          <div className="flex items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs">
            <span className="flex items-center gap-1.5 text-foreground">
              <AlertTriangleIcon className="size-3.5 text-amber-500" />
              <span>
                {pendingUnsavedAction === "refresh"
                  ? "存在未保存更改，确认刷新编辑器？"
                  : "存在未保存更改，确认关闭编辑面板？"}
              </span>
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setPendingUnsavedAction(null)}
              >
                继续编辑
              </Button>
              <Button
                type="button"
                size="xs"
                variant="destructive"
                onClick={pendingUnsavedAction === "refresh" ? executeRefresh : onClose}
              >
                {pendingUnsavedAction === "refresh" ? "仍然刷新" : "仍然关闭"}
              </Button>
            </div>
          </div>
        ) : null}

        {frameError ? (
          <div className="border-b border-border px-3 py-2">
            <Alert variant="destructive">
              <AlertTriangleIcon className="size-4" />
              <AlertDescription className="text-xs">{frameError}</AlertDescription>
            </Alert>
          </div>
        ) : null}

        <div className="relative min-h-0 flex-1 bg-background">
          {!trusted ? (
            <div className="flex h-full items-center justify-center p-6">
              <Alert
                variant="destructive"
                data-testid="open-artifact-untrusted-alert"
                className="max-w-md"
              >
                <ShieldAlertIcon className="size-4" />
                <AlertTitle>已阻止加载未授权的页面地址</AlertTitle>
                <AlertDescription className="mt-1 flex flex-col gap-2 text-xs">
                  <p>
                    该作品视图地址不在 Open Artifacts 守护进程声明的受信任来源范围内，已拒绝加载。
                  </p>
                  <code className="break-all rounded bg-muted px-1.5 py-1 text-[11px]">
                    {viewUrl}
                  </code>
                  {onRefreshUrl ? (
                    <div>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={executeRefresh}
                      >
                        重新获取编辑地址
                      </Button>
                    </div>
                  ) : null}
                </AlertDescription>
              </Alert>
            </div>
          ) : (
            <iframe
              key={`${artifactId}:${refreshNonce}`}
              ref={iframeRef}
              title={resolvedTitle}
              data-testid="open-artifact-iframe"
              referrerPolicy="no-referrer"
              className="size-full border-0 bg-background"
            />
          )}
        </div>
      </div>
    </aside>
  )
}
