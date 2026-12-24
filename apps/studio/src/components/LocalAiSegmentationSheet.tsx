/**
 * Core-Governed Specialized Medical AI Segmentation Sheet (Phase 2 / B5).
 *
 * Strictly simple, zero permanent sidebar footprint, opened on demand from the Study Header
 * `AI 分割` pill, empty-prediction banner (`尝试 591 病灶模型`), or Inspector `图层` empty state.
 *
 * Uses authoritative Core operations (`ai.listModels`, `ai.prepareWeights`, `ai.runSegmentation`)
 * + Core SSE `/v1/events` 5-stage progress (zero blind 850ms polling for Core jobs) + automatic
 * reconnect to in-flight Core jobs after refresh + explicit human governance buttons
 * (`采用到草稿精修` & `提交人工审核`).
 */
import * as React from "react"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CpuIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileEditIcon,
  PlayIcon,
  RefreshCwIcon,
  SendIcon,
  SettingsIcon,
  ShieldCheckIcon,
  SquareIcon,
  UploadIcon,
  XIcon,
} from "lucide-react"
import {
  type AiListModelsOutput,
  type AiModelCatalogEntry,
  type AiProviderBackendId,
  type AiRunSegmentationOutput,
  AiRunSegmentationOutputSchema,
  type AlgorithmPredictionStatus,
  type ArtifactRef,
} from "@medical-spatial/contracts"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  AI_JOB_STAGES,
  mapAiJobPhaseToStageIndex,
  recommendAiModelForStudy,
} from "@/lib/studio-ai-comparison"
import { createStudioClient, formatArtifactRef } from "@/lib/studio-core"
import type { StudioConnectionConfig, StudioStudyItem } from "@/lib/studio-types"

export interface LocalAiActiveJobSummary {
  readonly jobId: string
  readonly kind: "core-segmentation" | "core-weights" | "case-script" | "download-model" | "install-runtime"
  readonly status: "queued" | "running" | "validating" | "cancelling" | "succeeded" | "failed" | "cancelled"
  readonly progress: number
  readonly phase: string
  readonly message: string
  readonly logs: readonly string[]
  readonly error: string | null
  readonly errorCode?: string | null
  readonly result?: AiRunSegmentationOutput | null
}

export interface AiRunCompletedOutcome {
  readonly segmentationRef: ArtifactRef
  readonly modelId: string
  readonly displayName: string
  readonly predictionStatus: AlgorithmPredictionStatus
  readonly segmentCount: number
  readonly nonEmptySegmentCount: number
  readonly emptySegmentCount: number
}

export interface LocalAiSegmentationSheetProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly study: StudioStudyItem
  readonly workspaceId: string
  readonly connection?: StudioConnectionConfig
  readonly fetchImpl?: typeof globalThis.fetch
  readonly readOnly: boolean
  readonly initialModelId?: string | null
  readonly onJobStateChange?: (job: LocalAiActiveJobSummary | null) => void
  readonly onSegmentationCompleted: (
    outcome?: AiRunCompletedOutcome,
  ) => Promise<void>
  readonly onAdoptCandidateToDraft?: (
    segmentationRef: ArtifactRef,
    modelLabel: string,
  ) => Promise<void>
  readonly onSubmitCandidateForReview?: (
    segmentationRef: ArtifactRef,
    modelLabel: string,
  ) => Promise<void>
  readonly onOpenImportSeg: () => void
  readonly onNavigateCases?: () => void
  readonly onOpenAiModelsSettings?: () => void
}

type ModelCategoryFilter = "all" | "liver" | "thorax" | "abdomen"

function formatVramGb(mb: number | null): string {
  if (mb === null || !Number.isFinite(mb)) return "—"
  return `${(mb / 1024).toFixed(1)} GB`
}

function isJobActiveStatus(status: LocalAiActiveJobSummary["status"]): boolean {
  return (
    status === "queued" ||
    status === "running" ||
    status === "validating" ||
    status === "cancelling"
  )
}

const JOB_STATUS_RANK: Readonly<Record<LocalAiActiveJobSummary["status"], number>> = {
  queued: 0,
  running: 1,
  validating: 2,
  cancelling: 3,
  succeeded: 4,
  failed: 4,
  cancelled: 4,
}

