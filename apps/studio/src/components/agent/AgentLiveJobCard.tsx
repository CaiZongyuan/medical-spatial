import * as React from "react"
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CpuIcon,
  DownloadIcon,
  SquareIcon,
  TerminalIcon,
  XCircleIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"

export interface AgentLiveJobState {
  readonly jobId?: string
  readonly kind: "segment" | "download-model" | "install-runtime"
  readonly title: string
  readonly status:
    | "queued"
    | "running"
    | "validating"
    | "cancelling"
    | "succeeded"
    | "failed"
    | "cancelled"
  readonly progress: number
  readonly phase: string
  readonly message: string
  readonly logs: readonly string[]
  readonly startedAtMs?: number
}

const SEGMENT_STAGES = [
  { id: "preparing", label: "准备影像" },
  { id: "weights", label: "校验权重" },
  { id: "inferring", label: "模型推理" },
  { id: "publishing", label: "Core入库" },
  { id: "reconstructing", label: "3D重建" },
] as const

function resolveStageIndex(phase: string, status: AgentLiveJobState["status"]): number {
  if (status === "succeeded") return SEGMENT_STAGES.length
  const p = phase.toLowerCase()
  if (p.includes("reconstruct") || p.includes("done")) return 4
  if (p.includes("publish") || p.includes("validat") || p.includes("import")) return 3
  if (p.includes("infer") || p.includes("predict") || p.includes("resampl") || p.includes("saving")) return 2
  if (p.includes("weight") || p.includes("load") || p.includes("download") || p.includes("verif")) return 1
  return 0
}

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return m > 0 ? `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${s}s`
}

export function AgentLiveJobCard({
  job,
  onCancel,
}: {
  readonly job: AgentLiveJobState
  readonly onCancel?: (jobId: string) => void
}) {
  const running =
    job.status === "queued" ||
    job.status === "running" ||
    job.status === "validating" ||
    job.status === "cancelling"
  const [logsExpanded, setLogsExpanded] = React.useState(running)
  const [nowMs, setNowMs] = React.useState(() => Date.now())
  const logRef = React.useRef<HTMLPreElement | null>(null)

  React.useEffect(() => {
    if (running) setLogsExpanded(true)
  }, [running])

  React.useEffect(() => {
    if (!running || !job.startedAtMs) return
    const t = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [running, job.startedAtMs])

  React.useEffect(() => {
    if (logsExpanded && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight
    }
  }, [job.logs.length, logsExpanded])

  const activeStage = resolveStageIndex(job.phase, job.status)
  const elapsedLabel = job.startedAtMs ? formatElapsed(nowMs - job.startedAtMs) : null

  return (
    <div
      data-testid="agent-live-job-card"
      className={`rounded-xl border p-2.5 text-[11px] ${
        job.status === "failed"
          ? "border-destructive/40 bg-destructive/8"
          : job.status === "succeeded"
            ? "border-emerald-500/35 bg-emerald-500/8"
            : "border-sky-500/40 bg-sky-500/8"
      }`}
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-semibold text-foreground">
          {job.status === "succeeded" ? (
            <CheckCircle2Icon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          ) : job.status === "failed" ? (
            <XCircleIcon className="size-3.5 shrink-0 text-destructive" />
          ) : job.kind === "download-model" ? (
            <DownloadIcon className="size-3.5 shrink-0 animate-pulse text-warm-clay" />
          ) : (
            <CpuIcon className="size-3.5 shrink-0 animate-pulse text-warm-clay" />
          )}
          <span className="truncate">{job.title}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {elapsedLabel ? (
            <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
              {elapsedLabel}
            </span>
          ) : null}
          <span className="font-mono text-[10.5px] font-semibold tabular-nums">
            {Math.round(job.progress)}%
          </span>
          {running && job.jobId && onCancel ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onCancel(job.jobId!)}
              className="h-5 px-1.5 text-[9.5px]"
            >
              <SquareIcon className="mr-0.5 size-2 fill-current" />
              停止
            </Button>
          ) : null}
        </div>
      </div>

      {/* 5-Stage Pill Stepper for Segmentation Jobs */}
      {job.kind === "segment" ? (
        <div className="mt-2 grid grid-cols-5 gap-1 text-center font-mono text-[9px]">
          {SEGMENT_STAGES.map((st, idx) => {
            const done = idx < activeStage
            const current = idx === activeStage && running
            return (
              <div
                key={st.id}
                className={`rounded px-1 py-0.5 transition-colors ${
                  done
                    ? "bg-emerald-500/20 text-emerald-800 dark:text-emerald-300"
                    : current
                      ? "bg-brand-clay/20 font-semibold text-warm-clay"
                      : "bg-muted/60 text-muted-foreground"
                }`}
              >
                {done ? "✓ " : ""}
                {st.label}
              </div>
            )
          })}
        </div>
      ) : null}

      {/* Progress Bar */}
      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={`h-full transition-all duration-300 ${
            job.status === "failed"
              ? "bg-destructive"
              : job.status === "succeeded"
                ? "bg-emerald-500"
                : "bg-brand-clay"
          }`}
          style={{ width: `${Math.max(4, Math.min(100, job.progress))}%` }}
        />
      </div>

      {/* Live Status Message */}
      <div className="mt-1.5 text-[10.5px] leading-snug text-foreground/90">
        {job.message}
      </div>

      {/* Auto-Expanded Real-Time UTF-8 Log Stream */}
      {job.logs.length > 0 ? (
        <div className="mt-2">
          <button
            type="button"
            onClick={() => setLogsExpanded((v) => !v)}
            className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground"
          >
            {logsExpanded ? (
              <ChevronDownIcon className="size-3" />
            ) : (
              <ChevronRightIcon className="size-3" />
            )}
            <TerminalIcon className="size-2.5" />
            <span>
              {running ? "实时加载与推理日志" : "查看执行日志"} ({job.logs.length} 行)
            </span>
          </button>
          {logsExpanded ? (
            <pre
              ref={logRef}
              data-testid="agent-live-job-logs"
              className="mt-1 max-h-36 overflow-y-auto rounded-lg bg-[#0f1115] p-2 font-mono text-[9.5px] leading-relaxed whitespace-pre-wrap text-zinc-200"
            >
              {job.logs.slice(-18).join("\n")}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
