import * as React from "react"
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  CpuIcon,
  DownloadIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SaveIcon,
  SquareIcon,
  StarIcon,
  TerminalIcon,
} from "lucide-react"
import type {
  AiBackendOption,
  AiDatasetWeightCheck,
  AiListModelsOutput,
  AiModelPresetPatch,
  JobStatus,
} from "@medical-spatial/contracts"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { createStudioClient } from "@/lib/studio-core"
import type { StudioConnectionConfig } from "@/lib/studio-types"
import {
  SettingsCard,
  SettingsRow,
  SettingsScopeBadge,
  SettingsSection,
  SettingsSwitch,
} from "./SettingsLayoutPrimitives"

type AiModelPresetRecord = AiModelPresetPatch

interface AiModelItem {
  readonly id: string
  readonly category?: string
  readonly organLabel?: string
  readonly modality?: string
  readonly label: string
  readonly displayName?: string
  readonly defaultLabel?: string
  readonly customAlias?: string
  readonly customNote?: string
  readonly enabled?: boolean
  readonly isDefault?: boolean
  readonly taskId: number
  readonly requiredDatasets?: readonly AiDatasetWeightCheck[]
  readonly license?: string
  readonly description: string
  readonly weightsReady: boolean
  readonly runtimeReady: boolean
}

type AiBackendItem = Pick<
  AiBackendOption,
  "id" | "label" | "defaultLabel"
> & {
  readonly customLabel?: string
}

interface AiModelsPayload {
  readonly config: {
    readonly backend: string
    readonly task?: string
    readonly device: string
    readonly gpuConcurrencyLimit?: number
    readonly defaultModelId?: string
    readonly autoReconstruct3d?: boolean
    readonly modelEndpoint: string
    readonly atlasDirConfigured?: boolean
    readonly weightsDirConfigured?: boolean
    readonly modelPresets?: Readonly<Record<string, AiModelPresetRecord>>
    readonly backendLabels?: Readonly<Record<string, string>>
  }
  readonly runtime: {
    readonly torchInstalled: boolean
    readonly totalsegmentatorInstalled: boolean
    readonly cudaAvailable?: boolean
    readonly gpuName?: string | null
    readonly freeVramMb?: number | null
    readonly totalVramMb?: number | null
    readonly installAiHint: string
  }
  readonly backends?: readonly AiBackendItem[]
  readonly models: readonly AiModelItem[]
}

interface AiJobSummary {
  readonly jobId: string
  readonly kind: "core-weights" | "case-script" | "download-model" | "install-runtime"
  readonly status: JobStatus
  readonly progress: number
  readonly phase: string
  readonly message: string
  readonly logs: readonly string[]
  readonly error: string | null
}

export interface AiSegmentationModelsSettingsProps {
  readonly connection: StudioConnectionConfig
  readonly fetchImpl?: typeof globalThis.fetch
  readonly flashingAnchor?: string | null
}

