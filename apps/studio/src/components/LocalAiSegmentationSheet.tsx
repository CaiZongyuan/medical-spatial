/**
 * Calm, focused Local AI Auto-Segmentation Sheet (replaces the cluttered AI sidebar tab).
 *
 * Opened on demand from the unified Study Header's `AI 分割` pill, the Inspector
 * `图层` empty state, or Agent `/segment`. Runs local `uv` / TotalSegmentator /
 * heuristic-smoke / HTTP inference directly on the active study volume via
 * `POST /v1/cases/models/segment` and refreshes the study cleanly on completion.
 */
import * as React from "react"
import {
  CheckCircle2Icon,
  CpuIcon,
  DownloadIcon,
  ExternalLinkIcon,
  PlayIcon,
  RefreshCwIcon,
  SettingsIcon,
  SquareIcon,
  UploadIcon,
  XIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { StudioConnectionConfig, StudioStudyItem } from "@/lib/studio-types"

interface LocalAiModelSpec {
  readonly id: string
  readonly category?: "liver" | "thorax" | "abdomen" | string
  readonly organLabel?: string
  readonly modality?: string
  readonly label: string
  readonly displayName?: string
  readonly defaultLabel?: string
  readonly enabled?: boolean
  readonly isDefault?: boolean
  readonly taskId: number
  readonly description: string
  readonly outputs?: readonly string[]
  readonly weightsReady: boolean
  readonly runtimeReady: boolean
}

interface LocalAiBackendSpec {
  readonly id: string
  readonly label: string
  readonly defaultLabel?: string
}

interface LocalAiModelsResponse {
  readonly config: {
    readonly backend: string
    readonly task: string
    readonly device: string
    readonly defaultModelId?: string
    readonly autoReconstruct3d?: boolean
  }
  readonly runtime: {
    readonly torchInstalled: boolean
    readonly totalsegmentatorInstalled: boolean
    readonly cudaAvailable?: boolean
    readonly gpuName?: string | null
    readonly installAiHint: string
  }
  readonly backends?: readonly LocalAiBackendSpec[]
  readonly models: readonly LocalAiModelSpec[]
}

type ModelCategoryFilter = "all" | "liver" | "thorax" | "abdomen"

function inferRecommendedModelForStudy(studyName: string): {
  category: ModelCategoryFilter
  modelId: string
  reason: string
} {
  const lower = studyName.toLowerCase()
  if (/lung|nsclc|thorax|chest|nodule|肺|胸/.test(lower)) {
    return {
      category: "thorax",
      modelId: "lung_nodules",
      reason: "检测到胸部/肺部 CT，已自动推荐肺结节检测模型",
    }
  }
  if (/abdomen|spleen|kidney|pancreas|whole|body|多器官|全身/.test(lower)) {
    return {
      category: "abdomen",
      modelId: "total_fast",
      reason: "检测到胸腹多器官 CT，已自动推荐多脏器快速分割模型",
    }
  }
  return {
    category: "liver",
    modelId: "liver_vessels",
    reason: "默认推荐肝脏血管 + 病灶肿瘤分割模型",
  }
}

export interface LocalAiActiveJobSummary {
  readonly jobId: string
  readonly kind: "case-script" | "download-model" | "install-runtime"
  readonly status: "queued" | "running" | "succeeded" | "failed" | "cancelled"
  readonly progress: number
  readonly phase: string
  readonly message: string
  readonly logs: readonly string[]
  readonly error: string | null
}

export interface LocalAiSegmentationSheetProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly study: StudioStudyItem
  readonly workspaceId: string
  readonly connection?: StudioConnectionConfig
  readonly fetchImpl?: typeof globalThis.fetch
  readonly readOnly: boolean
  readonly onJobStateChange?: (job: LocalAiActiveJobSummary | null) => void
  readonly onSegmentationCompleted: () => Promise<void>
  readonly onOpenImportSeg: () => void
  readonly onNavigateCases?: () => void
  readonly onOpenAiModelsSettings?: () => void
}

