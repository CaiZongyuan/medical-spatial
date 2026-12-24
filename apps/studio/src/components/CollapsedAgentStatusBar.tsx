import * as React from "react"
import {
  ActivityIcon,
  AlertTriangleIcon,
  CheckCircle2Icon,
  CompassIcon,
  CpuIcon,
  EyeIcon,
  FileEditIcon,
  HandIcon,
  PanelRightOpenIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  SparklesIcon,
  SquareIcon,
  WifiOffIcon,
} from "lucide-react"
import type { ViewShareAuthorizationBadge } from "@medical-spatial/contracts"
import { usePersistentLayer } from "@/components/agent/use-persistent-layer"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  type AgentActivityPhase,
  type AgentPresenceState,
  isTerminalRunStatus,
} from "@/lib/agent-presence-store"

export interface CollapsedAgentStatusBarProps {
  readonly state: AgentPresenceState
  readonly onExpandPanel: () => void
  readonly onStopRun: () => void
  readonly onToggleReducedMotion: () => void
  readonly onTriggerResync?: () => void
  readonly canReturnToPreviousView?: boolean
  readonly savedReturnSliceIndex?: number | null
  readonly authorizationBadge?: ViewShareAuthorizationBadge
  readonly onReturnToPreviousView?: () => void
}

function PhaseIcon({ phase }: { readonly phase: AgentActivityPhase }) {
  switch (phase) {
    case "perceive":
      return <EyeIcon className="size-3.5 shrink-0" aria-hidden="true" />
    case "navigate":
      return <CompassIcon className="size-3.5 shrink-0" aria-hidden="true" />
    case "draft":
      return <FileEditIcon className="size-3.5 shrink-0" aria-hidden="true" />
    case "compute":
      return <CpuIcon className="size-3.5 shrink-0" aria-hidden="true" />
    case "verify":
      return <CheckCircle2Icon className="size-3.5 shrink-0" aria-hidden="true" />
    case "approval":
      return <ShieldAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />
    case "revert":
      return <RotateCcwIcon className="size-3.5 shrink-0" aria-hidden="true" />
    case "idle":
    default:
      return <ActivityIcon className="size-3.5 shrink-0" aria-hidden="true" />
  }
}

function phaseBadgeTone(state: AgentPresenceState): string {
  if (state.connectionState !== "connected") {
    return "border-destructive/50 bg-destructive/15 text-destructive"
  }
  if (state.stopLifecycle === "stopping") {
    return "border-amber-500/60 bg-amber-500/20 text-amber-900 dark:text-amber-200"
  }
  if (state.displayPhase === "approval") {
    return "border-warm-clay/60 bg-selected-clay text-warm-clay"
  }
  if (state.runStatus === "cancelled" || state.runStatus === "failed") {
    return "border-border bg-muted text-muted-foreground"
  }
  if (state.displayPhase === "idle") {
    return "border-border bg-muted/70 text-muted-foreground"
  }
  return "border-sky-500/40 bg-sky-500/15 text-sky-900 dark:text-sky-200"
}

function formatElapsedShort(elapsedMs: number): string {
  const sec = elapsedMs / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const min = Math.floor(sec / 60)
  const rem = Math.round(sec % 60)
  return `${min}m${rem}s`
}

/**
 * Compact status bar displayed strictly OUTSIDE the medical viewport whenever
 * the right Inspector/Agent sidebar is collapsed (MS-44 / UX-01.b, Plan §11.4).
 *
 * Always exposes:
 *  1. Current activity phase + real elapsed time / reconnect status
 *  2. Pending human approval count badge (distinguishing compute vs medical)
 *  3. Direct keyboard & pointer operable Stop button
 *  4. Reduced-motion quick toggle & Expand sidebar button
 */