function mergeMonotonicJobStatus(
  prev: LocalAiActiveJobSummary["status"],
  incoming: LocalAiActiveJobSummary["status"] | undefined,
): LocalAiActiveJobSummary["status"] {
  if (!incoming) return prev
  return JOB_STATUS_RANK[incoming] >= JOB_STATUS_RANK[prev] ? incoming : prev
}

function mapEventTypeToStatus(
  eventType: string,
): LocalAiActiveJobSummary["status"] | undefined {
  switch (eventType) {
    case "job.queued":
      return "queued"
    case "job.started":
    case "job.progress":
      return "running"
    case "job.validating":
      return "validating"
    case "job.cancelling":
      return "cancelling"
    case "job.succeeded":
      return "succeeded"
    case "job.failed":
      return "failed"
    case "job.cancelled":
      return "cancelled"
    default:
      return undefined
  }
}

export function LocalAiSegmentationSheet({
  open,
  onClose,
  study,
  workspaceId,
  connection,
  fetchImpl,
  readOnly,
  initialModelId = null,
  onJobStateChange,
  onSegmentationCompleted,
  onAdoptCandidateToDraft,
  onSubmitCandidateForReview,
  onOpenImportSeg,
  onNavigateCases,
  onOpenAiModelsSettings,
}: LocalAiSegmentationSheetProps) {
  const fetchFn: typeof globalThis.fetch = React.useMemo(
    () => fetchImpl ?? ((...args) => globalThis.fetch(...args)),
    [fetchImpl],
  )
  const recommended = React.useMemo(() => recommendAiModelForStudy(study), [study])

  const client = React.useMemo(
    () =>
      connection
        ? createStudioClient({ ...connection, workspaceId }, fetchFn)
        : null,
    [connection, workspaceId, fetchFn],
  )

  const [modelsData, setModelsData] = React.useState<AiListModelsOutput | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [categoryFilter, setCategoryFilter] = React.useState<ModelCategoryFilter>("all")
  const [selectedModelId, setSelectedModelId] = React.useState<string>(
    initialModelId || recommended.modelId,
  )
  const [backend, setBackend] = React.useState<AiProviderBackendId>("totalsegmentator")
  const [device, setDevice] = React.useState<"auto" | "gpu" | "cpu">("auto")
  const [fallbackToCpu, setFallbackToCpu] = React.useState(true)
  const [autoReconstruct3d, setAutoReconstruct3d] = React.useState(false)
  const [activeJob, setActiveJob] = React.useState<LocalAiActiveJobSummary | null>(null)
  const [completedOutcome, setCompletedOutcome] =
    React.useState<AiRunCompletedOutcome | null>(null)
  const [governanceBusy, setGovernanceBusy] = React.useState<"draft" | "review" | null>(
    null,
  )
  const [governanceNotice, setGovernanceNotice] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (open) {
      setSelectedModelId(initialModelId || recommended.modelId)
      setGovernanceNotice(null)
    }
  }, [open, initialModelId, recommended.modelId])

  const onSegmentationCompletedRef = React.useRef(onSegmentationCompleted)
  onSegmentationCompletedRef.current = onSegmentationCompleted

  const reconnectActiveJob = React.useCallback(async () => {
    if (!client) return
    try {
      const wsInspect = await client.workspaceInspect({
        workspaceId,
        includeJobs: true,
      })
      const runningAiJob = wsInspect.activeJobs.find(
        (j) =>
          (j.operationId === "ai.runSegmentation" &&
            j.projectId === study.projectId) ||
          j.operationId === "ai.prepareWeights",
      )
      if (runningAiJob) {
        setActiveJob((prev) => {
          if (prev && prev.jobId === runningAiJob.jobId) {
            return {
              ...prev,
              status: mergeMonotonicJobStatus(prev.status, runningAiJob.status),
              progress: Math.max(
                prev.progress,
                runningAiJob.progress?.percent ?? prev.progress,
              ),
              phase: runningAiJob.progress?.phase ?? prev.phase,
              message: runningAiJob.progress?.message ?? prev.message,
            }
          }
          return {
            jobId: runningAiJob.jobId,
            kind:
              runningAiJob.operationId === "ai.prepareWeights"
                ? "core-weights"
                : "core-segmentation",
            status: runningAiJob.status,
            progress: runningAiJob.progress?.percent ?? 10,
            phase: runningAiJob.progress?.phase ?? runningAiJob.status,
            message:
              runningAiJob.progress?.message ?? "已自动续接后台 AI 任务…",
            logs: [],
            error: runningAiJob.error?.message ?? null,
            errorCode: runningAiJob.error?.code ?? null,
          }
        })
      }
    } catch {
      // Non-fatal if workspaceInspect isn't available to a scoped principal
    }
  }, [client, workspaceId, study.projectId])

  const loadModelsAndReconnect = React.useCallback(async () => {
    if (!client) return
    setLoading(true)
    setError(null)
    try {
      const listed = await client.ai.listModels({
        workspaceId,
        includeDisabled: true,
      })
      setModelsData(listed)

      setBackend(
        listed.runtime.totalsegmentatorInstalled
          ? listed.config.backend
          : listed.config.backend === "http"
            ? "http"
            : "heuristic-smoke",
      )
      setDevice(listed.config.device)
      setAutoReconstruct3d(listed.config.autoReconstruct3d)

      const enabledModels = listed.models.filter((m) => m.enabled)
      const preferred =
        (initialModelId && enabledModels.find((m) => m.id === initialModelId)?.id) ||
        (recommended.category === "thorax" &&
          enabledModels.find((m) => m.id === recommended.modelId)?.id) ||
        enabledModels.find((m) => m.id === recommended.modelId)?.id ||
        enabledModels.find((m) => m.id === listed.config.defaultModelId)?.id ||
        enabledModels[0]?.id
      if (preferred) {
        setSelectedModelId(preferred)
      }

      // Reconnect seamlessly to any in-flight Core AI job after browser refresh!
      await reconnectActiveJob()
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "无法加载 Core AI 模型目录",
      )
    } finally {
      setLoading(false)
    }
  }, [
    client,
    workspaceId,
    initialModelId,
    recommended.category,
    recommended.modelId,
    reconnectActiveJob,
  ])

  const loadModelsRef = React.useRef(loadModelsAndReconnect)
  loadModelsRef.current = loadModelsAndReconnect

  // Reconnect active Core AI job on study mount/refresh even when sheet is closed (restores topbar pill!)
  React.useEffect(() => {
    void reconnectActiveJob()
  }, [reconnectActiveJob])

  React.useEffect(() => {
    if (open) {
      void loadModelsAndReconnect()
    }
  }, [open, loadModelsAndReconnect])

  React.useEffect(() => {
    onJobStateChange?.(activeJob)
  }, [activeJob, onJobStateChange])

  // Subscribe to Core SSE `/v1/events` for live 5-stage progress (zero blind 850ms polling!).
  // Keyed ONLY on jobId, active-boolean, kind, workspaceId, projectId — NEVER on activeJob.status!
  const activeJobId = activeJob?.jobId ?? null
  const activeJobKind = activeJob?.kind ?? null
  const activeJobIsRunning = Boolean(
    activeJob && isJobActiveStatus(activeJob.status),
  )
  const lastSeqRef = React.useRef<number>(0)

  React.useEffect(() => {
    if (!client || !activeJobId || !activeJobKind || !activeJobIsRunning) {
      return
    }
    const targetJobId = activeJobId
    const targetKind = activeJobKind
    const ac = new AbortController()
    let finalized = false
    lastSeqRef.current = 0

    const applyTerminalOrLatestJob = async (): Promise<boolean> => {
      if (finalized || ac.signal.aborted) return true
      try {
        const latest = await client.getJob(targetJobId, {
          workspaceId,
          signal: ac.signal,
        })
        if (ac.signal.aborted) return true

        let parsedResult: AiRunSegmentationOutput | null = null
        if (
          latest.status === "succeeded" &&
          targetKind === "core-segmentation" &&
          latest.result
        ) {
          const parsed = AiRunSegmentationOutputSchema.safeParse(latest.result)
          if (parsed.success) {
            parsedResult = parsed.data
          } else {
            setError("AI 分割返回结果格式校验失败，请检查 Core 任务记录。")
          }
        }

        setActiveJob((prev) => ({
          jobId: latest.jobId,
          kind: targetKind,
          status: mergeMonotonicJobStatus(
            prev?.jobId === latest.jobId ? prev.status : "queued",
            latest.status,
          ),
          progress:
            latest.status === "succeeded"
              ? 100
              : (latest.progress?.percent ?? prev?.progress ?? 0),
          phase: latest.progress?.phase ?? latest.status,
          message:
            latest.progress?.message ??
            (latest.status === "succeeded"
              ? "AI 任务已完成"
              : latest.error?.message ?? latest.status),
          logs: prev?.logs ?? [],
          error: latest.error?.message ?? null,
          errorCode: latest.error?.code ?? null,
          result: parsedResult,
        }))

        if (
          latest.status === "succeeded" ||
          latest.status === "failed" ||
          latest.status === "cancelled"
        ) {
          finalized = true
          if (latest.status === "succeeded") {
            if (targetKind === "core-weights") {
              await loadModelsRef.current()
            } else if (parsedResult) {
              const outcome: AiRunCompletedOutcome = {
                segmentationRef: parsedResult.segmentation,
                modelId: parsedResult.modelId,
                displayName: parsedResult.displayName,
                predictionStatus: parsedResult.predictionStatus,
                segmentCount: parsedResult.segmentCount,
                nonEmptySegmentCount: parsedResult.nonEmptySegmentCount,
                emptySegmentCount: parsedResult.emptySegmentCount,
              }
              setCompletedOutcome(outcome)
              await onSegmentationCompletedRef.current(outcome)
            } else {
              await onSegmentationCompletedRef.current()
            }
          }
          return true
        }
        return false
      } catch {
        return false
      }
    }

    void (async () => {
      let attempts = 0
      const maxReconnectAttempts = 5
      while (!finalized && !ac.signal.aborted && attempts <= maxReconnectAttempts) {
        attempts += 1
        try {
          for await (const msg of client.subscribeEvents({
            workspaceId,
            projectId:
              targetKind === "core-segmentation" ? study.projectId : undefined,
            ...(lastSeqRef.current > 0 ? { afterSeq: lastSeqRef.current } : {}),
            follow: true,
            reconnect: false,
            signal: ac.signal,
          })) {
            if (ac.signal.aborted || finalized) break
            if (msg.kind !== "event") continue
            const evt = msg.event
            if (typeof evt.sequence === "number" && evt.sequence > lastSeqRef.current) {
              lastSeqRef.current = evt.sequence
            }
            const evtJobId =
              evt.jobId ??
              (typeof evt.payload.jobId === "string" ? evt.payload.jobId : null)
            if (evtJobId !== targetJobId) continue

            const prog = evt.payload.progress as
              | { percent?: number; phase?: string; message?: string }
              | undefined
            const statusFromPayload =
              (typeof evt.payload.status === "string"
                ? (evt.payload.status as LocalAiActiveJobSummary["status"])
                : undefined) ?? mapEventTypeToStatus(evt.eventType)

            if (
              evt.eventType === "job.succeeded" ||
              evt.eventType === "job.failed" ||
              evt.eventType === "job.cancelled"
            ) {
              await applyTerminalOrLatestJob()
              break
            }

            setActiveJob((prev) => {
              if (!prev || prev.jobId !== targetJobId) return prev
              const nextStatus = mergeMonotonicJobStatus(
                prev.status,
                statusFromPayload,
              )
              return {
                ...prev,
                status: nextStatus,
                progress:
                  typeof prog?.percent === "number"
                    ? Math.max(prev.progress, prog.percent)
                    : prev.progress,
                phase: prog?.phase ?? prev.phase,
                message: prog?.message ?? prev.message,
              }
            })
          }
        } catch {
          // Stream dropped or unavailable; reconcile authoritative Core job below
        }

        if (finalized || ac.signal.aborted) break
        const done = await applyTerminalOrLatestJob()
        if (done || finalized || ac.signal.aborted) break
        await new Promise((r) => window.setTimeout(r, Math.min(2000, 300 * attempts)))
      }
    })()

    return () => {
      ac.abort()
    }
  }, [
    activeJobId,
    activeJobIsRunning,
    activeJobKind,
    client,
    workspaceId,
    study.projectId,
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

  const jobRunning = Boolean(activeJob && isJobActiveStatus(activeJob.status))
  const currentStageIdx = activeJob
    ? mapAiJobPhaseToStageIndex(activeJob.phase, activeJob.status)
    : -1

  const handlePrepareWeights = async (modelId: string) => {
    if (!client) return
    setError(null)
    try {
      const handle = await client.ai.prepareWeights(
        { modelId, verifyOnly: false },
        { workspaceId },
      )
      setActiveJob({
        jobId: handle.jobId,
        kind: "core-weights",
        status: handle.status,
        progress: 5,
        phase: "weights",
        message: `正在准备并校验 ${modelId} 权重…`,
        logs: [],
        error: null,
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleRunSegmentation = async (overrideDevice?: "auto" | "gpu" | "cpu") => {
    if (!client) return
    setError(null)
    setCompletedOutcome(null)
    setGovernanceNotice(null)
    const effectiveDevice = overrideDevice ?? device
    try {
      const handle = await client.ai.runSegmentation(
        {
          volume: study.volumeRef,
          modelId: selectedModelId,
          backend,
          device: effectiveDevice,
          fallbackToCpu,
          resultMode: "derived-segmentation-set",
          autoReconstruct3d,
        },
        { workspaceId, projectId: study.projectId },
      )
      setActiveJob({
        jobId: handle.jobId,
        kind: "core-segmentation",
        status: handle.status,
        progress: 4,
        phase: "preparing",
        message: `已提交 Core AI 分割任务 (${selectedModelId})…`,
        logs: [],
        error: null,
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCancelJob = async () => {
    if (!activeJob || !client) return
    try {
      const cancelled = await client.cancelJob(activeJob.jobId, { workspaceId })
      setActiveJob((prev) =>
        prev
          ? {
              ...prev,
              status: cancelled.status,
              phase: "cancelled",
              message: "已请求终止推理进程树…",
            }
          : null,
      )
    } catch {
      // ignore
    }
  }

  const handleAdoptDraftClick = async () => {
    if (!completedOutcome || !onAdoptCandidateToDraft) return
    setGovernanceBusy("draft")
    setGovernanceNotice(null)
    try {
      await onAdoptCandidateToDraft(
        completedOutcome.segmentationRef,
        completedOutcome.displayName,
      )
      setGovernanceNotice("已采用到可编辑草稿，可立即在 2D/MPR 中精修。")
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setGovernanceBusy(null)
    }
  }

  const handleSubmitReviewClick = async () => {
    if (!completedOutcome || !onSubmitCandidateForReview) return
    setGovernanceBusy("review")
    setGovernanceNotice(null)
    try {
      await onSubmitCandidateForReview(
        completedOutcome.segmentationRef,
        completedOutcome.displayName,
      )
      setGovernanceNotice("已提交至人工审核队列（批准/驳回严格由人类裁决）。")
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setGovernanceBusy(null)
    }
  }

  const formatDatasetStatusLabel = (model: AiModelCatalogEntry): string =>
    model.requiredDatasets
      .map((d) => `${d.taskId}${d.ready ? "✓" : "○"}`)
      .join("+")

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="专用医学 AI 自动分割"
      data-testid="local-ai-seg-sheet"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[88vh] w-[552px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-2xl"
      >
        {/* Header (48px) */}
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
          <div className="flex min-w-0 items-center gap-2">
            <CpuIcon className="size-4 shrink-0 text-warm-clay" aria-hidden="true" />
            <h2 className="truncate text-sm font-semibold">专用医学 AI 分割</h2>
            {modelsData ? (
              <div className="hidden items-center gap-1 sm:flex">
                <Badge
                  variant={modelsData.runtime.cudaAvailable ? "secondary" : "outline"}
                  className="h-4 px-1.5 font-mono text-[9.5px]"
                  data-testid="ai-sheet-gpu-badge"
                >
                  {modelsData.runtime.cudaAvailable
                    ? `GPU ${formatVramGb(modelsData.runtime.freeVramMb)}/${formatVramGb(modelsData.runtime.totalVramMb)}`
                    : "CPU 模式"}
                </Badge>
                <Badge
                  variant="outline"
                  className="h-4 px-1.5 font-mono text-[9.5px]"
                >
                  槽位 {modelsData.runtime.activeGpuJobs}/{modelsData.runtime.gpuConcurrencyLimit}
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
              aria-label="刷新模型与权重状态"
              onClick={() => void loadModelsAndReconnect()}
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
          {/* Structured Study Recommendation Banner */}
          <div
            className="space-y-1.5 rounded-xl border border-border bg-muted/35 px-3 py-2"
            data-testid="ai-structured-recommendation"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate font-medium text-foreground">{study.name}</div>
                <div className="font-mono text-[10.5px] text-muted-foreground">
                  {recommended.signals.modality} · {recommended.signals.intensityUnit} · Z{" "}
                  {recommended.signals.zCoverageMm.toFixed(0)} mm · {study.dimensionsXYZ.join("×")}
                </div>
              </div>
              <Badge variant="outline" className="shrink-0 font-mono text-[10px]">
                {study.segmentations.length > 0
                  ? `${study.segmentations.length} 份分割`
                  : "仅影像"}
              </Badge>
            </div>
            <div className="text-[11px] text-warm-clay">{recommended.reason}</div>
          </div>

          {/* Model Selection Radio List */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11px] font-semibold text-muted-foreground">
                选择模型（含 Dataset 591 病灶专检）
              </div>
              <div className="flex items-center gap-1" role="tablist" aria-label="按部位筛选模型">
                {(
                  [
                    { id: "all", label: "全部" },
                    { id: "liver", label: "肝脏与病灶" },
                    { id: "thorax", label: "胸部" },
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
              <div
                className="flex items-center justify-between rounded-lg bg-emerald-500/8 px-2.5 py-1 text-[10.5px] text-emerald-800 dark:text-emerald-300"
                data-testid="ai-sheet-gpu-telemetry"
              >
                <span className="truncate">
                  {modelsData.runtime.gpuName}
                  {modelsData.runtime.freeVramMb !== null
                    ? ` · 可用显存 ${formatVramGb(modelsData.runtime.freeVramMb)} / ${formatVramGb(modelsData.runtime.totalVramMb)}`
                    : ""}
                </span>
                <span className="shrink-0 font-mono text-[10px]">
                  并发上限 {modelsData.runtime.gpuConcurrencyLimit}
                </span>
              </div>
            ) : null}

            {modelsData ? (
              <div className="space-y-1.5" data-testid="local-ai-seg-models-list">
                {modelsData.models
                  .filter(
                    (m) =>
                      m.enabled &&
                      (categoryFilter === "all" || m.category === categoryFilter),
                  )
                  .map((m) => {
                    const selected = selectedModelId === m.id
                    const isRecommended = recommended.modelId === m.id
                    const estSec =
                      modelsData.runtime.cudaAvailable && device !== "cpu"
                        ? m.estimatedSecondsGpu
                        : m.estimatedSecondsCpu
                    return (
                      <div
                        key={m.id}
                        data-testid={`ai-model-option-${m.id}`}
                        onClick={() => setSelectedModelId(m.id)}
                        className={`flex cursor-pointer items-start justify-between gap-2.5 rounded-xl border px-3 py-2 transition-colors ${
                          selected
                            ? "border-brand-clay bg-selected-clay/50"
                            : "border-border bg-background hover:bg-muted/40"
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-foreground">
                            {m.displayName || m.label}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            <Badge variant="outline" className="h-4 px-1.5 text-[9.5px] font-normal">
                              {m.organLabel}
                            </Badge>
                            <Badge
                              variant={m.nonCommercial ? "outline" : "secondary"}
                              className="h-4 px-1.5 font-mono text-[9.5px]"
                              data-testid={`ai-model-license-${m.id}`}
                            >
                              {m.nonCommercial ? "非商业学术" : m.license}
                            </Badge>
                            <Badge variant="outline" className="h-4 px-1.5 font-mono text-[9.5px]">
                              {formatDatasetStatusLabel(m)}
                            </Badge>
                            {estSec ? (
                              <span className="font-mono text-[9.5px] text-muted-foreground">
                                ~{estSec}s
                              </span>
                            ) : null}
                            {isRecommended ? (
                              <Badge variant="secondary" className="h-4 px-1.5 text-[9.5px]">
                                推荐
                              </Badge>
                            ) : null}
                          </div>
                          <p className="mt-1 text-[10.5px] text-muted-foreground">
                            {m.description}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
                          {m.weightsReady ? (
                            <span
                              className="inline-flex items-center gap-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300"
                              data-testid={`ai-model-weights-ready-${m.id}`}
                            >
                              <CheckCircle2Icon className="size-3.5" />
                              权重就绪
                            </span>
                          ) : !readOnly ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={jobRunning}
                              data-testid={`ai-model-prepare-btn-${m.id}`}
                              onClick={(e) => {
                                e.stopPropagation()
                                void handlePrepareWeights(m.id)
                              }}
                              className="h-6 px-2 text-[10.5px]"
                            >
                              <DownloadIcon className="mr-1 size-3" />
                              预下载
                            </Button>
                          ) : (
                            <span className="text-[10px] text-muted-foreground">需权重</span>
                          )}
                        </div>
                      </div>
                    )
                  })}
              </div>
            ) : loading ? (
              <div className="rounded-xl border border-dashed border-border py-6 text-center text-muted-foreground">
                正在读取 Core AI 模型目录与实时显存状态…
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-border px-3 py-4 text-center text-muted-foreground">
                无法连接 Core AI 模型服务。
              </div>
            )}
          </div>


          {/* Execution Options */}
          <div className="grid grid-cols-2 gap-2.5">
            <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
              <span>推理后端</span>
              <select
                value={backend}
                onChange={(e) =>
                  setBackend(e.target.value as AiProviderBackendId)
                }
                data-testid="local-ai-seg-backend-select"
                className="h-8 rounded-lg border border-input bg-background px-2 text-xs text-foreground"
              >
                {(
                  modelsData?.backends.filter(
                    (b) =>
                      b.id === "totalsegmentator" ||
                      b.id === "heuristic-smoke" ||
                      b.id === "http",
                  ) ?? [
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

          <div className="flex flex-wrap items-center gap-4">
            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-foreground">
              <input
                type="checkbox"
                checked={fallbackToCpu}
                onChange={(e) => setFallbackToCpu(e.target.checked)}
                className="accent-brand-clay"
              />
              <span>显存不足时自动回退 CPU</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-foreground">
              <input
                type="checkbox"
                checked={autoReconstruct3d}
                onChange={(e) => setAutoReconstruct3d(e.target.checked)}
                className="accent-brand-clay"
              />
              <span>完成后自动重建 3D 表面</span>
            </label>
          </div>

          {/* Core SSE 5-Stage Progress Strip */}
          {activeJob ? (
            <div
              className="rounded-xl border border-sky-500/40 bg-sky-500/10 p-3 text-[11px]"
              data-testid="ai-job-sse-progress"
              data-job-status={activeJob.status}
              data-stage-index={String(currentStageIdx)}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">
                  {activeJob.status === "succeeded"
                    ? "Core AI 任务已完成 ✓"
                    : activeJob.status === "failed"
                      ? "任务失败"
                      : activeJob.status === "cancelled"
                        ? "已终止"
                        : `${AI_JOB_STAGES[Math.max(0, currentStageIdx)]?.label ?? activeJob.phase}…`}
                </span>
                <div className="flex items-center gap-2">
                  <span className="font-mono">{Math.round(activeJob.progress)}%</span>
                  {jobRunning ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="ai-job-cancel-btn"
                      onClick={() => void handleCancelJob()}
                      className="h-5 px-1.5 text-[10px]"
                    >
                      <SquareIcon className="mr-0.5 size-2.5 fill-current" />
                      取消
                    </Button>
                  ) : null}
                </div>
              </div>

              {/* 5-stage visual progress pills */}
              <div
                className="mt-2 grid grid-cols-5 gap-1"
                data-testid="ai-job-5stage-bar"
              >
                {AI_JOB_STAGES.map((stage, idx) => {
                  const done =
                    activeJob.status === "succeeded" || idx < currentStageIdx
                  const active = jobRunning && idx === currentStageIdx
                  return (
                    <div
                      key={stage.id}
                      data-stage={stage.id}
                      data-state={done ? "done" : active ? "active" : "pending"}
                      className={`rounded px-1.5 py-0.5 text-center text-[9.5px] font-medium transition-colors ${
                        done
                          ? "bg-emerald-500/20 text-emerald-800 dark:text-emerald-300"
                          : active
                            ? "bg-brand-clay text-white"
                            : "bg-muted/70 text-muted-foreground"
                      }`}
                    >
                      {stage.label}
                    </div>
                  )
                })}
              </div>

              <div className="mt-1.5 truncate text-[10.5px] text-muted-foreground">
                {activeJob.error || activeJob.message}
              </div>

              {activeJob.status === "failed" &&
              activeJob.errorCode === "LIMIT_EXCEEDED" &&
              !readOnly ? (
                <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5">
                  <span className="text-[10.5px] text-amber-900 dark:text-amber-200">
                    GPU 显存不足 (LIMIT_EXCEEDED)，可立即改用 CPU 执行。
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="ai-oom-retry-cpu-btn"
                    onClick={() => void handleRunSegmentation("cpu")}
                  >
                    改用 CPU 重试
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Completed AI Candidate Governance Card (Adopt to Draft / Submit Human Review — NEVER auto-approve!) */}
          {completedOutcome ? (
            <div
              className="space-y-2 rounded-xl border border-emerald-500/40 bg-emerald-500/8 p-3 text-[11px]"
              data-testid="ai-completed-candidate-card"
              data-prediction-status={completedOutcome.predictionStatus}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-semibold text-foreground">
                  {completedOutcome.predictionStatus === "empty" ? (
                    <AlertTriangleIcon className="size-3.5 text-amber-500" />
                  ) : (
                    <ShieldCheckIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                  )}
                  <span>
                    候选分割已入库 · {formatArtifactRef(completedOutcome.segmentationRef)}
                  </span>
                </div>
                <Badge variant="outline" className="h-4 px-1.5 font-mono text-[9.5px]">
                  {completedOutcome.predictionStatus === "empty"
                    ? "合法空预测 (0 体素)"
                    : `${completedOutcome.nonEmptySegmentCount}/${completedOutcome.segmentCount} 非空结构`}
                </Badge>
              </div>
              <p className="text-[10.5px] text-muted-foreground">
                AI 候选始终保持未认可状态，请按临床治理流程进入草稿精修或提交人工复核：
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {onAdoptCandidateToDraft ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={readOnly || governanceBusy !== null}
                    data-testid="ai-adopt-to-draft-btn"
                    onClick={() => void handleAdoptDraftClick()}
                  >
                    <FileEditIcon className="mr-1 size-3" />
                    {governanceBusy === "draft" ? "创建草稿中…" : "采用到草稿精修"}
                  </Button>
                ) : null}
                {onSubmitCandidateForReview ? (
                  <Button
                    type="button"
                    size="xs"
                    disabled={readOnly || governanceBusy !== null}
                    data-testid="ai-submit-review-btn"
                    onClick={() => void handleSubmitReviewClick()}
                  >
                    <SendIcon className="mr-1 size-3" />
                    {governanceBusy === "review" ? "提交审核中…" : "提交人工审核"}
                  </Button>
                ) : null}
              </div>
              {governanceNotice ? (
                <div
                  className="text-[10.5px] text-emerald-700 dark:text-emerald-300"
                  data-testid="ai-governance-notice"
                >
                  {governanceNotice}
                </div>
              ) : null}
            </div>
          ) : null}

          {error ? (
            <div
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-[11px] text-destructive"
              data-testid="ai-sheet-error"
            >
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
              导入 SEG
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
                模型设置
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
                研究目录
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
            <PlayIcon className="mr-1 size-3.5" />
            {jobRunning ? "AI 推理中…" : "开始 AI 分割"}
          </Button>
        </div>
      </div>
    </div>
  )
}
