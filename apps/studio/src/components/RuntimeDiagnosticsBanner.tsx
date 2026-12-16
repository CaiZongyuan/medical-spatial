import {
  ActivityIcon,
  AlertTriangleIcon,
  RefreshCwIcon,
  WrenchIcon,
} from "lucide-react"
import type { HealthResponse, JobRecord } from "@medical-spatial/contracts"
import { sanitizePublicMessage } from "@medical-spatial/contracts"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"

export interface WorkerRecoveryBannerProps {
  readonly health: HealthResponse | null
  readonly explicitWorkerError?: string | null
  readonly isRecovering: boolean
  readonly isRechecking: boolean
  readonly onRecoverWorker: () => void
  readonly onRecheckHealth: () => void
}

export function WorkerRecoveryBanner({
  health,
  explicitWorkerError = null,
  isRecovering,
  isRechecking,
  onRecoverWorker,
  onRecheckHealth,
}: WorkerRecoveryBannerProps) {
  const worker = health?.data.worker
  const isWorkerDown =
    Boolean(explicitWorkerError) ||
    (worker !== undefined && worker.status !== "ok")

  if (!isWorkerDown) return null

  const detail = sanitizePublicMessage(
    explicitWorkerError ??
      worker?.degradedReason?.message ??
      "Python 空间计算子进程当前不可用或已退出。",
    "Python 空间计算子进程当前不可用或已退出。",
  )

  return (
    <Alert
      variant="destructive"
      role="alert"
      data-testid="worker-unavailable-banner"
      data-worker-status={worker?.status ?? "unavailable"}
      className="rounded-xl border-amber-500/50 bg-amber-500/10 text-foreground"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0 flex-1 space-y-1">
            <AlertTitle className="flex flex-wrap items-center gap-2 text-sm font-semibold">
              <span>Python 空间计算 Worker 不可用</span>
              <Badge
                variant="outline"
                className="border-amber-500/50 font-mono text-[10px] text-amber-700 dark:text-amber-300"
              >
                WORKER_UNAVAILABLE
              </Badge>
            </AlertTitle>
            <AlertDescription className="space-y-1 text-xs text-muted-foreground">
              <p>{detail}</p>
              <p>
                恢复建议：点击“恢复 Worker”拉起受管 Python 空间引擎，或确认{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">
                  engine/spatial/.venv
                </code>{" "}
                依赖完整。在此期间仍可浏览已有切片、空间评论与审核历史；导入、体积计算与 3D 表面重建需待 Worker 恢复。
              </p>
            </AlertDescription>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={isRecovering || isRechecking}
            data-testid="worker-recover-btn"
            onClick={onRecoverWorker}
          >
            <WrenchIcon
              data-icon="inline-start"
              className={isRecovering ? "animate-spin" : undefined}
            />
            {isRecovering ? "正在恢复…" : "恢复 Worker"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={isRecovering || isRechecking}
            data-testid="worker-recheck-btn"
            onClick={onRecheckHealth}
          >
            <RefreshCwIcon
              data-icon="inline-start"
              className={isRechecking ? "animate-spin" : undefined}
            />
            重新检查状态
          </Button>
        </div>
      </div>
    </Alert>
  )
}

export interface RecoveredCoreJobsBannerProps {
  readonly activeJobs: readonly JobRecord[]
  readonly isRefreshing: boolean
  readonly onRefreshJobs: () => void
}

export function RecoveredCoreJobsBanner({
  activeJobs,
  isRefreshing,
  onRefreshJobs,
}: RecoveredCoreJobsBannerProps) {
  if (activeJobs.length === 0) return null

  return (
    <div
      role="status"
      data-testid="recovered-core-jobs-banner"
      data-job-count={String(activeJobs.length)}
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-sky-500/35 bg-sky-500/10 px-3.5 py-2 text-xs"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <ActivityIcon className="size-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
        <span className="font-semibold text-foreground">
          已从 Core 恢复 {activeJobs.length} 个进行中任务
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {activeJobs.slice(0, 4).map((job) => (
            <Badge
              key={job.jobId}
              variant="secondary"
              data-testid={`recovered-job-${job.jobId}`}
              className="font-mono text-[10px]"
            >
              {job.operationId} · {job.jobId} ({job.status})
            </Badge>
          ))}
        </div>
      </div>
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={isRefreshing}
        data-testid="recovered-jobs-refresh-btn"
        onClick={onRefreshJobs}
      >
        <RefreshCwIcon
          data-icon="inline-start"
          className={isRefreshing ? "animate-spin" : undefined}
        />
        刷新任务
      </Button>
    </div>
  )
}