export function AiSegmentationModelsSettings({
  connection,
  fetchImpl,
  flashingAnchor,
}: AiSegmentationModelsSettingsProps) {
  const fetchFn = fetchImpl ?? globalThis.fetch
  const baseUrl = connection.baseUrl.replace(/\/+$/, "")

  const [data, setData] = React.useState<AiModelsPayload | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [savedNotice, setSavedNotice] = React.useState<string | null>(null)

  // Editable draft state
  const [backend, setBackend] = React.useState("totalsegmentator")
  const [device, setDevice] = React.useState("auto")
  const [gpuConcurrencyLimit, setGpuConcurrencyLimit] = React.useState<number>(1)
  const [defaultModelId, setDefaultModelId] = React.useState("liver_vessels")
  const [autoReconstruct3d, setAutoReconstruct3d] = React.useState(true)
  const [modelEndpoint, setModelEndpoint] = React.useState("")
  const [usingCoreAiOps, setUsingCoreAiOps] = React.useState(false)
  const [presetsDraft, setPresetsDraft] = React.useState<
    Record<string, { displayName: string; enabled: boolean; note: string }>
  >({})
  const [backendLabelsDraft, setBackendLabelsDraft] = React.useState<
    Record<string, string>
  >({})

  const [activeJob, setActiveJob] = React.useState<AiJobSummary | null>(null)
  const logPreRef = React.useRef<HTMLPreElement | null>(null)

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

  const hydrateDraft = React.useCallback((payload: AiModelsPayload) => {
    setData(payload)
    setBackend(payload.config.backend || "totalsegmentator")
    setDevice(payload.config.device || "auto")
    setGpuConcurrencyLimit(
      typeof payload.config.gpuConcurrencyLimit === "number"
        ? Math.max(1, Math.min(4, Math.trunc(payload.config.gpuConcurrencyLimit)))
        : 1,
    )
    setDefaultModelId(payload.config.defaultModelId || "liver_vessels")
    setAutoReconstruct3d(payload.config.autoReconstruct3d !== false)
    setModelEndpoint(payload.config.modelEndpoint || "")
    const nextPresets: Record<string, { displayName: string; enabled: boolean; note: string }> = {}
    for (const m of payload.models) {
      nextPresets[m.id] = {
        displayName: m.customAlias ?? "",
        enabled: m.enabled !== false,
        note: m.customNote ?? "",
      }
    }
    setPresetsDraft(nextPresets)
    const nextBackends: Record<string, string> = {}
    for (const b of payload.backends ?? []) {
      nextBackends[b.id] = b.customLabel ?? ""
    }
    setBackendLabelsDraft(nextBackends)
  }, [])

  const workspaceId = connection.workspaceId?.trim() || ""
  const sdkClient = React.useMemo(
    () => (workspaceId ? createStudioClient({ ...connection, workspaceId }, fetchFn) : null),
    [connection, workspaceId, fetchFn],
  )

  const loadModels = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      // Prefer authoritative Core `ai.listModels` when workspaceId is configured
      if (workspaceId) {
        const coreRes = await fetchFn(`${baseUrl}/v1/operations/ai.listModels`, {
          method: "POST",
          headers: buildHeaders(true),
          body: JSON.stringify({ workspaceId, input: { includeDisabled: true } }),
        })
        if (coreRes.ok) {
          const coreBody = (await coreRes.json()) as {
            ok?: boolean
            data?: AiListModelsOutput
          }
          if (coreBody.ok && coreBody.data) {
            setUsingCoreAiOps(true)
            hydrateDraft(coreBody.data)
            return
          }
        }
      }

      const res = await fetchFn(`${baseUrl}/v1/cases/models`, {
        headers: buildHeaders(),
      })
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } }
        throw new Error(body.error?.message || `无法加载 AI 分割模型配置 (HTTP ${res.status})`)
      }
      const body = (await res.json()) as { ok?: boolean; data?: AiModelsPayload }
      if (body.ok && body.data) {
        setUsingCoreAiOps(false)
        hydrateDraft(body.data)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [baseUrl, buildHeaders, fetchFn, hydrateDraft, workspaceId])

  React.useEffect(() => {
    void loadModels()
  }, [loadModels])

  // Subscribe to Core SSE `/v1/events` for Core `ai.prepareWeights` jobs (zero blind polling!),
  // keeping legacy polling strictly for non-Core `install-runtime` / fallback case jobs.
  const activeJobId = activeJob?.jobId ?? null
  const activeJobKind = activeJob?.kind ?? null
  const activeJobRunning = Boolean(
    activeJob &&
      (activeJob.status === "queued" ||
        activeJob.status === "running" ||
        activeJob.status === "validating" ||
        activeJob.status === "cancelling"),
  )

  React.useEffect(() => {
    if (!activeJobId || !activeJobKind || !activeJobRunning) {
      return
    }

    if (activeJobKind === "core-weights" && sdkClient && workspaceId) {
      const ac = new AbortController()
      let finalized = false
      let lastSeq = 0

      const reconcile = async () => {
        if (finalized || ac.signal.aborted) return
        try {
          const latest = await sdkClient.getJob(activeJobId, {
            workspaceId,
            signal: ac.signal,
          })
          if (ac.signal.aborted) return
          setActiveJob((prev) => ({
            jobId: latest.jobId,
            kind: "core-weights",
            status: latest.status,
            progress:
              latest.status === "succeeded"
                ? 100
                : (latest.progress?.percent ?? prev?.progress ?? 0),
            phase: latest.progress?.phase ?? latest.status,
            message:
              latest.progress?.message ??
              (latest.status === "succeeded"
                ? "权重校验与下载完成"
                : latest.error?.message ?? latest.status),
            logs: prev?.logs ?? [],
            error: latest.error?.message ?? null,
          }))
          if (
            latest.status === "succeeded" ||
            latest.status === "failed" ||
            latest.status === "cancelled"
          ) {
            finalized = true
            if (latest.status === "succeeded") {
              await loadModels()
            }
          }
        } catch {
          // ignore transient reconcile error
        }
      }

      void (async () => {
        try {
          for await (const msg of sdkClient.subscribeEvents({
            workspaceId,
            ...(lastSeq > 0 ? { afterSeq: lastSeq } : {}),
            follow: true,
            reconnect: false,
            signal: ac.signal,
          })) {
            if (ac.signal.aborted || finalized) break
            if (msg.kind !== "event") continue
            const evt = msg.event
            if (typeof evt.sequence === "number" && evt.sequence > lastSeq) {
              lastSeq = evt.sequence
            }
            const evtJobId =
              evt.jobId ??
              (typeof evt.payload.jobId === "string" ? evt.payload.jobId : null)
            if (evtJobId !== activeJobId) continue
            if (
              evt.eventType === "job.succeeded" ||
              evt.eventType === "job.failed" ||
              evt.eventType === "job.cancelled"
            ) {
              await reconcile()
              break
            }
            const prog = evt.payload.progress as
              | { percent?: number; phase?: string; message?: string }
              | undefined
            setActiveJob((prev) =>
              prev && prev.jobId === activeJobId
                ? {
                    ...prev,
                    status:
                      evt.eventType === "job.cancelling"
                        ? "cancelling"
                        : evt.eventType === "job.validating"
                          ? "validating"
                          : "running",
                    progress:
                      typeof prog?.percent === "number"
                        ? Math.max(prev.progress, prog.percent)
                        : prev.progress,
                    phase: prog?.phase ?? prev.phase,
                    message: prog?.message ?? prev.message,
                  }
                : prev,
            )
          }
        } catch {
          // reconcile below
        } finally {
          if (!finalized && !ac.signal.aborted) {
            await reconcile()
          }
        }
      })()

      return () => {
        ac.abort()
      }
    }

    let cancelled = false
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const res = await fetchFn(
            `${baseUrl}/v1/cases/jobs/${encodeURIComponent(activeJobId)}`,
            { headers: buildHeaders() },
          )
          if (!res.ok || cancelled) return
          const body = (await res.json().catch(() => ({}))) as {
            ok?: boolean
            data?: AiJobSummary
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
              await loadModels()
            }
          }
        } catch {
          // retry next tick
        }
      })()
    }, 800)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [activeJobId, activeJobKind, activeJobRunning, baseUrl, buildHeaders, fetchFn, loadModels, sdkClient, workspaceId])

  React.useEffect(() => {
    if (logPreRef.current) {
      logPreRef.current.scrollTop = logPreRef.current.scrollHeight
    }
  }, [activeJob?.logs.length])

  const handleSave = async () => {
    setSaving(true)
    setSavedNotice(null)
    setError(null)
    try {
      const modelPresets: Record<string, AiModelPresetRecord> = {}
      for (const [id, entry] of Object.entries(presetsDraft)) {
        modelPresets[id] = {
          displayName: entry.displayName.trim(),
          enabled: entry.enabled,
          note: entry.note.trim(),
        }
      }
      const backendLabels: Record<string, string> = {}
      for (const [bid, lbl] of Object.entries(backendLabelsDraft)) {
        backendLabels[bid] = lbl.trim()
      }
      if (usingCoreAiOps && workspaceId) {
        const res = await fetchFn(`${baseUrl}/v1/operations/ai.configureModels`, {
          method: "POST",
          headers: buildHeaders(true),
          body: JSON.stringify({
            workspaceId,
            idempotencyKey: `studio-settings-ai-cfg-${Date.now()}`,
            input: {
              backend,
              device,
              gpuConcurrencyLimit,
              defaultModelId,
              autoReconstruct3d,
              modelEndpoint,
              modelPresets,
              backendLabels,
            },
          }),
        })
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          error?: { message?: string }
        }
        if (!res.ok || !body.ok) {
          throw new Error(body.error?.message || `保存模型预设失败 (HTTP ${res.status})`)
        }
        await loadModels()
        setSavedNotice("模型预设已写入 Core SQLite，阅片页与右侧 AI 助手立即同步生效。")
        return
      }

      const res = await fetchFn(`${baseUrl}/v1/cases/models/config`, {
        method: "POST",
        headers: buildHeaders(true),
        body: JSON.stringify({
          backend,
          device,
          defaultModelId,
          autoReconstruct3d,
          modelEndpoint,
          modelPresets,
          backendLabels,
        }),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        data?: AiModelsPayload
        error?: { message?: string }
      }
      if (!res.ok || !body.ok || !body.data) {
        throw new Error(body.error?.message || `保存模型预设失败 (HTTP ${res.status})`)
      }
      hydrateDraft(body.data)
      setSavedNotice("模型预设与自定义显示名称已保存，阅片页与右侧 AI 助手立即同步生效。")
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleDownloadWeights = async (modelId: string, verifyOnly = false) => {
    setError(null)
    try {
      if (usingCoreAiOps && workspaceId) {
        const res = await fetchFn(`${baseUrl}/v1/operations/ai.prepareWeights`, {
          method: "POST",
          headers: buildHeaders(true),
          body: JSON.stringify({
            workspaceId,
            idempotencyKey: `studio-settings-weights-${modelId}-${verifyOnly ? "verify" : "dl"}-${Date.now()}`,
            input: { modelId, verifyOnly },
          }),
        })
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          jobId?: string
          status?: AiJobSummary["status"]
          error?: { message?: string }
        }
        if (!res.ok || !body.ok || !body.jobId) {
          throw new Error(body.error?.message || `触发 Core 权重准备失败 (HTTP ${res.status})`)
        }
        setActiveJob({
          jobId: body.jobId,
          kind: "core-weights",
          status: body.status ?? "queued",
          progress: 10,
          phase: "weights",
          message: verifyOnly
            ? `正在校验 ${modelId} 权重 SHA-256…`
            : `正在下载并校验 ${modelId} 权重…`,
          logs: [],
          error: null,
        })
        return
      }

      const res = await fetchFn(`${baseUrl}/v1/cases/models/download`, {
        method: "POST",
        headers: buildHeaders(true),
        body: JSON.stringify({ modelId }),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        data?: AiJobSummary
        error?: { message?: string }
      }
      if (!res.ok || !body.ok || !body.data) {
        throw new Error(body.error?.message || `触发权重下载失败 (HTTP ${res.status})`)
      }
      setActiveJob(body.data)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleInstallRuntime = async () => {
    setError(null)
    try {
      const res = await fetchFn(`${baseUrl}/v1/cases/models/install-runtime`, {
        method: "POST",
        headers: buildHeaders(),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        data?: AiJobSummary
        error?: { message?: string }
      }
      if (!res.ok || !body.ok || !body.data) {
        throw new Error(body.error?.message || `触发 AI 环境安装失败 (HTTP ${res.status})`)
      }
      setActiveJob(body.data)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCancelJob = async () => {
    if (!activeJob) return
    try {
      if (activeJob.kind === "core-weights" && workspaceId) {
        await fetchFn(
          `${baseUrl}/v1/jobs/${encodeURIComponent(activeJob.jobId)}/cancel?workspaceId=${encodeURIComponent(workspaceId)}`,
          { method: "POST", headers: buildHeaders() },
        )
        setActiveJob((prev) => (prev ? { ...prev, status: "cancelling" } : null))
        return
      }
      const res = await fetchFn(
        `${baseUrl}/v1/cases/jobs/${encodeURIComponent(activeJob.jobId)}/cancel`,
        { method: "POST", headers: buildHeaders() },
      )
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; data?: AiJobSummary }
      if (body.ok && body.data) setActiveJob(body.data)
    } catch {
      // ignore
    }
  }

  const jobRunning =
    activeJob?.status === "queued" ||
    activeJob?.status === "running" ||
    activeJob?.status === "validating" ||
    activeJob?.status === "cancelling"

  return (
    <div className="flex flex-col gap-7" data-testid="settings-ai-segmentation-panel">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-lg font-semibold tracking-tight">
              AI 分割模型预设与命名
            </h1>
            <SettingsScopeBadge scope="workspace" />
          </div>
          <p className="text-xs text-muted-foreground">
            统一管理本机内置 uv 深度学习分割模型：自定义显示名称、启停可用模型、设定默认推理参数与预下载权重。
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={loading}
            onClick={() => void loadModels()}
          >
            <RefreshCwIcon className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
            刷新状态
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="settings-ai-models-save-btn"
            disabled={saving || !data}
            onClick={() => void handleSave()}
          >
            <SaveIcon className="size-3.5" />
            {saving ? "保存中…" : "保存模型预设"}
          </Button>
        </div>
      </div>

      {error ? (
        <Alert variant="destructive">
          <CircleAlertIcon className="size-4" />
          <AlertTitle>AI 分割模型服务异常</AlertTitle>
          <AlertDescription className="text-xs">{error}</AlertDescription>
        </Alert>
      ) : null}

      {savedNotice ? (
        <Alert data-testid="settings-ai-models-saved-alert">
          <CheckCircle2Icon className="size-4 text-emerald-600 dark:text-emerald-400" />
          <AlertDescription className="text-xs">{savedNotice}</AlertDescription>
        </Alert>
      ) : null}

      {/* Hardware & Runtime Readiness */}
      {data ? (
        <SettingsSection
          title={<h2 className="text-sm font-semibold">本机内置 uv 推理环境</h2>}
          description="推理进程运行在受管 uv 环境中，通过公开 Core API 写回掩膜与 3D 表面。"
        >
          <SettingsCard>
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  <CpuIcon className="size-4 text-warm-clay" />
                  <span>
                    {data.runtime.gpuName
                      ? `GPU 加速引擎：${data.runtime.gpuName}`
                      : "计算设备：CPU 模式"}
                  </span>
                  <Badge
                    variant={data.runtime.cudaAvailable ? "secondary" : "outline"}
                    className="font-mono text-[10.5px]"
                  >
                    {data.runtime.cudaAvailable ? "CUDA GPU ✓" : "CPU"}
                  </Badge>
                  <Badge
                    variant={data.runtime.totalsegmentatorInstalled ? "secondary" : "outline"}
                    className="font-mono text-[10.5px]"
                  >
                    推理引擎 {data.runtime.totalsegmentatorInstalled ? "✓ 就绪" : "未安装"}
                  </Badge>
                </div>
                <p className="text-xs text-muted-foreground">
                  缓存权重：{data.models.filter((m) => m.weightsReady).length} / {data.models.length} 个模型已本地就绪；未缓存模型在推理或点击预下载时自动拉取。
                </p>
              </div>
              {!data.runtime.totalsegmentatorInstalled ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={jobRunning}
                  onClick={() => void handleInstallRuntime()}
                >
                  <DownloadIcon className="size-3.5" />
                  一键安装 AI 环境
                </Button>
              ) : null}
            </div>
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {/* Live Job Progress & UTF-8 Log Stream */}
      {activeJob ? (
        <div
          className="rounded-xl border border-sky-500/40 bg-sky-500/8 p-3.5 text-xs"
          data-testid="settings-ai-job-progress"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-foreground">
              <TerminalIcon className="size-3.5 text-warm-clay" />
              <span>
                {activeJob.status === "succeeded"
                  ? "任务已完成 ✓"
                  : activeJob.status === "failed"
                    ? "任务失败"
                    : activeJob.status === "cancelled"
                      ? "已取消"
                      : `${activeJob.phase || "运行中"} · ${activeJob.message}`}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span className="font-mono tabular-nums">{Math.round(activeJob.progress)}%</span>
              {jobRunning ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => void handleCancelJob()}
                >
                  <SquareIcon className="mr-1 size-2.5 fill-current" />
                  停止
                </Button>
              ) : null}
            </div>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full bg-brand-clay transition-all"
              style={{ width: `${Math.max(4, Math.min(100, activeJob.progress))}%` }}
            />
          </div>
          {activeJob.logs.length > 0 ? (
            <pre
              ref={logPreRef}
              className="mt-2.5 max-h-40 overflow-y-auto rounded-lg bg-[#0f1115] p-2.5 font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap text-zinc-200"
            >
              {activeJob.logs.slice(-24).join("\n")}
            </pre>
          ) : null}
        </div>
      ) : null}

      {/* Per-Model Presets & Custom Display Names */}
      {data ? (
        <SettingsSection
          title={<h2 className="text-sm font-semibold">分割模型目录与自定义名称</h2>}
          description="为分割模型设置贴合临床或实验习惯的显示名称；保存后阅片页与右侧 AI 助手均直接按自定义名称展示和调用。"
        >
          <div
            className={`space-y-3 rounded-xl transition-colors duration-500 ${
              flashingAnchor === "ai-segmentation-models" ? "bg-selected-clay/50 p-1" : ""
            }`}
            data-settings-anchor="ai-segmentation-models"
          >
            {data.models.map((m) => {
              const draft = presetsDraft[m.id] ?? {
                displayName: m.customAlias ?? "",
                enabled: m.enabled !== false,
                note: m.customNote ?? "",
              }
              const isDef = defaultModelId === m.id
              return (
                <div
                  key={m.id}
                  data-testid={`settings-ai-model-card-${m.id}`}
                  className={`rounded-xl border p-3.5 transition-colors ${
                    isDef
                      ? "border-brand-clay bg-selected-clay/35"
                      : "border-border bg-card"
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-semibold text-foreground">
                          {draft.displayName.trim() || m.defaultLabel || m.label}
                        </span>
                        {m.organLabel ? (
                          <Badge variant="outline" className="text-[10px]">
                            {m.organLabel}
                          </Badge>
                        ) : null}
                        <Badge variant="secondary" className="font-mono text-[10px]">
                          {m.id} · Dataset {m.taskId}
                        </Badge>
                        {m.license ? (
                          <Badge variant="outline" className="text-[10px]">
                            {m.license}
                          </Badge>
                        ) : null}
                        {m.requiredDatasets && m.requiredDatasets.length > 1 ? (
                          <Badge variant="outline" className="font-mono text-[9.5px]">
                            组合权重: {m.requiredDatasets.map((d) => `${d.taskId}${d.ready ? "✓" : "○"}`).join("+")}
                          </Badge>
                        ) : null}
                        {isDef ? (
                          <Badge variant="default" className="gap-1 text-[10px]">
                            <StarIcon className="size-2.5 fill-current" />
                            默认模型
                          </Badge>
                        ) : null}
                      </div>
                      <p className="text-[11px] text-muted-foreground">
                        {draft.displayName.trim()
                          ? `默认名称：${m.defaultLabel || m.label}`
                          : m.description}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {m.weightsReady ? (
                        <div className="flex items-center gap-1.5">
                          <Badge
                            variant="outline"
                            className="border-emerald-500/40 bg-emerald-500/10 text-[10.5px] text-emerald-700 dark:text-emerald-300"
                          >
                            <CheckCircle2Icon className="mr-1 size-3" />
                            权重已就绪
                          </Badge>
                          {usingCoreAiOps ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={jobRunning}
                              data-testid={`settings-ai-verify-weights-${m.id}`}
                              onClick={() => void handleDownloadWeights(m.id, true)}
                            >
                              校验 SHA-256
                            </Button>
                          ) : null}
                        </div>
                      ) : (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={jobRunning}
                          onClick={() => void handleDownloadWeights(m.id, false)}
                        >
                          <DownloadIcon className="mr-1 size-3" />
                          预下载权重
                        </Button>
                      )}
                      {!isDef ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => {
                            setDefaultModelId(m.id)
                            setPresetsDraft((prev) => ({
                              ...prev,
                              [m.id]: { ...draft, enabled: true },
                            }))
                          }}
                        >
                          设为默认
                        </Button>
                      ) : null}
                      <SettingsSwitch
                        checked={draft.enabled}
                        ariaLabel={`启用模型 ${m.id}`}
                        testId={`settings-ai-model-enable-${m.id}`}
                        onCheckedChange={(checked) =>
                          setPresetsDraft((prev) => ({
                            ...prev,
                            [m.id]: { ...draft, enabled: checked },
                          }))
                        }
                      />
                    </div>
                  </div>

                  <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                      <span>自定义显示名称（别名）</span>
                      <div className="flex items-center gap-1.5">
                        <Input
                          value={draft.displayName}
                          data-testid={`settings-ai-model-alias-${m.id}`}
                          placeholder="输入自定义显示名称（留空使用默认名称）"
                          onChange={(e) =>
                            setPresetsDraft((prev) => ({
                              ...prev,
                              [m.id]: { ...draft, displayName: e.target.value },
                            }))
                          }
                          className="h-8 text-xs"
                        />
                        {draft.displayName ? (
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            title="恢复默认名称"
                            onClick={() =>
                              setPresetsDraft((prev) => ({
                                ...prev,
                                [m.id]: { ...draft, displayName: "" },
                              }))
                            }
                          >
                            <RotateCcwIcon className="size-3.5" />
                          </Button>
                        ) : null}
                      </div>
                    </label>

                    <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                      <span>临床用途说明（可选）</span>
                      <Input
                        value={draft.note}
                        placeholder={m.description}
                        onChange={(e) =>
                          setPresetsDraft((prev) => ({
                            ...prev,
                            [m.id]: { ...draft, note: e.target.value },
                          }))
                        }
                        className="h-8 text-xs"
                      />
                    </label>
                  </div>
                </div>
              )
            })}
          </div>
        </SettingsSection>
      ) : null}

      {/* Global Inference Defaults & Custom Backend Display Names */}
      {data ? (
        <SettingsSection
          title={<h2 className="text-sm font-semibold">默认推理策略与推理后端命名</h2>}
          description="阅片页快捷分割与 Agent 自主调用推理时默认继承以下配置；各推理后端名称可自由定制。"
        >
          <SettingsCard>
            <SettingsRow
              label="默认推理后端"
              description="选择默认启用的推理后端，下方可自定义各后端在界面中的显示名称。"
            >
              <select
                value={backend}
                onChange={(e) => setBackend(e.target.value)}
                data-testid="settings-ai-default-backend-select"
                className="h-8 rounded-lg border border-input bg-background px-2.5 text-xs text-foreground"
              >
                {(
                  data.backends ?? [
                    { id: "totalsegmentator", label: "本机深度学习引擎 (GPU/CPU)", defaultLabel: "本机深度学习引擎 (GPU/CPU)" },
                    { id: "http", label: "远程 HTTP 推理服务", defaultLabel: "远程 HTTP 推理服务" },
                    { id: "heuristic-smoke", label: "快速烟测引擎 (零 GPU)", defaultLabel: "快速烟测引擎 (零 GPU)" },
                  ]
                ).map((b) => (
                  <option key={b.id} value={b.id}>
                    {backendLabelsDraft[b.id]?.trim() || b.defaultLabel}
                  </option>
                ))}
              </select>
            </SettingsRow>
            <div className="space-y-2.5 px-4 py-3.5">
              <div className="text-xs font-medium text-foreground">
                推理后端显示名称自定义
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                {(
                  data.backends ?? [
                    { id: "totalsegmentator", label: "本机深度学习引擎 (GPU/CPU)", defaultLabel: "本机深度学习引擎 (GPU/CPU)" },
                    { id: "http", label: "远程 HTTP 推理服务", defaultLabel: "远程 HTTP 推理服务" },
                    { id: "heuristic-smoke", label: "快速烟测引擎 (零 GPU)", defaultLabel: "快速烟测引擎 (零 GPU)" },
                  ]
                ).map((b) => (
                  <label key={b.id} className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                    <span className="truncate font-mono text-[10px]">
                      {b.id}（默认：{b.defaultLabel}）
                    </span>
                    <div className="flex items-center gap-1">
                      <Input
                        value={backendLabelsDraft[b.id] ?? ""}
                        data-testid={`settings-ai-backend-label-${b.id}`}
                        placeholder={b.defaultLabel}
                        onChange={(e) =>
                          setBackendLabelsDraft((prev) => ({
                            ...prev,
                            [b.id]: e.target.value,
                          }))
                        }
                        className="h-8 text-xs"
                      />
                      {backendLabelsDraft[b.id] ? (
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          title="恢复默认后端名称"
                          onClick={() =>
                            setBackendLabelsDraft((prev) => ({
                              ...prev,
                              [b.id]: "",
                            }))
                          }
                        >
                          <RotateCcwIcon className="size-3" />
                        </Button>
                      ) : null}
                    </div>
                  </label>
                ))}
              </div>
            </div>
            <SettingsRow
              label="默认计算设备"
              description="auto 会自动检测 NVIDIA CUDA GPU 并在缺失时回退至 CPU。"
            >
              <select
                value={device}
                onChange={(e) => setDevice(e.target.value)}
                className="h-8 rounded-lg border border-input bg-background px-2.5 text-xs text-foreground"
              >
                <option value="auto">auto（优先 CUDA GPU）</option>
                <option value="gpu">gpu (CUDA)</option>
                <option value="cpu">cpu</option>
              </select>
            </SettingsRow>
            <SettingsRow
              label="GPU 推理并发上限"
              description="与 2D 交互池隔离；默认单槽互斥 (1) 防止大体积 3D 推理同时挤爆显存。"
            >
              <select
                value={String(gpuConcurrencyLimit)}
                onChange={(e) => setGpuConcurrencyLimit(Number(e.target.value))}
                data-testid="settings-ai-gpu-concurrency-select"
                className="h-8 rounded-lg border border-input bg-background px-2.5 text-xs text-foreground"
              >
                <option value="1">1 槽位（推荐 · 防显存 OOM）</option>
                <option value="2">2 槽位</option>
                <option value="3">3 槽位</option>
                <option value="4">4 槽位</option>
              </select>
            </SettingsRow>
            <SettingsRow
              label="分割完成后自动重建正式 3D VTK 表面"
              description="开启后由受管 Python VTK Worker 同步生成 LPS 三角网格并在阅片页 2×2 视口中自动展示。"
            >
              <SettingsSwitch
                checked={autoReconstruct3d}
                ariaLabel="分割完成后自动重建 3D 表面"
                onCheckedChange={setAutoReconstruct3d}
              />
            </SettingsRow>
            {backend === "http" ? (
              <SettingsRow
                label="远程 HTTP 模型服务地址"
                description="接受 NIfTI CT 并返回标定掩膜的自定义推理服务 URL。"
              >
                <Input
                  value={modelEndpoint}
                  onChange={(e) => setModelEndpoint(e.target.value)}
                  placeholder="http://127.0.0.1:43210"
                  className="h-8 w-64 font-mono text-xs"
                />
              </SettingsRow>
            ) : null}
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </div>
  )
}
