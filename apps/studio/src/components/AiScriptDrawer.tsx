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
}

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
}: AiScriptDrawerProps) {
  const titleId = React.useId()
  const fetchFn = fetchImpl ?? globalThis.fetch
  const baseUrl = connection.baseUrl.replace(/\/+$/, "")

  const [paramValues, setParamValues] = React.useState<
    Record<string, Record<string, string>>
  >({})
  const [sourceByKey, setSourceByKey] = React.useState<Record<string, string>>(
    {},
  )
  const [openSourceKey, setOpenSourceKey] = React.useState<string | null>(null)
  const [activeJob, setActiveJob] = React.useState<AiScriptJobRecord | null>(
    null,
  )
  const [error, setError] = React.useState<string | null>(null)
  const logsRef = React.useRef<HTMLDivElement | null>(null)

  const buildHeaders = React.useCallback(
    (json = false) => buildStudioAuthHeaders(connection, json),
    [connection],
  )

  React.useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [open, onClose])

  React.useEffect(() => {
    if (
      !activeJob ||
      (activeJob.status !== "queued" && activeJob.status !== "running")
    ) {
      return
    }
    let cancelled = false
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const res = await fetchFn(
            `${baseUrl}/v1/cases/jobs/${encodeURIComponent(activeJob.jobId)}`,
            { headers: buildHeaders() },
          )
          if (!res.ok || cancelled) return
          const body = (await res.json()) as {
            ok?: boolean
            data?: AiScriptJobRecord
          }
          if (!body.ok || !body.data || cancelled) return
          setActiveJob(body.data)
          if (
            body.data.status === "succeeded" ||
            body.data.status === "failed" ||
            body.data.status === "cancelled"
          ) {
            window.clearInterval(timer)
            if (body.data.status === "succeeded") {
              await onWorkspaceMutated()
            }
          }
        } catch {
          // Transient poll failure; retry next tick
        }
      })()
    }, 650)

    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [
    activeJob?.jobId,
    activeJob?.status,
    baseUrl,
    buildHeaders,
    fetchFn,
    onWorkspaceMutated,
  ])

  React.useEffect(() => {
    if (logsRef.current) {
      logsRef.current.scrollTop = logsRef.current.scrollHeight
    }
  }, [activeJob?.logs.length])

  if (!open || !caseItem) return null

  const jobRunning =
    activeJob?.status === "queued" || activeJob?.status === "running"
  const completedProjectId =
    activeJob?.status === "succeeded" &&
    typeof activeJob.result?.projectId === "string"
      ? activeJob.result.projectId
      : null
  const completedVolumeId =
    activeJob?.status === "succeeded" &&
    typeof activeJob.result?.volumeId === "string"
      ? activeJob.result.volumeId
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

  const handleToggleSource = async (scriptId: string) => {
    const key = `${caseItem.id}:${scriptId}`
    if (openSourceKey === key) {
      setOpenSourceKey(null)
      return
    }
    setOpenSourceKey(key)
    if (sourceByKey[key]) return
    try {
      const res = await fetchFn(
        `${baseUrl}/v1/cases/directory/${encodeURIComponent(caseItem.id)}/scripts/${encodeURIComponent(scriptId)}/source`,
        { headers: buildHeaders() },
      )
      const body = (await res.json()) as {
        ok?: boolean
        data?: { source: string }
        error?: { message?: string }
      }
      setSourceByKey((prev) => ({
        ...prev,
        [key]:
          body.data?.source ??
          sanitizePublicMessage(
            body.error?.message ?? "",
            "无法读取脚本源码。",
          ),
      }))
    } catch (err) {
      setSourceByKey((prev) => ({
        ...prev,
        [key]: sanitizePublicMessage(
          err instanceof Error ? err.message : String(err),
          "读取脚本源码失败。",
        ),
      }))
    }
  }

  const handleRunScript = async (script: AiScriptItem) => {
    setError(null)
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
        },
      )
      const body = (await res.json()) as {
        ok?: boolean
        data?: AiScriptJobRecord
        error?: { message?: string }
      }
      if (!res.ok || !body.ok || !body.data) {
        throw new Error(
          body.error?.message || `启动脚本失败 (HTTP ${res.status})`,
        )
      }
      setActiveJob(body.data)
      if (body.data.status === "succeeded") {
        await onWorkspaceMutated()
      }
    } catch (err) {
      setError(
        sanitizePublicMessage(
          err instanceof Error ? err.message : String(err),
          "启动 uv 脚本失败。",
        ),
      )
    }
  }

  const handleCancelJob = async () => {
    if (!activeJob) return
    try {
      const res = await fetchFn(
        `${baseUrl}/v1/cases/jobs/${encodeURIComponent(activeJob.jobId)}/cancel`,
        { method: "POST", headers: buildHeaders() },
      )
      const body = (await res.json()) as {
        ok?: boolean
        data?: AiScriptJobRecord
      }
      if (body.ok && body.data) {
        setActiveJob(body.data)
      }
    } catch {
      // Ignore transient cancel failure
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
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="ai-script-drawer"
        className="flex h-full w-full max-w-2xl flex-col overflow-hidden overscroll-contain border-l border-border bg-background text-foreground shadow-2xl"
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
            <Alert variant="destructive">
              <AlertTitle>脚本执行失败</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-col gap-3">
            {caseItem.scripts.map((script) => {
              const srcKey = `${caseItem.id}:${script.id}`
              const isSrcOpen = openSourceKey === srcKey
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
                      disabled={readOnly || jobRunning}
                      data-testid={`ai-script-run-${script.id}`}
                      onClick={() => void handleRunScript(script)}
                    >
                      <PlayIcon data-icon="inline-start" />
                      运行 uv 脚本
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
                    <pre
                      data-testid={`ai-script-source-${script.id}`}
                      className="max-h-60 overflow-auto rounded-lg border border-medical-canvas-border bg-medical-canvas p-3 font-mono text-[11px] leading-relaxed text-medical-canvas-fg"
                    >
                      {sourceByKey[srcKey] ?? "正在读取脚本源码…"}
                    </pre>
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
                {activeJob ? (
                  <Badge
                    variant={
                      activeJob.status === "succeeded"
                        ? "default"
                        : activeJob.status === "failed"
                          ? "destructive"
                          : "secondary"
                    }
                    className="text-[11px]"
                  >
                    {activeJob.status} · {activeJob.progress}%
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
              {activeJob
                ? activeJob.logs.length > 0
                  ? activeJob.logs.join("\n") +
                    (activeJob.error
                      ? `\n\nERROR: ${sanitizePublicMessage(activeJob.error, "执行出错")}`
                      : "")
                  : sanitizePublicMessage(activeJob.message, "正在执行…")
                : "点击上方任意脚本的「运行 uv 脚本」后，执行进度与日志将在此按需显示。"}
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
