import * as React from "react"
import {
  BoxIcon,
  CheckCircle2Icon,
  Code2Icon,
  CpuIcon,
  DownloadIcon,
  ExternalLinkIcon,
  PlayIcon,
  RefreshCwIcon,
  SquareIcon,
  TerminalIcon,
} from "lucide-react"
import type { StudioConnectionConfig } from "@/lib/studio-types"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"

interface CaseScriptParamOption {
  readonly value: string
  readonly label: string
}

interface CaseScriptParamSpec {
  readonly name: string
  readonly label: string
  readonly type: "select" | "text"
  readonly default?: string
  readonly placeholder?: string
  readonly options?: readonly CaseScriptParamOption[]
}

interface CaseScriptItem {
  readonly id: string
  readonly stage: string
  readonly label: string
  readonly description: string
  readonly scriptFile: string
  readonly cliPreview: string
  readonly params?: readonly CaseScriptParamSpec[]
}

interface CaseDirectoryItem {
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
  readonly scripts: readonly CaseScriptItem[]
}

interface CaseScriptJob {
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

interface ModelStatusItem {
  readonly id: string
  readonly category?: string
  readonly organLabel?: string
  readonly modality?: string
  readonly label: string
  readonly taskId: number
  readonly description: string
  readonly weightsReady: boolean
  readonly runtimeReady: boolean
}

interface ModelsResponseData {
  readonly config: {
    backend: string
    task: string
    device: string
    modelEndpoint: string
    atlasDirConfigured?: boolean
    weightsDirConfigured?: boolean
  }
  readonly runtime: {
    readonly torchInstalled: boolean
    readonly totalsegmentatorInstalled: boolean
    readonly cudaAvailable?: boolean
    readonly gpuName?: string | null
    readonly installAiHint: string
  }
  readonly backends?: ReadonlyArray<{
    readonly id: string
    readonly label: string
  }>
  readonly models: readonly ModelStatusItem[]
}

export interface CaseDirectoryViewProps {
  readonly connection: StudioConnectionConfig
  readonly workspaceId: string
  readonly readOnly: boolean
  readonly fetchImpl?: typeof globalThis.fetch
  readonly onOpenCaseStudy: (projectId: string, volumeId?: string | null) => Promise<void>
  readonly onWorkspaceMutated: () => Promise<void>
}

export function CaseDirectoryView({
  connection,
  workspaceId,
  readOnly,
  fetchImpl,
  onOpenCaseStudy,
  onWorkspaceMutated,
}: CaseDirectoryViewProps) {
  const fetchFn = fetchImpl ?? globalThis.fetch
  const baseUrl = connection.baseUrl.replace(/\/+$/, "")

  const [tab, setTab] = React.useState<"cases" | "models">("cases")
  const [enabled, setEnabled] = React.useState<boolean>(true)
  const [cases, setCases] = React.useState<CaseDirectoryItem[]>([])
  const [selectedCaseId, setSelectedCaseId] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)

  const [paramValues, setParamValues] = React.useState<Record<string, Record<string, string>>>({})
  const [sourceByKey, setSourceByKey] = React.useState<Record<string, string>>({})
  const [openSourceKey, setOpenSourceKey] = React.useState<string | null>(null)

  const [activeJob, setActiveJob] = React.useState<CaseScriptJob | null>(null)
  const [modelsData, setModelsData] = React.useState<ModelsResponseData | null>(null)
  const [modelDraft, setModelDraft] = React.useState<ModelsResponseData["config"] | null>(null)
  const [savingModelCfg, setSavingModelCfg] = React.useState(false)
  const [cfgSavedNote, setCfgSavedNote] = React.useState<string | null>(null)

  const terminalRef = React.useRef<HTMLDivElement | null>(null)

  const buildHeaders = React.useCallback(
    (json = false): Record<string, string> => {
      const headers: Record<string, string> = { Accept: "application/json" }
      if (json) headers["Content-Type"] = "application/json"
      if (connection.sessionToken) {
        headers["X-MS-Session"] = connection.sessionToken
      } else if (connection.token) {
        headers["Authorization"] = `Bearer ${connection.token}`
      }
      return headers
    },
    [connection.sessionToken, connection.token],
  )