export function CollapsedAgentStatusBar({
  state,
  onExpandPanel,
  onStopRun,
  onToggleReducedMotion,
  onTriggerResync,
  canReturnToPreviousView = false,
  savedReturnSliceIndex = null,
  authorizationBadge,
  onReturnToPreviousView,
}: CollapsedAgentStatusBarProps) {
  const barRef = React.useRef<HTMLDivElement | null>(null)
  usePersistentLayer(barRef, { active: true })

  const isDisconnected = state.connectionState !== "connected"
  const isStopping = state.stopLifecycle === "stopping"
  const isTerminal = isTerminalRunStatus(state.runStatus)
  const isActiveRun =
    state.runId !== null && !isTerminal && state.stopLifecycle !== "stopped"
  const canStop = isActiveRun && !isStopping && !state.mutatingActionsDisabled
  const pendingCount = state.pendingApprovals.length

  const statusText = isDisconnected
    ? state.connectionState === "resyncing"
      ? "正在校正快照…"
      : "正在重连"
    : isStopping
      ? "正在停止…"
      : state.runStatus === "cancelled"
        ? "已停止"
        : state.runStatus === "completed"
          ? "已完成"
          : state.runStatus === "completed_no_changes"
            ? "已完成（无变更）"
            : state.runStatus === "partial_failure"
              ? "部分失败"
              : state.runStatus === "failed"
                ? "已失败"
                : state.phaseLabel

  const showCollapsedComputePercent =
    state.rawPhase === "compute" &&
    !isTerminal &&
    state.compute?.hasReliableDenominator === true &&
    state.compute.percent !== null

  return (
    <div
      ref={barRef}
      role="region"
      aria-label="收起后的助手活动状态条"
      data-persistent-layer="true"
      data-testid="collapsed-agent-status-bar"
      data-display-phase={state.displayPhase}
      data-connection-state={state.connectionState}
      data-stop-lifecycle={state.stopLifecycle}
      data-pending-approvals={String(pendingCount)}
      data-reduced-motion={state.reducedMotion ? "true" : "false"}
      data-should-animate={state.shouldAnimate ? "true" : "false"}
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2 text-xs shadow-xs"
    >
      {/* 1. Activity Phase + Step / Elapsed / Reconnect Readout */}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span
          data-testid="collapsed-phase-indicator"
          data-phase={state.displayPhase}
          className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-semibold ${phaseBadgeTone(state)}`}
        >
          {isDisconnected ? (
            <WifiOffIcon className="size-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <PhaseIcon phase={state.displayPhase} />
          )}
          <span>助手：{statusText}</span>
          {state.shouldAnimate ? (
            <span
              aria-hidden="true"
              className="agent-presence-pulse inline-block size-1.5 rounded-full bg-current"
            />
          ) : null}
        </span>

        <span
          className="max-w-[260px] truncate text-[11px] text-foreground"
          data-testid="collapsed-step-label"
          title={state.currentStepLabel}
        >
          {state.currentStepLabel}
        </span>

        {showCollapsedComputePercent && state.compute ? (
          <Badge
            variant="secondary"
            className="h-5 font-mono text-[10px]"
            data-testid="collapsed-progress-percent"
          >
            {state.compute.completed}/{state.compute.total} ({state.compute.percent}%)
          </Badge>
        ) : state.showElapsedDuration ? (
          <Badge
            variant="outline"
            className="h-5 font-mono text-[10px]"
            data-testid="collapsed-elapsed-time"
          >
            已耗时 {formatElapsedShort(state.elapsedMs)}
          </Badge>
        ) : null}

        {state.showSlowStepPrompt ? (
          <span
            className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-900 dark:text-amber-200"
            data-testid="collapsed-slow-step-badge"
          >
            <AlertTriangleIcon className="size-3" aria-hidden="true" />
            耗时较长，可随时停止
          </span>
        ) : null}
      </div>

      {/* 2. Pending Human Approval Count + Direct Stop + Motion Toggle + Expand */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={onExpandPanel}
          data-testid="collapsed-pending-approvals"
          data-count={String(pendingCount)}
          data-compute-count={String(state.pendingComputeApprovalCount)}
          data-medical-count={String(state.pendingMedicalReviewCount)}
          aria-label={`待人工审核 ${pendingCount} 项（计算许可 ${state.pendingComputeApprovalCount}，医学裁决 ${state.pendingMedicalReviewCount}），点击展开侧栏处理`}
          className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] font-semibold transition-colors ${
            pendingCount > 0
              ? "border-warm-clay/60 bg-selected-clay text-warm-clay hover:bg-accent"
              : "border-border bg-muted/60 text-muted-foreground hover:bg-muted"
          }`}
        >
          <ShieldAlertIcon className="size-3" aria-hidden="true" />
          <span>待审 {pendingCount}</span>
          {pendingCount > 0 ? (
            <span className="font-mono text-[10px] opacity-85">
              (算{state.pendingComputeApprovalCount}/医{state.pendingMedicalReviewCount})
            </span>
          ) : null}
        </button>

        {isDisconnected && onTriggerResync ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={onTriggerResync}
            disabled={state.connectionState === "resyncing"}
            data-testid="collapsed-resync-btn"
          >
            {state.connectionState === "resyncing" ? "校正中…" : "重新同步"}
          </Button>
        ) : null}

        {authorizationBadge === "manual_takeover" ? (
          <span
            data-testid="collapsed-manual-takeover-badge"
            className="inline-flex h-6 items-center gap-1 rounded-md border border-amber-500/60 bg-amber-500/20 px-2 text-[11px] font-semibold text-amber-900 dark:text-amber-300"
          >
            <HandIcon className="size-3" aria-hidden="true" />
            已手动接管
          </span>
        ) : null}

        {canReturnToPreviousView && onReturnToPreviousView ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={onReturnToPreviousView}
            data-testid="collapsed-return-previous-btn"
            aria-label="返回原视图"
          >
            <RotateCcwIcon data-icon="inline-start" className="size-3" aria-hidden="true" />
            {savedReturnSliceIndex !== null
              ? `返回原视图 (z=${savedReturnSliceIndex})`
              : "返回原视图"}
          </Button>
        ) : null}

        <Button
          type="button"
          size="xs"
          variant={isStopping || state.showSlowStepPrompt ? "destructive" : "outline"}
          disabled={!canStop}
          onClick={onStopRun}
          data-testid="collapsed-stop-btn"
          aria-label={isStopping ? "正在停止助手运行" : "停止助手运行"}
        >
          <SquareIcon data-icon="inline-start" className="size-3" aria-hidden="true" />
          {isStopping ? "正在停止…" : "停止"}
        </Button>

        <Button
          type="button"
          size="xs"
          variant={state.reducedMotion ? "secondary" : "ghost"}
          aria-pressed={state.reducedMotion}
          onClick={onToggleReducedMotion}
          data-testid="collapsed-reduced-motion-btn"
          title={state.reducedMotion ? "当前已关闭动效，点击恢复动效" : "关闭动效（保留完整文字与符号）"}
        >
          <SparklesIcon data-icon="inline-start" className="size-3" aria-hidden="true" />
          {state.reducedMotion ? "动效已关" : "关闭动效"}
        </Button>

        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={onExpandPanel}
          data-testid="inspector-expand-btn"
          aria-expanded={false}
        >
          <PanelRightOpenIcon data-icon="inline-start" className="size-3.5" aria-hidden="true" />
          展开侧栏
        </Button>
      </div>

      {/* Screen-reader polite status region remains live even while sidebar is collapsed */}
      <span
        role="status"
        aria-live="polite"
        data-testid="collapsed-presence-live-region"
        className="sr-only"
      >
        {state.statusAnnouncement}
      </span>
    </div>
  )
}