export function LocalAiSegmentationSheet({
  open,
  onClose,
  study,
  workspaceId,
  connection,
  fetchImpl,
  readOnly,
  onJobStateChange,
  onSegmentationCompleted,
  onOpenImportSeg,
  onNavigateCases,
  onOpenAiModelsSettings,
}: LocalAiSegmentationSheetProps) {
  const fetchFn = fetchImpl ?? globalThis.fetch
  const recommended = React.useMemo(
    () => inferRecommendedModelForStudy(study.name),
    [study.name],
  )
  const [modelsData, setModelsData] = React.useState<LocalAiModelsResponse | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [categoryFilter, setCategoryFilter] = React.useState<ModelCategoryFilter>("all")
  const [selectedModelId, setSelectedModelId] = React.useState<string>(recommended.modelId)
  const [backend, setBackend] = React.useState<"totalsegmentator" | "heuristic-smoke" | "http">(
    "totalsegmentator",
  )
  const [device, setDevice] = React.useState<"auto" | "gpu" | "cpu">("auto")
  const [autoReconstruct3d, setAutoReconstruct3d] = React.useState(true)
  const [activeJob, setActiveJob] = React.useState<LocalAiActiveJobSummary | null>(null)

  React.useEffect(() => {
    if (open) {
      setSelectedModelId(recommended.modelId)
    }
  }, [open, recommended.modelId])

  const buildHeaders = React.useCallback(
    (json = false): Record<string, string> => {
      const headers: Record<string, string> = { Accept: "application/json" }
      if (json) headers["Content-Type"] = "application/json"
      if (connection?.sessionToken) {
        headers["X-MS-Session"] = connection.sessionToken
      } else if (connection?.token) {
        headers["Authorization"] = `Bearer ${connection.token}`
      }
      return headers
    },
    [connection?.sessionToken, connection?.token],
  )

  const loadModels = React.useCallback(async () => {
    if (!connection) return
    setLoading(true)
    setError(null)
    try {
      const base = connection.baseUrl.replace(/\/+$/, "")
      const res = await fetchFn(`${base}/v1/cases/models`, { headers: buildHeaders() })
      if (!res.ok) {
        setModelsData(null)
        return
      }
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        data?: Partial<LocalAiModelsResponse>
      }
      if (
        body.ok &&
        body.data?.config &&
        body.data.runtime &&
        Array.isArray(body.data.models)
      ) {
        const payload = body.data as LocalAiModelsResponse
        setModelsData(payload)
        setBackend(
          payload.runtime.totalsegmentatorInstalled
            ? (payload.config.backend === "http" ? "http" : "totalsegmentator")
            : "heuristic-smoke",
        )
        if (
          payload.config.device === "auto" ||
          payload.config.device === "gpu" ||
          payload.config.device === "cpu"
        ) {
          setDevice(payload.config.device)
        }
        if (typeof payload.config.autoReconstruct3d === "boolean") {
          setAutoReconstruct3d(payload.config.autoReconstruct3d)
        }
        const enabledModels = payload.models.filter((m) => m.enabled !== false)
        const preferred =
          (recommended.category === "thorax" &&
            enabledModels.find((m) => m.id === recommended.modelId)?.id) ||
          (payload.config.defaultModelId &&
            enabledModels.find((m) => m.id === payload.config.defaultModelId)?.id) ||
          enabledModels.find((m) => m.id === recommended.modelId)?.id ||
          enabledModels[0]?.id
        if (preferred) {
          setSelectedModelId(preferred)
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法读取本机 AI 分割模型目录")
    } finally {
      setLoading(false)
    }
  }, [buildHeaders, connection?.baseUrl, fetchFn])

  React.useEffect(() => {
    if (open) {
      void loadModels()
    }
  }, [open, loadModels])

  React.useEffect(() => {
    onJobStateChange?.(activeJob)
  }, [activeJob, onJobStateChange])

  // Poll active job cleanly even if user closes sheet and reopens
  React.useEffect(() => {
    if (
      !activeJob ||
      !connection ||
      (activeJob.status !== "queued" && activeJob.status !== "running")
    ) {
      return
    }
    const base = connection.baseUrl.replace(/\/+$/, "")
    let cancelled = false
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const res = await fetchFn(
            `${base}/v1/cases/jobs/${encodeURIComponent(activeJob.jobId)}`,
            { headers: buildHeaders() },
          )
          if (!res.ok || cancelled) return
          const body = (await res.json().catch(() => ({}))) as {
            ok?: boolean
            data?: LocalAiActiveJobSummary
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
              if (
                body.data.kind === "download-model" ||
                body.data.kind === "install-runtime"
              ) {
                await loadModels()
              } else {
                await onSegmentationCompleted()
              }
            }
          }
        } catch {
          // retry next tick
        }
      })()
    }, 850)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [
    activeJob?.jobId,
    activeJob?.status,
    buildHeaders,
    connection?.baseUrl,
    fetchFn,
    loadModels,
    onSegmentationCompleted,
  ])

  React.useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [open, onClose])

  if (!open) return null

  const jobRunning = activeJob?.status === "queued" || activeJob?.status === "running"

  const handleInstallRuntime = async () => {
    if (!connection) return
    setError(null)
    try {
      const base = connection.baseUrl.replace(/\/+$/, "")
      const res = await fetchFn(`${base}/v1/cases/models/install-runtime`, {
        method: "POST",
        headers: buildHeaders(),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        data?: LocalAiActiveJobSummary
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
    if (!connection) return
    setError(null)
    try {
      const base = connection.baseUrl.replace(/\/+$/, "")
      const res = await fetchFn(`${base}/v1/cases/models/download`, {
        method: "POST",
        headers: buildHeaders(true),
        body: JSON.stringify({ modelId }),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        data?: LocalAiActiveJobSummary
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

  const handleRunSegmentation = async () => {
    if (!connection) return
    setError(null)
    try {
      const base = connection.baseUrl.replace(/\/+$/, "")
      const res = await fetchFn(`${base}/v1/cases/models/segment`, {
        method: "POST",
        headers: buildHeaders(true),
        body: JSON.stringify({
          workspaceId,
          projectId: study.projectId,
          volumeId: study.volumeRef.id,
          volumeRevision: study.volumeRef.revision,
          modelId: selectedModelId,
          backend,
          device,
          autoReconstruct3d,
        }),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        data?: LocalAiActiveJobSummary
        error?: { message?: string }
      }
      if (!res.ok || !body.ok || !body.data) {
        throw new Error(body.error?.message || `启动分割任务失败 (HTTP ${res.status})`)
      }
      setActiveJob(body.data)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCancelJob = async () => {
    if (!activeJob || !connection) return
    try {
      const base = connection.baseUrl.replace(/\/+$/, "")
      const res = await fetchFn(
        `${base}/v1/cases/jobs/${encodeURIComponent(activeJob.jobId)}/cancel`,
        { method: "POST", headers: buildHeaders() },
      )
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        data?: LocalAiActiveJobSummary
      }
      if (body.ok && body.data) setActiveJob(body.data)
    } catch {
      // ignore
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="本地 AI 自动分割"
      data-testid="local-ai-seg-sheet"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[86vh] w-[524px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-2xl"
      >
        {/* Header (48px) */}
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
          <div className="flex min-w-0 items-center gap-2">
            <CpuIcon className="size-4 shrink-0 text-warm-clay" aria-hidden="true" />
            <h2 className="truncate text-sm font-semibold">本地 AI 自动分割</h2>
            {modelsData ? (
              <div className="hidden items-center gap-1 sm:flex">
                <Badge
                  variant={modelsData.runtime.cudaAvailable ? "secondary" : "outline"}
                  className="h-4 px-1.5 font-mono text-[9.5px]"
                  title={modelsData.runtime.gpuName ?? undefined}
                >
                  {modelsData.runtime.cudaAvailable
                    ? "CUDA GPU ✓"
                    : modelsData.runtime.torchInstalled
                      ? "PyTorch CPU"
                      : "PyTorch 未装"}
                </Badge>
                <Badge
                  variant={modelsData.runtime.totalsegmentatorInstalled ? "secondary" : "outline"}
                  className="h-4 px-1.5 font-mono text-[9.5px]"
                >
                  推理引擎 {modelsData.runtime.totalsegmentatorInstalled ? "✓" : "未装"}
                </Badge>
              </div>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={loading}
              aria-label="刷新本地模型状态"
              onClick={() => void loadModels()}
            >
              <RefreshCwIcon className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="关闭"
              onClick={onClose}
            >
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-4 text-xs">
          {/* Target Study Summary */}
          <div className="flex items-center justify-between rounded-xl border border-border bg-muted/35 px-3 py-2">
            <div className="min-w-0">
              <div className="truncate font-medium text-foreground">{study.name}</div>
              <div className="font-mono text-[10.5px] text-muted-foreground">
                {study.volumeRef.id}@{study.volumeRef.revision} · {study.dimensionsXYZ.join("×")}
              </div>
            </div>
            <Badge variant="outline" className="shrink-0 font-mono text-[10px]">
              {study.segmentations.length > 0
                ? `已有 ${study.segmentations[0]?.segments.length ?? 0} 结构`
                : "仅 CT 影像"}
            </Badge>
          </div>

          {/* Model Selection Radio List */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11px] font-semibold text-muted-foreground">
                选择分割模型
              </div>
              <div className="flex items-center gap-1" role="tablist" aria-label="按部位筛选模型">
                {(
                  [
                    { id: "all", label: "全部" },
                    { id: "liver", label: "肝脏与肿瘤" },
                    { id: "thorax", label: "胸部肺结节" },
                    { id: "abdomen", label: "多器官" },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={categoryFilter === tab.id}
                    onClick={() => setCategoryFilter(tab.id)}
                    className={`rounded-md px-2 py-0.5 text-[10.5px] transition-colors ${
                      categoryFilter === tab.id
                        ? "bg-selected-clay font-medium text-foreground"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>
            {modelsData?.runtime.gpuName ? (
              <div className="flex items-center justify-between rounded-lg bg-emerald-500/8 px-2.5 py-1 text-[10.5px] text-emerald-800 dark:text-emerald-300">
                <span className="truncate">
                  GPU 推理引擎：{modelsData.runtime.gpuName}
                </span>
                <span className="shrink-0 font-mono text-[10px]">
                  {modelsData.runtime.totalsegmentatorInstalled ? "内置 uv 就绪" : "待安装依赖"}
                </span>
              </div>
            ) : null}
            {modelsData ? (
              <div className="space-y-1.5" data-testid="local-ai-seg-models-list">
                {modelsData.models
                  .filter(
                    (m) =>
                      m.enabled !== false &&
                      (categoryFilter === "all" || (m.category ?? "liver") === categoryFilter),
                  )
                  .map((m) => {
                  const selected = selectedModelId === m.id
                  const isRecommended = recommended.modelId === m.id || m.isDefault === true
                  const displayTitle = m.displayName || m.label
                  return (
                    <div
                      key={m.id}
                      onClick={() => setSelectedModelId(m.id)}
                      className={`flex cursor-pointer items-start justify-between gap-2.5 rounded-xl border px-3 py-2 transition-colors ${
                        selected
                          ? "border-brand-clay bg-selected-clay/50"
                          : "border-border bg-background hover:bg-muted/40"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-foreground">{displayTitle}</div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          {m.organLabel ? (
                            <Badge variant="outline" className="h-4 px-1.5 text-[9.5px] font-normal">
                              {m.organLabel}
                            </Badge>
                          ) : null}
                          {m.isDefault ? (
                            <Badge variant="secondary" className="h-4 px-1.5 text-[9.5px]">
                              设置默认
                            </Badge>
                          ) : isRecommended ? (
                            <Badge variant="secondary" className="h-4 px-1.5 text-[9.5px]">
                              当前影像推荐
                            </Badge>
                          ) : null}
                        </div>
                        <p className="mt-1 text-[10.5px] text-muted-foreground">
                          {m.description}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
                        {m.weightsReady ? (
                          <span className="inline-flex items-center gap-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                            <CheckCircle2Icon className="size-3.5" />
                            权重就绪
                          </span>
                        ) : !readOnly ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={jobRunning}
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleDownloadModel(m.id)
                            }}
                            className="h-6 px-2 text-[10.5px]"
                          >
                            <DownloadIcon className="mr-1 size-3" />
                            预下载
                          </Button>
                        ) : (
                          <span className="text-[10px] text-muted-foreground">按需下载</span>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            ) : loading ? (
              <div className="rounded-xl border border-dashed border-border py-6 text-center text-muted-foreground">
                正在检查本机 AI 模型与权重…
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-border px-3 py-4 text-center text-muted-foreground">
                当前服务端未启用本地案例模型运行器（启动 Studio 时传入案例目录即可启用）。
              </div>
            )}
          </div>

          {/* Runtime Auto-Install Card if local AI engine isn't installed yet */}
          {modelsData && !modelsData.runtime.totalsegmentatorInstalled ? (
            <div className="space-y-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2.5 text-[11px] text-amber-950 dark:text-amber-200">
              <div className="flex items-start justify-between gap-2">
                <span>
                  本机尚未安装<strong>内置深度学习推理依赖</strong>。点击右侧按钮可一键自动安装，或先切至「快速烟测」演示流程。
                </span>
                {!readOnly ? (
                  <Button
                    type="button"
                    size="xs"
                    disabled={jobRunning}
                    data-agent-confirm="通过本机 uv 安装深度学习分割推理依赖"
                    data-testid="local-ai-install-runtime-btn"
                    onClick={() => void handleInstallRuntime()}
                    className="shrink-0"
                  >
                    <DownloadIcon className="mr-1 size-3" />
                    一键安装 AI 环境
                  </Button>
                ) : null}
              </div>
              <code className="block truncate rounded bg-black/10 px-2 py-1 font-mono text-[10px] dark:bg-white/10">
                {modelsData.runtime.installAiHint}
              </code>
            </div>
          ) : null}

          {/* Execution Options */}
          <div className="grid grid-cols-2 gap-2.5">
            <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
              <span>推理后端</span>
              <select
                value={backend}
                onChange={(e) =>
                  setBackend(e.target.value as "totalsegmentator" | "heuristic-smoke" | "http")
                }
                data-testid="local-ai-seg-backend-select"
                className="h-8 rounded-lg border border-input bg-background px-2 text-xs text-foreground"
              >
                {(
                  modelsData?.backends ?? [
                    { id: "totalsegmentator", label: "本机深度学习引擎 (GPU/CPU)" },
                    { id: "heuristic-smoke", label: "快速烟测引擎 (零 GPU)" },
                    { id: "http", label: "远程 HTTP 推理服务" },
                  ]
                ).map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
              <span>计算设备</span>
              <select
                value={device}
                onChange={(e) => setDevice(e.target.value as "auto" | "gpu" | "cpu")}
                data-testid="local-ai-seg-device-select"
                className="h-8 rounded-lg border border-input bg-background px-2 text-xs text-foreground"
              >
                <option value="auto">auto（优先 CUDA GPU）</option>
                <option value="gpu">gpu</option>
                <option value="cpu">cpu</option>
              </select>
            </label>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
            <input
              type="checkbox"
              checked={autoReconstruct3d}
              onChange={(e) => setAutoReconstruct3d(e.target.checked)}
              className="accent-brand-clay"
            />
            <span>分割完成后自动重建正式 3D VTK 表面</span>
          </label>

          {/* Active Job Live Progress */}
          {activeJob ? (
            <div className="rounded-xl border border-sky-500/40 bg-sky-500/10 p-3 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">
                  {activeJob.status === "succeeded"
                    ? "任务已完成 ✓"
                    : activeJob.status === "failed"
                      ? "任务失败"
                      : activeJob.status === "cancelled"
                        ? "已取消"
                        : `${activeJob.phase || "运行中"}…`}
                </span>
                <div className="flex items-center gap-2">
                  <span className="font-mono">{Math.round(activeJob.progress)}%</span>
                  {jobRunning ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => void handleCancelJob()}
                      className="h-5 px-1.5 text-[10px]"
                    >
                      <SquareIcon className="mr-0.5 size-2.5 fill-current" />
                      取消
                    </Button>
                  ) : null}
                </div>
              </div>
              <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full bg-brand-clay transition-all"
                  style={{ width: `${Math.max(4, Math.min(100, activeJob.progress))}%` }}
                />
              </div>
              <div className="mt-1 truncate text-[10.5px] text-muted-foreground">
                {activeJob.error || activeJob.message}
              </div>
              {activeJob.logs.length > 0 ? (
                <details open={jobRunning} className="mt-2">
                  <summary className="cursor-pointer text-[10px] text-muted-foreground hover:text-foreground">
                    实时日志详情 ({activeJob.logs.length} 行 · UTF-8)
                  </summary>
                  <pre className="mt-1 max-h-36 overflow-y-auto rounded bg-[#0f1115] p-2 font-mono text-[10px] leading-relaxed whitespace-pre-wrap text-zinc-200">
                    {activeJob.logs.slice(-16).join("\n")}
                  </pre>
                </details>
              ) : null}
            </div>
          ) : null}

          {error ? (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-[11px] text-destructive">
              {error}
            </div>
          ) : null}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-muted/25 px-4 py-2.5">
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={readOnly}
              onClick={() => {
                onClose()
                onOpenImportSeg()
              }}
            >
              <UploadIcon className="mr-1 size-3" />
              导入已有 SEG
            </Button>
            {onOpenAiModelsSettings ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-testid="local-ai-open-settings-btn"
                onClick={() => {
                  onClose()
                  onOpenAiModelsSettings()
                }}
              >
                <SettingsIcon className="mr-1 size-3" />
                设置预设与名称
              </Button>
            ) : null}
            {onNavigateCases ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  onClose()
                  onNavigateCases()
                }}
              >
                <ExternalLinkIcon className="mr-1 size-3" />
                案例目录
              </Button>
            ) : null}
          </div>
          <Button
            type="button"
            size="sm"
            disabled={readOnly || jobRunning || !modelsData}
            data-agent-confirm="在当前 CT 检查上运行本地 AI 自动分割推理"
            data-testid="local-ai-seg-run-btn"
            onClick={() => void handleRunSegmentation()}
          >
            <PlayIcon className="mr-1 size-3.5 fill-current" />
            {jobRunning ? "推理运行中…" : "开始自动分割"}
          </Button>
        </div>
      </div>
    </div>
  )
}
