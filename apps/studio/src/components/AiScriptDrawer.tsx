import * as React from "react"
import {
  BoxIcon,
  Code2Icon,
  PlayIcon,
  SettingsIcon,
  SquareIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react"
import { sanitizePublicMessage } from "@medical-spatial/contracts"
import { isAbortError } from "@/lib/studio-core"
import type { StudioConnectionConfig } from "@/lib/studio-types"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

export interface AiScriptParamOption {
  readonly value: string
  readonly label: string
}

export interface AiScriptParamSpec {
  readonly name: string
  readonly label: string
  readonly type: "select" | "text"
  readonly default?: string
  readonly placeholder?: string
  readonly options?: readonly AiScriptParamOption[]
}

export interface AiScriptItem {
  readonly id: string
  readonly stage: string
  readonly label: string
  readonly description: string
  readonly scriptFile: string
  readonly cliPreview: string
  readonly params?: readonly AiScriptParamSpec[]
}

export interface AiScriptCaseItem {
  readonly id: string
  readonly title: string
  readonly organ: string
  readonly modality: string
  readonly source: string
  readonly summary: string
  readonly uvEnv: string
  readonly studyReady: boolean
  readonly studioProjectId: string | null
  readonly studioVolumeId: string | null
  readonly meshCount: number
  readonly scripts: readonly AiScriptItem[]
}

interface AiScriptJobRecord {
  readonly jobId: string
  readonly kind: "case-script" | "download-model"
  readonly caseId: string
  readonly scriptId: string
  readonly status: "queued" | "running" | "succeeded" | "failed" | "cancelled"
  readonly progress: number
  readonly phase: string
  readonly message: string
  readonly logs: readonly string[]
  readonly result: Record<string, unknown> | null
  readonly error: string | null
}

export interface AiScriptDrawerProps {
  readonly open: boolean
  readonly caseItem: AiScriptCaseItem | null
  readonly connection: StudioConnectionConfig
  readonly workspaceId: string
  readonly readOnly: boolean
  readonly fetchImpl?: typeof globalThis.fetch
  readonly onClose: () => void
  readonly onOpenAiModelsSettings: () => void
  readonly onOpenCaseStudy: (
    projectId: string,
    volumeId?: string | null,
  ) => Promise<void>
  readonly onWorkspaceMutated: () => Promise<void>
  readonly onScriptCompleted?: () => Promise<void> | void
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export function buildStudioAuthHeaders(
  connection: StudioConnectionConfig,
  json = false,
): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" }
  if (json) headers["Content-Type"] = "application/json"
  if (connection.sessionToken) {
    headers["X-MS-Session"] = connection.sessionToken
  } else if (connection.token) {
    headers["Authorization"] = `Bearer ${connection.token}`
  }
  return headers
}

export function AiScriptDrawer({
  open,
  caseItem,
  connection,
  workspaceId,
  readOnly,
  fetchImpl,
  onClose,
  onOpenAiModelsSettings,
  onOpenCaseStudy,
  onWorkspaceMutated,
  onScriptCompleted,
}: AiScriptDrawerProps) {
  const titleId = React.useId()
  const fetchFn: typeof globalThis.fetch = React.useMemo(
    () => fetchImpl ?? ((...args) => globalThis.fetch(...args)),
    [fetchImpl],
  )
  const baseUrl = connection.baseUrl.replace(/\/+$/, "")

  const workspaceScopeKey = `${workspaceId}::${baseUrl}::${connection.sessionToken ?? connection.token ?? ""}`
  const caseScopeKey = caseItem ? `${workspaceScopeKey}::${caseItem.id}` : ""

  const [paramValues, setParamValues] = React.useState<
    Record<string, Record<string, string>>
  >({})
  const [sourceByKey, setSourceByKey] = React.useState<Record<string, string>>(
    {},
  )
  const [sourceErrorByKey, setSourceErrorByKey] = React.useState<
    Record<string, string>
  >({})
  const [openSourceKey, setOpenSourceKey] = React.useState<string | null>(null)
  const [activeJob, setActiveJob] = React.useState<AiScriptJobRecord | null>(
    null,
  )
  const [isStartingScript, setIsStartingScript] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const logsRef = React.useRef<HTMLDivElement | null>(null)
  const drawerRef = React.useRef<HTMLDivElement | null>(null)
  const closeBtnRef = React.useRef<HTMLButtonElement | null>(null)
  const previousFocusRef = React.useRef<HTMLElement | null>(null)
  const requestAbortRef = React.useRef<AbortController | null>(null)
  const activeScopeRef = React.useRef<string>(caseScopeKey)
  const startingScriptRef = React.useRef(false)
  const onCloseRef = React.useRef(onClose)
  onCloseRef.current = onClose

  const buildHeaders = React.useCallback(
    (json = false) =>
      buildStudioAuthHeaders(
        {
          baseUrl,
          workspaceId,
          ...(connection.token ? { token: connection.token } : {}),
          ...(connection.sessionToken
            ? { sessionToken: connection.sessionToken }
            : {}),
        },
        json,
      ),
    [baseUrl, workspaceId, connection.token, connection.sessionToken],
  )

  // Clear source cache and params when workspace or auth scope changes
  React.useEffect(() => {
    setSourceByKey({})
    setSourceErrorByKey({})
    setParamValues({})
  }, [workspaceScopeKey])

  // Isolate job/error/source-panel state per case and abort in-flight requests on case switch or unmount
  React.useEffect(() => {
    activeScopeRef.current = caseScopeKey
    requestAbortRef.current?.abort()
    requestAbortRef.current = new AbortController()
    startingScriptRef.current = false
    setIsStartingScript(false)
    setActiveJob(null)
    setError(null)
    setOpenSourceKey(null)
    setSourceErrorByKey({})

    return () => {
      requestAbortRef.current?.abort()
    }
  }, [caseScopeKey])

  // Save opener focus, move focus into drawer, trap Tab/Shift+Tab, handle Escape, and restore focus on close
  React.useEffect(() => {
    if (!open || !caseItem) return
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null

    const focusTarget = closeBtnRef.current ?? drawerRef.current
    focusTarget?.focus({ preventScroll: true })

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        onCloseRef.current()
        return
      }
      if (event.key !== "Tab") return
      const container = drawerRef.current
      if (!container) return
      const focusables = Array.from(
        container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      )
      if (focusables.length === 0) {
        event.preventDefault()
        container.focus()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const current = document.activeElement as HTMLElement | null
      if (!current || !container.contains(current)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      } else if (event.shiftKey && current === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && current === last) {
        event.preventDefault()
        first.focus()
      }
    }

    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
      const prev = previousFocusRef.current
      previousFocusRef.current = null
      if (prev && prev.isConnected) {
        prev.focus({ preventScroll: true })
      }
    }
  }, [open, caseItem?.id])

  const notifyJobSucceeded = React.useCallback(async () => {
    await onWorkspaceMutated()
    await onScriptCompleted?.()
  }, [onScriptCompleted, onWorkspaceMutated])
  const notifyJobSucceededRef = React.useRef(notifyJobSucceeded)
  notifyJobSucceededRef.current = notifyJobSucceeded

  const jobForCurrentCase =
    caseItem && activeJob && activeJob.caseId === caseItem.id ? activeJob : null

  // Serialized polling strictly gated on drawer open + active case match; aborts immediately on close
  React.useEffect(() => {
    if (
      !open ||
      !caseItem ||
      !jobForCurrentCase ||
      (jobForCurrentCase.status !== "queued" &&
        jobForCurrentCase.status !== "running")
    ) {
      return
    }
    const controller = new AbortController()
    const capturedScope = caseScopeKey
    const jobId = jobForCurrentCase.jobId
    let timerId: number | null = null

    const pollOnce = async () => {
      try {
        const res = await fetchFn(
          `${baseUrl}/v1/cases/jobs/${encodeURIComponent(jobId)}`,
          { headers: buildHeaders(), signal: controller.signal },
        )
        if (controller.signal.aborted) return
        if (!res.ok) {
          // Stop polling on 4xx client/auth errors; retry transient 5xx responses
          if (res.status >= 400 && res.status < 500) return
        } else {
          const body = (await res.json()) as {
            ok?: boolean
            data?: AiScriptJobRecord
          }
          if (
            !body.ok ||
            !body.data ||
            controller.signal.aborted ||
            activeScopeRef.current !== capturedScope
          ) {
            return
          }
          setActiveJob(body.data)
          if (body.data.status === "succeeded") {
            await notifyJobSucceededRef.current()
            return
          }
          if (
            body.data.status === "failed" ||
            body.data.status === "cancelled"
          ) {
            return
          }
        }
      } catch (err) {
        if (controller.signal.aborted || isAbortError(err)) return
      }
      if (
        !controller.signal.aborted &&
        activeScopeRef.current === capturedScope
      ) {
        timerId = window.setTimeout(() => {
          void pollOnce()
        }, 650)
      }
    }

    timerId = window.setTimeout(() => {
      void pollOnce()
    }, 650)

    return () => {
      controller.abort()
      if (timerId !== null) window.clearTimeout(timerId)
    }
  }, [
    open,
    caseItem?.id,
    caseScopeKey,
    jobForCurrentCase?.jobId,
    jobForCurrentCase?.status,
    baseUrl,
    buildHeaders,
    fetchFn,
  ])

  React.useEffect(() => {
    if (logsRef.current) {
      logsRef.current.scrollTop = logsRef.current.scrollHeight
    }
  }, [jobForCurrentCase?.logs.length])

  if (!open || !caseItem) return null

  const jobRunning =
    jobForCurrentCase?.status === "queued" ||
    jobForCurrentCase?.status === "running"
  const completedProjectId =
    jobForCurrentCase?.status === "succeeded" &&
    typeof jobForCurrentCase.result?.projectId === "string"
      ? jobForCurrentCase.result.projectId
      : null
  const completedVolumeId =
    jobForCurrentCase?.status === "succeeded" &&
    typeof jobForCurrentCase.result?.volumeId === "string"
      ? jobForCurrentCase.result.volumeId
      : null

  const getParamValue = (
    caseId: string,
    scriptId: string,
    spec: AiScriptParamSpec,
  ): string => {
    const key = `${caseId}:${scriptId}`
    return paramValues[key]?.[spec.name] ?? spec.default ?? ""
  }

  const setParamValue = (
    caseId: string,
    scriptId: string,
    name: string,
    value: string,
  ) => {
    const key = `${caseId}:${scriptId}`
    setParamValues((prev) => ({
      ...prev,
      [key]: { ...(prev[key] ?? {}), [name]: value },
    }))
  }

  const fetchScriptSource = async (scriptId: string) => {
    const key = `${caseItem.id}:${scriptId}`
    const capturedScope = caseScopeKey
    const signal = requestAbortRef.current?.signal
    setSourceErrorByKey((prev) => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    try {
      const res = await fetchFn(
        `${baseUrl}/v1/cases/directory/${encodeURIComponent(caseItem.id)}/scripts/${encodeURIComponent(scriptId)}/source`,
        { headers: buildHeaders(), signal },
      )
      if (signal?.aborted || activeScopeRef.current !== capturedScope) return
      const body = (await res.json()) as {
        ok?: boolean
        data?: { source: string }
        error?: { message?: string }
      }
      if (signal?.aborted || activeScopeRef.current !== capturedScope) return
      if (!res.ok || !body.ok || typeof body.data?.source !== "string") {
        setSourceErrorByKey((prev) => ({
          ...prev,
          [key]: sanitizePublicMessage(
            body.error?.message ?? `HTTP ${res.status}`,
            "无法读取脚本源码。",
          ),
        }))
        return
      }
      setSourceByKey((prev) => ({
        ...prev,
        [key]: body.data!.source,
      }))
    } catch (err) {
      if (signal?.aborted || isAbortError(err) || activeScopeRef.current !== capturedScope) {
        return
      }
      setSourceErrorByKey((prev) => ({
        ...prev,
        [key]: sanitizePublicMessage(
          err instanceof Error ? err.message : String(err),
          "读取脚本源码失败。",
        ),
      }))
    }
  }

  const handleToggleSource = async (scriptId: string) => {
    const key = `${caseItem.id}:${scriptId}`
    if (openSourceKey === key) {
      setOpenSourceKey(null)
      return
    }
    setOpenSourceKey(key)
    if (sourceByKey[key]) return
    await fetchScriptSource(scriptId)
  }

  const handleRunScript = async (script: AiScriptItem) => {
    if (readOnly || jobRunning || startingScriptRef.current) return
    startingScriptRef.current = true
    setIsStartingScript(true)
    setError(null)
    const capturedScope = caseScopeKey
    const signal = requestAbortRef.current?.signal
    const params: Record<string, string> = {}
    for (const spec of script.params ?? []) {
      params[spec.name] = getParamValue(caseItem.id, script.id, spec)
    }
    try {
      const res = await fetchFn(
        `${baseUrl}/v1/cases/directory/${encodeURIComponent(caseItem.id)}/scripts/${encodeURIComponent(script.id)}/run`,
        {
          method: "POST",
          headers: buildHeaders(true),
          body: JSON.stringify({ workspaceId, params }),
          signal,
        },
      )
      if (signal?.aborted || activeScopeRef.current !== capturedScope) return
      const body = (await res.json()) as {
        ok?: boolean
        data?: AiScriptJobRecord
        error?: { message?: string }
      }
      if (signal?.aborted || activeScopeRef.current !== capturedScope) return
      if (!res.ok || !body.ok || !body.data) {
        throw new Error(
          body.error?.message || `启动脚本失败 (HTTP ${res.status})`,
        )
      }
      setActiveJob(body.data)
      if (body.data.status === "succeeded") {
        await notifyJobSucceeded()
      }
    } catch (err) {
      if (signal?.aborted || isAbortError(err) || activeScopeRef.current !== capturedScope) {
        return
      }
      setError(
        sanitizePublicMessage(
          err instanceof Error ? err.message : String(err),
          "启动 uv 脚本失败。",
        ),
      )
    } finally {
      if (activeScopeRef.current === capturedScope) {
        startingScriptRef.current = false
        setIsStartingScript(false)
      }
    }
  }

  const handleCancelJob = async () => {
    if (!jobForCurrentCase) return
    const capturedScope = caseScopeKey
    const signal = requestAbortRef.current?.signal
    setError(null)
    try {
      const res = await fetchFn(
        `${baseUrl}/v1/cases/jobs/${encodeURIComponent(jobForCurrentCase.jobId)}/cancel`,
        { method: "POST", headers: buildHeaders(), signal },
      )
      if (signal?.aborted || activeScopeRef.current !== capturedScope) return
      const body = (await res.json()) as {
        ok?: boolean
        data?: AiScriptJobRecord
        error?: { message?: string }
      }
      if (signal?.aborted || activeScopeRef.current !== capturedScope) return
      if (!res.ok || !body.ok || !body.data) {
        setError(
          sanitizePublicMessage(
            body.error?.message ?? `HTTP ${res.status}`,
            "停止脚本失败，请重试。",
          ),
        )
        return
      }
      setActiveJob(body.data)
    } catch (err) {
      if (signal?.aborted || isAbortError(err) || activeScopeRef.current !== capturedScope) {
        return
      }
      setError(
        sanitizePublicMessage(
          err instanceof Error ? err.message : String(err),
          "停止脚本失败，请重试。",
        ),
      )
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/35 backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
      data-slot="ai-script-drawer-backdrop"
    >
      <div
        ref={drawerRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="ai-script-drawer"
        className="flex h-full w-full max-w-2xl flex-col overflow-hidden overscroll-contain border-l border-border bg-background text-foreground shadow-2xl outline-none"
      >
        <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2
                id={titleId}
                className="truncate text-base font-semibold tracking-tight"
              >
                {caseItem.title}
              </h2>
              <Badge variant="outline" className="font-mono text-[11px]">
                {caseItem.uvEnv}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {caseItem.modality} · {caseItem.organ} · {caseItem.source}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="ai-script-drawer-settings-btn"
              onClick={() => {
                onClose()
                onOpenAiModelsSettings()
              }}
            >
              <SettingsIcon data-icon="inline-start" />
              AI 模型设置
            </Button>
            {caseItem.studyReady && caseItem.studioProjectId ? (
              <Button
                type="button"
                size="xs"
                onClick={() => {
                  onClose()
                  void onOpenCaseStudy(
                    caseItem.studioProjectId!,
                    caseItem.studioVolumeId,
                  )
                }}
              >
                <BoxIcon data-icon="inline-start" />
                进入阅片
              </Button>
            ) : null}
            <Button
              ref={closeBtnRef}
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="关闭脚本抽屉"
              data-testid="ai-script-drawer-close"
              onClick={onClose}
            >
              <XIcon />
            </Button>
          </div>
        </div>

        <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
          <p className="text-xs leading-relaxed text-muted-foreground">
            {caseItem.summary}
          </p>

          {error ? (
            <Alert variant="destructive" data-testid="ai-script-drawer-error">
              <AlertTitle>脚本执行异常</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-col gap-3">
            {caseItem.scripts.map((script) => {
              const srcKey = `${caseItem.id}:${script.id}`
              const isSrcOpen = openSourceKey === srcKey
              const srcError = sourceErrorByKey[srcKey]
              return (
                <div
                  key={script.id}
                  data-testid={`ai-script-card-${script.id}`}
                  className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-semibold">
                      {script.label}
                    </span>
                    <Badge variant="outline" className="font-mono text-[11px]">
                      {script.stage} · {script.scriptFile}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {script.description}
                  </p>
                  <div className="overflow-x-auto rounded-md bg-muted/60 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
                    {script.cliPreview}
                  </div>

                  {(script.params?.length ?? 0) > 0 ? (
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      {script.params!.map((spec) => (
                        <label
                          key={spec.name}
                          className="flex flex-col gap-1 text-xs"
                        >
                          <span className="text-muted-foreground">
                            {spec.label}
                          </span>
                          {spec.type === "select" ? (
                            <select
                              value={getParamValue(caseItem.id, script.id, spec)}
                              onChange={(e) =>
                                setParamValue(
                                  caseItem.id,
                                  script.id,
                                  spec.name,
                                  e.target.value,
                                )
                              }
                              className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                            >
                              {(spec.options ?? []).map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <Input
                              value={getParamValue(caseItem.id, script.id, spec)}
                              placeholder={spec.placeholder}
                              onChange={(e) =>
                                setParamValue(
                                  caseItem.id,
                                  script.id,
                                  spec.name,
                                  e.target.value,
                                )
                              }
                              className="h-8 text-xs"
                            />
                          )}
                        </label>
                      ))}
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <Button
                      type="button"
                      size="sm"
                      disabled={readOnly || jobRunning || isStartingScript}
                      data-agent-confirm={`确认运行本地 uv 研究脚本「${script.label}」`}
                      data-testid={`ai-script-run-${script.id}`}
                      onClick={() => void handleRunScript(script)}
                    >
                      <PlayIcon data-icon="inline-start" />
                      {isStartingScript ? "正在启动…" : "运行 uv 脚本"}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid={`ai-script-source-toggle-${script.id}`}
                      onClick={() => void handleToggleSource(script.id)}
                    >
                      <Code2Icon data-icon="inline-start" />
                      {isSrcOpen ? "收起源码" : "查看 Python 源码"}
                    </Button>
                  </div>

                  {isSrcOpen ? (
                    srcError ? (
                      <div
                        data-testid={`ai-script-source-error-${script.id}`}
                        className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
                      >
                        <span>{srcError}</span>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          data-testid={`ai-script-source-retry-${script.id}`}
                          onClick={() => void fetchScriptSource(script.id)}
                        >
                          重试读取
                        </Button>
                      </div>
                    ) : (
                      <pre
                        data-testid={`ai-script-source-${script.id}`}
                        className="max-h-60 overflow-auto rounded-lg border border-medical-canvas-border bg-medical-canvas p-3 font-mono text-[11px] leading-relaxed text-medical-canvas-fg"
                      >
                        {sourceByKey[srcKey] ?? "正在读取脚本源码…"}
                      </pre>
                    )
                  ) : null}
                </div>
              )
            })}
          </div>

          <section className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <TerminalIcon className="size-4 text-muted-foreground" />
                <span className="text-xs font-semibold">执行日志</span>
                {jobForCurrentCase ? (
                  <Badge
                    variant={
                      jobForCurrentCase.status === "succeeded"
                        ? "default"
                        : jobForCurrentCase.status === "failed"
                          ? "destructive"
                          : "secondary"
                    }
                    className="text-[11px]"
                  >
                    {jobForCurrentCase.status} · {jobForCurrentCase.progress}%
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-[11px]">
                    待运行
                  </Badge>
                )}
              </div>
              <div className="flex items-center gap-2">
                {jobRunning ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    data-testid="ai-script-cancel-btn"
                    onClick={() => void handleCancelJob()}
                  >
                    <SquareIcon data-icon="inline-start" />
                    停止
                  </Button>
                ) : null}
                {completedProjectId ? (
                  <Button
                    type="button"
                    size="xs"
                    onClick={() => {
                      onClose()
                      void onOpenCaseStudy(completedProjectId, completedVolumeId)
                    }}
                  >
                    在 Studio 中打开
                  </Button>
                ) : null}
              </div>
            </div>
            <div
              ref={logsRef}
              data-testid="ai-script-drawer-logs"
              className="h-44 overflow-y-auto rounded-lg border border-medical-canvas-border bg-medical-canvas p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-medical-canvas-fg"
            >
              {jobForCurrentCase
                ? jobForCurrentCase.logs.length > 0
                  ? jobForCurrentCase.logs.join("\n") +
                    (jobForCurrentCase.error
                      ? `\n\nERROR: ${sanitizePublicMessage(jobForCurrentCase.error, "执行出错")}`
                      : "")
                  : sanitizePublicMessage(
                      jobForCurrentCase.message,
                      "正在执行…",
                    )
                : "点击上方任意脚本的「运行 uv 脚本」后，执行进度与日志将在此按需显示。"}
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