  const loadDirectory = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""
      const res = await fetchFn(`${baseUrl}/v1/cases/directory${qs}`, {
        headers: buildHeaders(),
      })
      const body = (await res.json()) as {
        ok?: boolean
        data?: { enabled: boolean; cases: CaseDirectoryItem[] }
        error?: { message?: string }
      }
      if (!res.ok || !body.ok || !body.data) {
        throw new Error(body.error?.message || `HTTP ${res.status}`)
      }
      setEnabled(body.data.enabled)
      setCases(body.data.cases)
      setSelectedCaseId((prev) =>
        prev && body.data!.cases.some((c) => c.id === prev)
          ? prev
          : (body.data!.cases[0]?.id ?? null),
      )

      if (body.data.enabled) {
        const modRes = await fetchFn(`${baseUrl}/v1/cases/models`, {
          headers: buildHeaders(),
        })
        if (modRes.ok) {
          const modBody = (await modRes.json()) as { ok?: boolean; data?: ModelsResponseData }
          if (modBody.ok && modBody.data) {
            setModelsData(modBody.data)
            setModelDraft(modBody.data.config)
          }
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [baseUrl, buildHeaders, fetchFn, workspaceId])

  React.useEffect(() => {
    void loadDirectory()
  }, [loadDirectory])

  // Poll active uv job until terminal state
  React.useEffect(() => {
    if (!activeJob || (activeJob.status !== "queued" && activeJob.status !== "running")) {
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
          const body = (await res.json()) as { ok?: boolean; data?: CaseScriptJob }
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
              await loadDirectory()
            }
          }
        } catch {
          // transient poll failure; retry next tick
        }
      })()
    }, 650)

    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [activeJob?.jobId, activeJob?.status, baseUrl, buildHeaders, fetchFn, loadDirectory, onWorkspaceMutated])

  React.useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.scrollTop = terminalRef.current.scrollHeight
    }
  }, [activeJob?.logs.length])

  const selectedCase = cases.find((c) => c.id === selectedCaseId) ?? null

  const getParamValue = (caseId: string, scriptId: string, spec: CaseScriptParamSpec): string => {
    const key = `${caseId}:${scriptId}`
    return paramValues[key]?.[spec.name] ?? spec.default ?? ""
  }

  const setParamValue = (caseId: string, scriptId: string, name: string, value: string) => {
    const key = `${caseId}:${scriptId}`
    setParamValues((prev) => ({
      ...prev,
      [key]: { ...(prev[key] ?? {}), [name]: value },
    }))
  }

  const handleToggleSource = async (caseId: string, scriptId: string) => {
    const key = `${caseId}:${scriptId}`
    if (openSourceKey === key) {
      setOpenSourceKey(null)
      return
    }
    setOpenSourceKey(key)
    if (sourceByKey[key]) return
    try {
      const res = await fetchFn(
        `${baseUrl}/v1/cases/directory/${encodeURIComponent(caseId)}/scripts/${encodeURIComponent(scriptId)}/source`,
        { headers: buildHeaders() },
      )
      const body = (await res.json()) as {
        ok?: boolean
        data?: { source: string }
        error?: { message?: string }
      }
      setSourceByKey((prev) => ({
        ...prev,
        [key]: body.data?.source ?? body.error?.message ?? "无法读取脚本源码",
      }))
    } catch (err) {
      setSourceByKey((prev) => ({
        ...prev,
        [key]: err instanceof Error ? err.message : String(err),
      }))
    }
  }

  const handleRunScript = async (caseItem: CaseDirectoryItem, script: CaseScriptItem) => {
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
        data?: CaseScriptJob
        error?: { message?: string }
      }
      if (!res.ok || !body.ok || !body.data) {
        throw new Error(body.error?.message || `启动脚本失败 (HTTP ${res.status})`)
      }
      setActiveJob(body.data)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCancelJob = async () => {
    if (!activeJob) return
    try {
      const res = await fetchFn(
        `${baseUrl}/v1/cases/jobs/${encodeURIComponent(activeJob.jobId)}/cancel`,
        { method: "POST", headers: buildHeaders() },
      )
      const body = (await res.json()) as { ok?: boolean; data?: CaseScriptJob }
      if (body.ok && body.data) setActiveJob(body.data)
    } catch {
      // ignore
    }
  }

  const handleSaveModelConfig = async () => {
    if (!modelDraft) return
    setSavingModelCfg(true)
    setCfgSavedNote(null)
    try {
      const res = await fetchFn(`${baseUrl}/v1/cases/models/config`, {
        method: "POST",
        headers: buildHeaders(true),
        body: JSON.stringify(modelDraft),
      })
      const body = (await res.json()) as { ok?: boolean; data?: ModelsResponseData }
      if (res.ok && body.ok && body.data) {
        setModelsData(body.data)
        setModelDraft(body.data.config)
        setCfgSavedNote("配置已保存，下一次运行 AI 脚本立即生效。")
      }
    } finally {
      setSavingModelCfg(false)
    }
  }

  const handleInstallRuntime = async () => {
    setError(null)
    try {
      const res = await fetchFn(`${baseUrl}/v1/cases/models/install-runtime`, {
        method: "POST",
        headers: buildHeaders(),
      })
      const body = (await res.json()) as {
        ok?: boolean
        data?: CaseScriptJob
        error?: { message?: string }
      }
      if (!res.ok || !body.ok || !body.data) {
        throw new Error(body.error?.message || `触发环境安装失败 (HTTP ${res.status})`)
      }
      setActiveJob(body.data)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleDownloadModel = async (modelId: string) => {
    setError(null)
    try {
      const res = await fetchFn(`${baseUrl}/v1/cases/models/download`, {
        method: "POST",
        headers: buildHeaders(true),
        body: JSON.stringify({ modelId }),
      })
      const body = (await res.json()) as {
        ok?: boolean
        data?: CaseScriptJob
        error?: { message?: string }
      }
      if (!res.ok || !body.ok || !body.data) {
        throw new Error(body.error?.message || `触发下载失败 (HTTP ${res.status})`)
      }
      setActiveJob(body.data)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const jobRunning = activeJob?.status === "queued" || activeJob?.status === "running"
  const completedProjectId =
    activeJob?.status === "succeeded" && typeof activeJob.result?.projectId === "string"
      ? activeJob.result.projectId
      : null
  const completedVolumeId =
    activeJob?.status === "succeeded" && typeof activeJob.result?.volumeId === "string"
      ? activeJob.result.volumeId
      : null

  return (
    <div
      className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-6 py-6"
      data-testid="case-directory-view"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            案例目录与按需 uv 脚本
          </h1>
          <p className="text-xs text-muted-foreground">
            每个案例保持独立的 uv Python 环境，点击运行即可实时下载数据、调用 AI 病灶预测、重建 VTK 3D 并直接写入当前 Studio 工作空间。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant={tab === "cases" ? "default" : "outline"}
            size="sm"
            onClick={() => setTab("cases")}
          >
            <TerminalIcon className="size-3.5" data-icon="inline-start" />
            案例与脚本 ({cases.length})
          </Button>
          <Button
            type="button"
            variant={tab === "models" ? "default" : "outline"}
            size="sm"
            onClick={() => setTab("models")}
          >
            <CpuIcon className="size-3.5" data-icon="inline-start" />
            AI 模型配置与权重
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void loadDirectory()}
            disabled={loading}
          >
            <RefreshCwIcon className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
          </Button>
        </div>
      </div>

      {error ? (
        <Alert variant="destructive">
          <AlertTitle>操作失败</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {!loading && !enabled ? (
        <Alert>
          <AlertTitle>当前服务未启用本地案例脚本目录</AlertTitle>
          <AlertDescription>
            使用 <code className="font-mono text-xs">pnpm start</code> 启动本地工作台，或在启动 Core 服务时配置 <code className="font-mono text-xs">caseRoots</code> 即可启用。
          </AlertDescription>
        </Alert>
      ) : null}

      {enabled && tab === "cases" ? (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[320px_1fr]">
          {/* Left: Case Cards */}
          <div className="flex flex-col gap-2.5">
            {cases.map((item) => {
              const selected = item.id === selectedCaseId
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`case-card-${item.id}`}
                  onClick={() => setSelectedCaseId(item.id)}
                  className={`flex flex-col gap-1.5 rounded-xl border p-3.5 text-left transition-colors ${
                    selected
                      ? "border-warm-clay bg-accent/60 shadow-xs"
                      : "border-border bg-card hover:bg-muted/40"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-sm font-semibold leading-snug">
                      {item.title}
                    </span>
                    <Badge
                      variant={item.studyReady ? "default" : "outline"}
                      className="shrink-0 text-[10px]"
                    >
                      {item.studyReady ? "已就绪" : "待运行"}
                    </Badge>
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {item.organ}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px] text-muted-foreground">
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
                      {item.uvEnv}
                    </span>
                    <span>{item.scripts.length} 个脚本</span>
                    {item.meshCount > 0 ? (
                      <span className="text-foreground">· {item.meshCount} 个 3D 表面</span>
                    ) : null}
                  </div>
                </button>
              )
            })}
          </div>

          {/* Right: Selected Case Scripts + Live uv Terminal */}
          <div className="flex min-w-0 flex-col gap-4">
            {selectedCase ? (
              <Card>
                <CardHeader className="pb-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <CardTitle className="text-lg">{selectedCase.title}</CardTitle>
                      <CardDescription className="mt-1">
                        {selectedCase.summary}
                      </CardDescription>
                      <div className="mt-2 flex flex-wrap gap-2 text-xs text-muted-foreground">
                        <span>模态: {selectedCase.modality}</span>
                        <span>·</span>
                        <span>来源: {selectedCase.source}</span>
                      </div>
                    </div>
                    {selectedCase.studyReady && selectedCase.studioProjectId ? (
                      <Button
                        type="button"
                        data-testid={`open-case-study-${selectedCase.id}`}
                        onClick={() =>
                          void onOpenCaseStudy(
                            selectedCase.studioProjectId!,
                            selectedCase.studioVolumeId,
                          )
                        }
                      >
                        <BoxIcon className="size-4" data-icon="inline-start" />
                        进入阅片与 3D
                      </Button>
                    ) : null}
                  </div>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  {selectedCase.scripts.map((script) => {
                    const srcKey = `${selectedCase.id}:${script.id}`
                    const isSrcOpen = openSourceKey === srcKey
                    return (
                      <div
                        key={script.id}
                        data-testid={`case-script-${selectedCase.id}-${script.id}`}
                        className="rounded-lg border border-border bg-muted/20 p-3.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-sm font-semibold">{script.label}</span>
                          <Badge variant="outline" className="font-mono text-[11px]">
                            {script.stage} · {script.scriptFile}
                          </Badge>
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {script.description}
                        </p>
                        <div className="mt-2 overflow-x-auto rounded bg-muted/60 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
                          {script.cliPreview}
                        </div>

                        {(script.params?.length ?? 0) > 0 ? (
                          <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                            {script.params!.map((spec) => (
                              <label key={spec.name} className="flex flex-col gap-1 text-xs">
                                <span className="text-muted-foreground">{spec.label}</span>
                                {spec.type === "select" ? (
                                  <select
                                    value={getParamValue(selectedCase.id, script.id, spec)}
                                    onChange={(e) =>
                                      setParamValue(
                                        selectedCase.id,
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
                                    value={getParamValue(selectedCase.id, script.id, spec)}
                                    placeholder={spec.placeholder}
                                    onChange={(e) =>
                                      setParamValue(
                                        selectedCase.id,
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

                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            size="sm"
                            disabled={readOnly || jobRunning}
                            onClick={() => void handleRunScript(selectedCase, script)}
                          >
                            <PlayIcon className="size-3.5" data-icon="inline-start" />
                            运行 uv 脚本
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => void handleToggleSource(selectedCase.id, script.id)}
                          >
                            <Code2Icon className="size-3.5" data-icon="inline-start" />
                            {isSrcOpen ? "收起源码" : "查看 Python 源码"}
                          </Button>
                        </div>

                        {isSrcOpen ? (
                          <pre className="mt-3 max-h-64 overflow-auto rounded-md border border-border bg-zinc-950 p-3 font-mono text-[11px] leading-relaxed text-zinc-100">
                            {sourceByKey[srcKey] ?? "加载中…"}
                          </pre>
                        ) : null}
                      </div>
                    )
                  })}
                </CardContent>
              </Card>
            ) : null}

            {/* Live uv Execution Terminal */}
            <Card>
              <CardHeader className="pb-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <TerminalIcon className="size-4 text-muted-foreground" />
                    <CardTitle className="text-sm">实时 uv 脚本输出</CardTitle>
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
                        {activeJob.status} · {activeJob.progress}% · {activeJob.phase}
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="text-[11px]">
                        空闲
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
                        <SquareIcon className="size-3" data-icon="inline-start" />
                        停止脚本
                      </Button>
                    ) : null}
                    {completedProjectId ? (
                      <Button
                        type="button"
                        size="xs"
                        onClick={() =>
                          void onOpenCaseStudy(completedProjectId, completedVolumeId)
                        }
                      >
                        <ExternalLinkIcon className="size-3" data-icon="inline-start" />
                        在 Studio 中打开此病例
                      </Button>
                    ) : null}
                  </div>
                </div>
              </CardHeader>
              <CardContent>
                <div
                  ref={terminalRef}
                  data-testid="case-script-terminal"
                  className="h-44 overflow-y-auto rounded-lg border border-border bg-zinc-950 p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-emerald-300"
                >
                  {activeJob
                    ? activeJob.logs.length > 0
                      ? activeJob.logs.join("\n") +
                        (activeJob.error ? `\n\nERROR: ${activeJob.error}` : "")
                      : activeJob.message
                    : "选择左侧任意案例并点击「运行 uv 脚本」，将按需启动该案例独立的 uv 环境并实时流式展示下载、预测与 VTK 3D 重建日志…"}
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      ) : null}

      {enabled && tab === "models" && modelsData && modelDraft ? (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">AI 推理后端配置（实时生效）</CardTitle>
              <CardDescription>
                内置深度学习推理引擎：
                {modelsData.runtime.totalsegmentatorInstalled ? "已就绪" : "未安装"}
                {modelsData.runtime.gpuName ? ` · GPU：${modelsData.runtime.gpuName}` : ""}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {!modelsData.runtime.totalsegmentatorInstalled ? (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 text-xs">
                  <span className="text-amber-950 dark:text-amber-200">
                    尚未安装内置 uv 深度学习推理依赖
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    disabled={readOnly || jobRunning}
                    onClick={() => void handleInstallRuntime()}
                  >
                    <DownloadIcon className="mr-1 size-3" />
                    一键安装 AI 环境
                  </Button>
                </div>
              ) : null}
              <label className="flex flex-col gap-1 text-xs">
                <span className="text-muted-foreground">默认推理后端</span>
                <select
                  value={modelDraft.backend}
                  onChange={(e) =>
                    setModelDraft({ ...modelDraft, backend: e.target.value })
                  }
                  className="h-9 rounded-md border border-input bg-background px-2.5 text-sm"
                >
                  {(
                    modelsData.backends ?? [
                      { id: "totalsegmentator", label: "本机深度学习引擎 (GPU/CPU)" },
                      { id: "http", label: "远程 HTTP 推理服务" },
                      { id: "heuristic-smoke", label: "快速烟测引擎 (零 GPU)" },
                    ]
                  ).map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1 text-xs">
                <span className="text-muted-foreground">默认预测模型</span>
                <select
                  value={modelDraft.task}
                  onChange={(e) =>
                    setModelDraft({ ...modelDraft, task: e.target.value })
                  }
                  className="h-9 rounded-md border border-input bg-background px-2.5 text-sm"
                >
                  {modelsData.models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1 text-xs">
                <span className="text-muted-foreground">计算设备</span>
                <select
                  value={modelDraft.device}
                  onChange={(e) =>
                    setModelDraft({ ...modelDraft, device: e.target.value })
                  }
                  className="h-9 rounded-md border border-input bg-background px-2.5 text-sm"
                >
                  <option value="auto">auto (优先 CUDA GPU)</option>
                  <option value="gpu">gpu (CUDA)</option>
                  <option value="cpu">cpu</option>
                </select>
              </label>

              <label className="flex flex-col gap-1 text-xs">
                <span className="text-muted-foreground">远程 HTTP 模型地址（backend=http 时使用）</span>
                <Input
                  value={modelDraft.modelEndpoint}
                  placeholder="http://127.0.0.1:43210"
                  onChange={(e) =>
                    setModelDraft({ ...modelDraft, modelEndpoint: e.target.value })
                  }
                />
              </label>

              <Button
                type="button"
                disabled={readOnly || savingModelCfg}
                onClick={() => void handleSaveModelConfig()}
              >
                保存模型配置
              </Button>
              {cfgSavedNote ? (
                <p className="text-xs text-emerald-600 dark:text-emerald-400">
                  {cfgSavedNote}
                </p>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">本地分割模型与权重状态（可按需实时下载）</CardTitle>
              <CardDescription>
                点击下载会通过独立 uv 脚本拉取对应 nnU-Net 权重到本地缓存。
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {modelsData.models.map((m) => (
                <div
                  key={m.id}
                  className="flex flex-col gap-2 rounded-lg border border-border p-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-medium">{m.label}</span>
                      {m.organLabel ? (
                        <Badge variant="secondary" className="text-[10px]">
                          {m.organLabel}
                        </Badge>
                      ) : null}
                    </div>
                    <Badge variant={m.weightsReady ? "default" : "outline"}>
                      {m.weightsReady ? (
                        <>
                          <CheckCircle2Icon className="mr-1 size-3" />
                          权重已就绪
                        </>
                      ) : (
                        "待下载"
                      )}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">{m.description}</p>
                  <div>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={readOnly || jobRunning}
                      onClick={() => void handleDownloadModel(m.id)}
                    >
                      <DownloadIcon className="size-3" data-icon="inline-start" />
                      {m.weightsReady ? "重新校验 / 下载" : "实时下载权重"}
                    </Button>
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
        </div>
      ) : null}
    </div>
  )
}
