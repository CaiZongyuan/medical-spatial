import * as React from "react"
import {
  ActivityIcon,
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  CompassIcon,
  CpuIcon,
  EyeIcon,
  FileCheck2Icon,
  FileEditIcon,
  HistoryIcon,
  ListChecksIcon,
  PanelRightCloseIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  SparklesIcon,
  SquareIcon,
  TerminalIcon,
  WifiOffIcon,
  XCircleIcon,
} from "lucide-react"
import type { ExecDecision } from "@medical-spatial/contracts"
import { usePersistentLayer } from "@/components/agent/use-persistent-layer"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  type AgentActivityPhase,
  type AgentPresenceState,
  type ComputeAuthorizationPendingItem,
  type MedicalReviewPendingItem,
  type ObservedSliceThumbnail,
  formatArtifactRefShort,
  getPhaseLabelZh,
  isTerminalRunStatus,
} from "@/lib/agent-presence-store"

export interface AgentPresencePanelProps {
  readonly state: AgentPresenceState
  readonly busyApprovalIds?: readonly string[]
  readonly onCollapsePanel: () => void
  readonly onStopRun: () => void
  readonly onToggleReducedMotion: () => void
  readonly onTriggerResync?: () => void
  readonly onFocusThumbnail?: (thumb: ObservedSliceThumbnail) => void
  readonly onDecideComputeAuth?: (
    item: ComputeAuthorizationPendingItem,
    decision: ExecDecision,
  ) => void
  readonly onInspectReviewDiff?: (item: MedicalReviewPendingItem) => void
  readonly onApproveMedicalReview?: (item: MedicalReviewPendingItem) => void
  readonly onRejectMedicalReview?: (item: MedicalReviewPendingItem) => void
  readonly onRecompareMedicalReview?: (item: MedicalReviewPendingItem) => void
  readonly onOpenRevertCompare?: () => void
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

function phaseBadgeStyle(phase: AgentActivityPhase): string {
  switch (phase) {
    case "approval":
      return "border-warm-clay/60 bg-selected-clay text-warm-clay"
    case "perceive":
      return "border-sky-500/50 bg-sky-500/15 text-sky-900 dark:text-sky-200"
    case "navigate":
      return "border-indigo-500/50 bg-indigo-500/15 text-indigo-900 dark:text-indigo-200"
    case "draft":
      return "border-amber-500/50 bg-amber-500/15 text-amber-900 dark:text-amber-200"
    case "compute":
      return "border-cyan-500/50 bg-cyan-500/15 text-cyan-900 dark:text-cyan-200"
    case "verify":
      return "border-emerald-500/50 bg-emerald-500/15 text-emerald-900 dark:text-emerald-200"
    case "revert":
      return "border-violet-500/50 bg-violet-500/15 text-violet-900 dark:text-violet-200"
    case "idle":
    default:
      return "border-border bg-muted/70 text-muted-foreground"
  }
}

function formatElapsedDuration(ms: number): string {
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const min = Math.floor(sec / 60)
  const rem = Math.round(sec % 60)
  return `${min}分 ${rem}秒`
}

function stepStatusSymbol(status: string): string {
  switch (status) {
    case "succeeded":
      return "✓"
    case "failed":
      return "✕"
    case "cancelled":
      return "■"
    case "partial":
      return "△"
    case "started":
      return "●"
    default:
      return "·"
  }
}

function pillarStatusLabel(status: "passed" | "failed" | "pending"): string {
  if (status === "passed") return "通过 ✓"
  if (status === "failed") return "失败 ✕"
  return "待核验"
}

export function AgentPresencePanel({
  state,
  busyApprovalIds = [],
  onCollapsePanel,
  onStopRun,
  onToggleReducedMotion,
  onTriggerResync,
  onFocusThumbnail,
  onDecideComputeAuth,
  onInspectReviewDiff,
  onApproveMedicalReview,
  onRejectMedicalReview,
  onRecompareMedicalReview,
  onOpenRevertCompare,
}: AgentPresencePanelProps) {
  const [fullRecordOpen, setFullRecordOpen] = React.useState(false)
  const [recentStepsExpanded, setRecentStepsExpanded] = React.useState(true)
  const emergencyStopRef = React.useRef<HTMLDivElement | null>(null)
  usePersistentLayer(emergencyStopRef, { active: true })

  const isDisconnected = state.connectionState !== "connected"
  const isStopping = state.stopLifecycle === "stopping"
  const isTerminal = isTerminalRunStatus(state.runStatus)
  const isActiveRun =
    state.runId !== null && !isTerminal && state.stopLifecycle !== "stopped"
  const canStop = isActiveRun && !isStopping && !state.mutatingActionsDisabled
  const actionsDisabled = state.mutatingActionsDisabled
  const isItemBusy = (itemId: string) => busyApprovalIds.includes(itemId)

  return (
    <section
      aria-label="助手实时活动与待审面板"
      data-testid="agent-presence-panel"
      data-run-id={state.runId ?? ""}
      data-run-status={state.runStatus ?? "idle"}
      data-raw-phase={state.rawPhase}
      data-display-phase={state.displayPhase}
      data-connection-state={state.connectionState}
      data-mutating-disabled={actionsDisabled ? "true" : "false"}
      data-stop-lifecycle={state.stopLifecycle}
      data-reduced-motion={state.reducedMotion ? "true" : "false"}
      data-should-animate={state.shouldAnimate ? "true" : "false"}
      data-animations-paused={state.animationsPausedForHumanWait ? "true" : "false"}
      data-dedup-count={String(state.deduplicatedEventCount)}
      data-coalesced-count={String(state.coalescedMessageCount)}
      data-resync-count={String(state.resyncCount)}
      className="flex flex-col gap-2.5 rounded-xl border border-border bg-card/95 p-2.5 text-xs shadow-xs"
    >
      {/* Header: Phase Badge + Motion Toggle + Collapse Inspector */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold">
            <ActivityIcon className="size-4 text-warm-clay" aria-hidden="true" />
            助手活动与审核
          </h2>
          <span
            data-testid="agent-phase-badge"
            data-phase={state.displayPhase}
            className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-semibold ${phaseBadgeStyle(state.displayPhase)}`}
          >
            <PhaseIcon phase={state.displayPhase} />
            {state.phaseLabel}
            {state.shouldAnimate ? (
              <span
                aria-hidden="true"
                data-testid="agent-active-pulse-dot"
                className="agent-presence-pulse inline-block size-1.5 rounded-full bg-current"
              />
            ) : null}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant={state.reducedMotion ? "secondary" : "ghost"}
            aria-pressed={state.reducedMotion}
            onClick={onToggleReducedMotion}
            data-testid="agent-reduced-motion-toggle"
            title={
              state.reducedMotion
                ? "已关闭动效（保留文字、状态符号、进度与停止按钮）"
                : "关闭动效"
            }
            className="h-6 px-1.5 text-[10px]"
          >
            <SparklesIcon className="mr-0.5 size-3" aria-hidden="true" />
            {state.reducedMotion ? "动效已关" : "关闭动效"}
          </Button>

          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={onCollapsePanel}
            data-testid="inspector-collapse-btn"
            aria-expanded={true}
            title="收起侧栏（收起后仍保留阶段、待审数和停止入口）"
            className="h-6 px-1.5 text-[10px]"
          >
            <PanelRightCloseIcon className="mr-0.5 size-3" aria-hidden="true" />
            收起
          </Button>
        </div>
      </div>

      {/* Disconnect / Reconnect & Snapshot Calibration Banner (Gates Mutating Controls!) */}
      {isDisconnected ? (
        <div
          role="alert"
          data-testid="agent-reconnect-banner"
          data-connection-state={state.connectionState}
          className="flex flex-col gap-1.5 rounded-lg border border-destructive/50 bg-destructive/10 p-2 text-[11px] text-destructive"
        >
          <div className="flex items-center justify-between gap-2 font-semibold">
            <span className="flex items-center gap-1.5">
              <WifiOffIcon className="size-3.5 shrink-0" aria-hidden="true" />
              {state.connectionState === "resyncing"
                ? "正在校正最新运行快照…"
                : "正在重连…"}
            </span>
            {onTriggerResync ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={state.connectionState === "resyncing"}
                onClick={onTriggerResync}
                data-testid="agent-resync-now-btn"
                className="h-5 px-1.5 text-[10px]"
              >
                <RefreshCwIcon className="mr-0.5 size-3" aria-hidden="true" />
                校正快照
              </Button>
            ) : null}
          </div>
          <p className="text-[10px] opacity-90">
            连接恢复并完成快照校正前，暂缓审批与写入操作，避免状态错乱。
          </p>
        </div>
      ) : null}

      {/* PRIORITY 1: Pending Human Approvals (ALWAYS prioritized above generic progress; halts looping animations!) */}
      {state.pendingApprovals.length > 0 ? (
        <div
          data-testid="agent-pending-approvals"
          data-pending-count={String(state.pendingApprovals.length)}
          data-compute-count={String(state.pendingComputeApprovalCount)}
          data-medical-count={String(state.pendingMedicalReviewCount)}
          className="flex flex-col gap-2 rounded-lg border-2 border-warm-clay/50 bg-selected-clay/45 p-2"
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="flex items-center gap-1 font-semibold text-warm-clay">
              <ShieldAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />
              人工待确认 ({state.pendingApprovals.length})
            </span>
            <span className="font-mono text-[10px] text-muted-foreground">
              等待处理 · 循环动效已暂停
            </span>
          </div>

          {state.pendingApprovals.map((item) =>
            item.kind === "compute_authorization" ? (
              <div
                key={item.id}
                data-testid={`approval-card-${item.authorizationId}`}
                data-approval-kind="compute_authorization"
                className="flex flex-col gap-1.5 rounded-lg border border-amber-500/60 bg-background p-2 text-[11px]"
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="flex items-center gap-1 font-semibold text-amber-900 dark:text-amber-300">
                    <TerminalIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    允许本次计算
                  </span>
                  <Badge
                    variant="outline"
                    className="h-4 border-amber-500/60 bg-amber-500/15 px-1 text-[9px] text-amber-900 dark:text-amber-200"
                  >
                    单次计算许可
                  </Badge>
                </div>

                <p className="text-[11px] font-medium text-foreground">{item.purpose}</p>

                <div className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-1 text-[10px] font-medium text-amber-950 dark:text-amber-200">
                  边界说明：仅允许本次受控计算，不批准医学修订，不推进认可版本。
                </div>

                <dl className="grid grid-cols-2 gap-1 font-mono text-[10px] text-muted-foreground">
                  <div>
                    <dt className="inline">发起者: </dt>
                    <dd className="inline text-foreground">{item.requestedBy}</dd>
                  </div>
                  <div>
                    <dt className="inline">预期输出: </dt>
                    <dd className="inline text-foreground">{item.expectedOutputKind}</dd>
                  </div>
                  <div className="col-span-2 truncate">
                    <dt className="inline">只读输入: </dt>
                    <dd className="inline text-foreground">
                      {item.inputRevisions.map(formatArtifactRefShort).join(", ")}
                    </dd>
                  </div>
                  <div className="col-span-2 truncate">
                    <dt className="inline">代码摘要: </dt>
                    <dd className="inline text-foreground">{item.codeSha256.slice(0, 16)}…</dd>
                  </div>
                </dl>

                <div
                  data-agent-hidden=""
                  className="flex flex-wrap items-center gap-1 pt-0.5"
                >
                  <Button
                    type="button"
                    size="xs"
                    disabled={actionsDisabled || isItemBusy(item.id)}
                    onClick={() => onDecideComputeAuth?.(item, "approve")}
                    data-testid={`compute-approve-btn-${item.authorizationId}`}
                  >
                    允许本次计算
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={actionsDisabled || isItemBusy(item.id)}
                    onClick={() => onDecideComputeAuth?.(item, "reject")}
                    data-testid={`compute-reject-btn-${item.authorizationId}`}
                  >
                    拒绝计算
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={actionsDisabled || isItemBusy(item.id)}
                    onClick={() => onDecideComputeAuth?.(item, "save_draft_only")}
                    data-testid={`compute-draft-only-btn-${item.authorizationId}`}
                  >
                    仅存草稿
                  </Button>
                </div>
              </div>
            ) : (
              <div
                key={item.id}
                data-testid={`approval-card-${item.reviewId}`}
                data-approval-kind="medical_review"
                data-baseline-stale={item.isBaselineStale ? "true" : "false"}
                className="flex flex-col gap-1.5 rounded-lg border border-warm-clay/60 bg-background p-2 text-[11px]"
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="flex items-center gap-1 font-semibold text-warm-clay">
                    <FileCheck2Icon className="size-3.5 shrink-0" aria-hidden="true" />
                    审核候选修订
                  </span>
                  <Badge
                    variant="outline"
                    className="h-4 border-warm-clay/50 bg-selected-clay px-1 text-[9px] text-warm-clay"
                  >
                    医学裁决
                  </Badge>
                </div>

                <dl className="grid grid-cols-2 gap-1 font-mono text-[10px] text-muted-foreground">
                  <div className="truncate">
                    <dt className="inline">基线: </dt>
                    <dd className="inline font-semibold text-foreground">
                      {formatArtifactRefShort(item.baselineRef)}
                    </dd>
                  </div>
                  <div className="truncate">
                    <dt className="inline">候选: </dt>
                    <dd className="inline font-semibold text-foreground">
                      {formatArtifactRefShort(item.candidateRef)}
                    </dd>
                  </div>
                  <div className="truncate">
                    <dt className="inline">提交者: </dt>
                    <dd className="inline text-foreground">{item.submittedBy}</dd>
                  </div>
                  <div className="truncate">
                    <dt className="inline">变动: </dt>
                    <dd className="inline text-foreground">
                      +{item.addedVoxels}/-{item.removedVoxels} ({item.netVolumeDeltaMl >= 0 ? "+" : ""}
                      {item.netVolumeDeltaMl.toFixed(2)} mL)
                    </dd>
                  </div>
                  <div className="col-span-2 truncate">
                    <dt className="inline">证据: </dt>
                    <dd className="inline text-foreground">{item.evidenceSummary}</dd>
                  </div>
                </dl>

                {item.isBaselineStale ? (
                  <div
                    className="flex flex-col gap-1.5 rounded border border-amber-500/60 bg-amber-500/15 p-1.5 text-[10px] text-amber-950 dark:text-amber-200"
                    data-testid={`review-stale-banner-${item.reviewId}`}
                  >
                    <span>
                      {item.staleReason ??
                        "该审核请求基于较早基线，已过期，请先重新比较最新差异后再裁决。"}
                    </span>
                    <div>
                      <Button
                        type="button"
                        size="xs"
                        variant="default"
                        disabled={actionsDisabled || isItemBusy(item.id)}
                        onClick={() => onRecompareMedicalReview?.(item)}
                        data-testid={`review-recompare-btn-${item.reviewId}`}
                      >
                        <RefreshCwIcon data-icon="inline-start" className="size-3" aria-hidden="true" />
                        重新比较
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => onInspectReviewDiff?.(item)}
                      data-testid={`review-diff-btn-${item.reviewId}`}
                    >
                      查看差异
                    </Button>
                    <span
                      data-agent-hidden=""
                      className="inline-flex flex-wrap items-center gap-1"
                    >
                      <Button
                        type="button"
                        size="xs"
                        disabled={actionsDisabled || isItemBusy(item.id)}
                        onClick={() => onApproveMedicalReview?.(item)}
                        data-testid={`review-approve-btn-${item.reviewId}`}
                      >
                        批准修订
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={actionsDisabled || isItemBusy(item.id)}
                        onClick={() => onRejectMedicalReview?.(item)}
                        data-testid={`review-reject-btn-${item.reviewId}`}
                      >
                        拒绝修订
                      </Button>
                    </span>
                  </div>
                )}
              </div>
            ),
          )}
        </div>
      ) : null}

      {/* PRIORITY 2: Real-Time Activity Status, Phase Details, Progress/Elapsed & Two-Phase Stop */}
      <div
        className="flex flex-col gap-2 rounded-lg border border-border/80 bg-muted/35 p-2"
        data-testid="agent-activity-status-card"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div
              className="truncate text-[11px] font-semibold text-foreground"
              data-testid="agent-current-step-label"
              title={state.currentStepLabel}
            >
              {state.currentStepLabel}
            </div>
            {state.runId ? (
              <div className="font-mono text-[10px] text-muted-foreground">
                run {state.runId} · seq #{state.lastSequence}
              </div>
            ) : null}
          </div>

          {/* Two-Phase Stop Button */}
          <div ref={emergencyStopRef} data-persistent-layer="true" className="shrink-0">
            <Button
              type="button"
              size="xs"
              variant={isStopping || state.showSlowStepPrompt ? "destructive" : "outline"}
              disabled={!canStop}
              onClick={onStopRun}
              data-testid="agent-stop-btn"
              aria-label={isStopping ? "正在停止运行" : "停止运行"}
              className="shrink-0"
            >
              <SquareIcon data-icon="inline-start" className="size-3" aria-hidden="true" />
              {isStopping ? "正在停止…" : "停止运行"}
            </Button>
          </div>
        </div>

        {/* Stopping Banner (Phase 1 of Stop Flow) */}
        {isStopping ? (
          <div
            data-testid="agent-stopping-banner"
            className="flex items-center gap-1.5 rounded-md border border-amber-500/60 bg-amber-500/15 px-2 py-1 text-[11px] font-medium text-amber-950 dark:text-amber-200"
          >
            <ClockIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span>正在停止运行，等待在途任务确认结束并核对已保存成果…</span>
          </div>
        ) : null}

        {/* Terminal Outcome Summary (Phase 2 of Stop Flow / Completion) */}
        {isTerminal && state.runStatus ? (
          <div
            data-testid="agent-terminal-summary"
            data-terminal-status={state.runStatus}
            className="flex flex-col gap-1 rounded-md border border-border bg-background px-2 py-1.5 text-[11px]"
          >
            <div className="flex items-center justify-between gap-1 font-semibold">
              <span>
                终态：{state.runStatus === "cancelled" ? "已停止" : state.runStatus}
              </span>
              <Badge variant="secondary" className="h-4 px-1 font-mono text-[9px]">
                已保存 {state.savedOutputs.length} 项
              </Badge>
            </div>
            {state.terminalReason ? (
              <div className="text-[10px] text-muted-foreground" data-testid="agent-terminal-reason">
                终止原因：{state.terminalReason}
              </div>
            ) : null}
            {state.cancelledJobIds.length > 0 ? (
              <div className="font-mono text-[10px] text-muted-foreground">
                已取消在途任务：{state.cancelledJobIds.join(", ")}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Phase-Specific Feedback Block */}
        {state.rawPhase === "perceive" && state.perceive ? (
          <div
            className="rounded-md border border-sky-500/35 bg-sky-500/10 px-2 py-1 text-[11px] text-sky-950 dark:text-sky-200"
            data-testid="agent-perceive-summary"
          >
            {state.perceive.summaryText}
          </div>
        ) : null}

        {state.rawPhase === "navigate" && state.navigate ? (
          <div
            className="rounded-md border border-indigo-500/35 bg-indigo-500/10 px-2 py-1 text-[11px] text-indigo-950 dark:text-indigo-200"
            data-testid="agent-navigate-summary"
          >
            定位来源：{state.navigate.sourceLabel} · {state.navigate.plane} 第{" "}
            {state.navigate.sliceIndex} 层（手动操作将立即接管）
          </div>
        ) : null}

        {state.rawPhase === "draft" && state.draft ? (
          <div
            className="flex flex-col gap-0.5 rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-950 dark:text-amber-200"
            data-testid="agent-draft-summary"
          >
            <div className="font-semibold">
              候选对象：{state.draft.targetLabel} · 范围 {state.draft.scopeLabel}
            </div>
            <div className="font-mono">
              {state.draft.baselineRef
                ? `基线 ${formatArtifactRefShort(state.draft.baselineRef)}`
                : "基线待定"}
              {" · "}待保存 {state.draft.pendingCount} / 已收回执 {state.draft.confirmedCount}
            </div>
          </div>
        ) : null}

        {state.rawPhase === "compute" && state.compute ? (
          <div
            className="flex flex-col gap-1 rounded-md border border-cyan-500/35 bg-cyan-500/10 px-2 py-1.5 text-[11px]"
            data-testid="agent-compute-summary"
            data-has-reliable-denominator={
              state.compute.hasReliableDenominator ? "true" : "false"
            }
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-medium">
                {state.compute.taskLabel} · {state.compute.phaseLabel}
              </span>
              {state.compute.hasReliableDenominator && state.compute.percent !== null ? (
                <span
                  className="shrink-0 font-mono text-[10px] font-semibold"
                  data-testid="agent-progress-percent"
                >
                  {state.compute.completed}/{state.compute.total} ({state.compute.percent}%)
                </span>
              ) : (
                <span
                  className="shrink-0 font-mono text-[10px] text-muted-foreground"
                  data-testid="agent-progress-indeterminate"
                >
                  {state.showElapsedDuration
                    ? `已耗时 ${formatElapsedDuration(state.elapsedMs)}`
                    : "计算进行中"}
                </span>
              )}
            </div>
            {state.compute.hasReliableDenominator && state.compute.percent !== null ? (
              <div
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={state.compute.percent}
                aria-label={state.compute.taskLabel}
                className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
              >
                <div
                  className="h-full bg-cyan-600"
                  style={{ width: `${state.compute.percent}%` }}
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {state.rawPhase === "verify" && state.verify ? (
          <div
            className="flex flex-col gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2 py-1.5 text-[10px]"
            data-testid="agent-verify-summary"
          >
            <div className="font-semibold text-emerald-950 dark:text-emerald-200">
              {state.verify.summaryText}
            </div>
            <div className="grid grid-cols-2 gap-1 font-mono">
              <span>改动范围: {pillarStatusLabel(state.verify.pillars.changeScope)}</span>
              <span>空间映射: {pillarStatusLabel(state.verify.pillars.spatialMapping)}</span>
              <span>掩膜完整: {pillarStatusLabel(state.verify.pillars.integrity)}</span>
              <span>边界核查: {pillarStatusLabel(state.verify.pillars.boundaryCheck)}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2 border-t border-emerald-500/20 pt-1 text-[10px]">
              <span className="inline-flex items-center gap-1">
                <span className="inline-block h-0.5 w-3 bg-cyan-500" aria-hidden="true" />
                新增（青色实线）
              </span>
              <span className="inline-flex items-center gap-1">
                <span
                  className="inline-block h-0.5 w-3 border-b-2 border-dashed border-orange-500"
                  aria-hidden="true"
                />
                移除（橙色虚线）
              </span>
              {state.verify.volumeDeltaMl !== null ? (
                <span className="font-mono">
                  ΔV={state.verify.volumeDeltaMl >= 0 ? "+" : ""}
                  {state.verify.volumeDeltaMl.toFixed(2)} mL
                </span>
              ) : null}
              {state.verify.outOfBoundsCount !== null ? (
                <span className="font-mono">越界={state.verify.outOfBoundsCount}</span>
              ) : null}
            </div>
          </div>
        ) : null}

        {state.rawPhase === "revert" && state.revert ? (
          <div
            className="flex flex-col gap-1 rounded-md border border-violet-500/40 bg-violet-500/10 px-2 py-1.5 text-[11px] text-violet-950 dark:text-violet-200"
            data-testid="agent-revert-summary"
          >
            <span>{state.revert.summaryText}</span>
            {onOpenRevertCompare ? (
              <div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={onOpenRevertCompare}
                  data-testid="agent-revert-compare-btn"
                >
                  打开恢复前后对照
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* 3s Real Elapsed Duration Readout (Only displayed once >= 3000ms!) */}
        {state.showElapsedDuration ? (
          <div
            className="flex items-center justify-between font-mono text-[10px] text-muted-foreground"
            data-testid="agent-elapsed-time"
            data-elapsed-ms={String(state.elapsedMs)}
          >
            <span className="flex items-center gap-1">
              <ClockIcon className="size-3" aria-hidden="true" />
              当前阶段已耗时 {formatElapsedDuration(state.elapsedMs)}
            </span>
            <span>基于真实时钟</span>
          </div>
        ) : null}

        {/* 15s Slow-Step Prompt + Prominent Stop Entry */}
        {state.showSlowStepPrompt ? (
          <div
            data-testid="agent-slow-step-prompt"
            className="flex items-center justify-between gap-2 rounded-md border border-amber-500/60 bg-amber-500/15 px-2 py-1.5 text-[11px] text-amber-950 dark:text-amber-200"
          >
            <span className="flex items-center gap-1.5">
              <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden="true" />
              当前步骤「{state.currentStepLabel}」已超过 15 秒，可随时停止。
            </span>
            <Button
              type="button"
              size="xs"
              variant="destructive"
              disabled={!canStop}
              onClick={onStopRun}
              data-testid="agent-slow-step-stop-btn"
              className="shrink-0"
            >
              立即停止
            </Button>
          </div>
        ) : null}
      </div>

      {/* Observed Slice Thumbnails (Strictly Inside Sidebar — NEVER Over Medical Pixels!) */}
      {state.thumbnails.length > 0 ? (
        <div className="flex flex-col gap-1.5" data-testid="agent-observation-thumbnails">
          <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
            <span>助手观察缩略图 ({state.thumbnails.length})</span>
            <span>仅在侧栏展示，不遮挡主影像</span>
          </div>
          <div className="flex gap-1.5 overflow-x-auto pb-0.5">
            {state.thumbnails.map((thumb) => (
              <button
                key={thumb.id}
                type="button"
                onClick={() => onFocusThumbnail?.(thumb)}
                data-testid={`agent-thumb-${thumb.id}`}
                data-current={thumb.isCurrent ? "true" : "false"}
                className={`flex min-w-[74px] flex-col items-start gap-0.5 rounded-md border p-1.5 text-left font-mono text-[10px] transition-colors ${
                  thumb.isCurrent
                    ? state.shouldAnimate
                      ? "agent-presence-thumb-active border-warm-clay bg-selected-clay/70 text-foreground"
                      : "border-warm-clay bg-selected-clay/70 text-foreground"
                    : "border-border bg-background text-muted-foreground hover:bg-muted"
                }`}
              >
                <span className="font-semibold text-foreground">
                  {thumb.plane.toUpperCase()} z={thumb.sliceIndex}
                </span>
                <span className="truncate text-[9px]">
                  {thumb.coveredSliceIndices.length > 1
                    ? `第 ${Math.min(...thumb.coveredSliceIndices)}–${Math.max(...thumb.coveredSliceIndices)} 层`
                    : `单层 #${thumb.sequence}`}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {/* Recent 6 Steps Timeline + Direct Full Research Record Entry */}
      <div className="flex flex-col gap-1.5" data-testid="agent-recent-steps-section">
        <div className="flex items-center justify-between gap-1">
          <button
            type="button"
            onClick={() => setRecentStepsExpanded((prev) => !prev)}
            aria-expanded={recentStepsExpanded}
            data-testid="agent-recent-steps-toggle"
            className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
          >
            <ListChecksIcon className="size-3.5" aria-hidden="true" />
            <span>
              最近步骤（{state.recentSteps.length}/6，共 {state.totalStepCount} 步）
            </span>
            {recentStepsExpanded ? (
              <ChevronUpIcon className="size-3" aria-hidden="true" />
            ) : (
              <ChevronDownIcon className="size-3" aria-hidden="true" />
            )}
          </button>

          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => setFullRecordOpen((prev) => !prev)}
            data-testid="agent-open-full-record-btn"
            aria-expanded={fullRecordOpen}
            className="h-5 px-1.5 text-[10px]"
          >
            <HistoryIcon className="mr-0.5 size-3" aria-hidden="true" />
            完整研究记录
          </Button>
        </div>

        {recentStepsExpanded ? (
          state.recentSteps.length > 0 ? (
            <ol
              className="flex flex-col gap-1"
              data-testid="agent-recent-steps"
              data-step-count={String(state.recentSteps.length)}
            >
              {state.recentSteps.map((step) => (
                <li
                  key={step.id}
                  data-testid={`agent-step-row-${step.sequence}`}
                  data-step-seq={String(step.sequence)}
                  data-step-phase={step.phase}
                  className="flex items-center justify-between gap-1.5 rounded border border-border/70 bg-background px-2 py-1 text-[10px]"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="font-mono text-muted-foreground" aria-hidden="true">
                      {stepStatusSymbol(step.stepStatus)}
                    </span>
                    <Badge variant="outline" className="h-4 shrink-0 px-1 text-[9px]">
                      {getPhaseLabelZh(step.phase)}
                    </Badge>
                    <span className="truncate text-foreground" title={step.label}>
                      {step.label}
                    </span>
                    {step.coalescedCount > 1 ? (
                      <Badge
                        variant="secondary"
                        className="h-4 shrink-0 px-1 font-mono text-[9px]"
                        data-testid={`agent-step-coalesced-${step.sequence}`}
                      >
                        ×{step.coalescedCount}
                      </Badge>
                    ) : null}
                  </div>
                  <span className="shrink-0 font-mono text-[9px] text-muted-foreground">
                    #{step.sequence}
                    {step.durationMs !== null ? ` · ${(step.durationMs / 1000).toFixed(1)}s` : ""}
                  </span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-[10px] text-muted-foreground">暂无运行事件。</p>
          )
        ) : null}

        {/* Full Research Record Drawer / Inline Panel */}
        {fullRecordOpen ? (
          <div
            role="region"
            aria-label="完整研究记录"
            data-testid="agent-full-record-panel"
            className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/40 p-2 text-[10px]"
          >
            <div className="flex items-center justify-between">
              <span className="font-semibold text-foreground">
                完整研究记录 ({state.allSteps.length} 条事件)
              </span>
              <button
                type="button"
                onClick={() => setFullRecordOpen(false)}
                data-testid="agent-close-full-record-btn"
                className="inline-flex items-center gap-0.5 text-muted-foreground hover:text-foreground"
              >
                <XCircleIcon className="size-3" aria-hidden="true" />
                关闭
              </button>
            </div>
            <div className="flex max-h-[160px] flex-col gap-1 overflow-y-auto">
              {state.allSteps.map((step) => (
                <div
                  key={`full-${step.id}`}
                  data-testid={`full-record-step-${step.sequence}`}
                  className="flex items-center justify-between gap-1.5 rounded border border-border/60 bg-background px-1.5 py-1 font-mono"
                >
                  <span className="truncate">
                    #{step.sequence} [{getPhaseLabelZh(step.phase)}] {step.operationId} · {step.label}
                  </span>
                  {step.receiptOperationId ? (
                    <span className="shrink-0 text-emerald-700 dark:text-emerald-300">
                      回执 {step.receiptOperationId}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      {/* Explicit Separation: Persisted Saved Outputs (Core Receipt) vs Unsaved / In-Flight Work */}
      <div className="grid grid-cols-1 gap-1.5 border-t border-border/70 pt-2">
        <div data-testid="agent-saved-outputs" data-saved-count={String(state.savedOutputs.length)}>
          <div className="mb-1 flex items-center justify-between text-[10px] font-semibold text-emerald-800 dark:text-emerald-300">
            <span>已保存成果（Core 回执确认）</span>
            <span className="font-mono">{state.savedOutputs.length}</span>
          </div>
          {state.savedOutputs.length > 0 ? (
            <ul className="flex max-h-[92px] flex-col gap-1 overflow-y-auto">
              {state.savedOutputs.map((out) => (
                <li
                  key={out.id}
                  data-testid={`saved-output-item-${out.sequence}`}
                  className="flex items-center justify-between gap-1 rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-950 dark:text-emerald-200"
                >
                  <span className="truncate">{out.label}</span>
                  <span className="shrink-0 text-[9px] opacity-80">已保存 ✓</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[10px] text-muted-foreground">尚无已保存修订或回执成果。</p>
          )}
        </div>

        {state.unsavedItems.length > 0 ? (
          <div
            data-testid="agent-unsaved-work"
            data-unsaved-count={String(state.unsavedItems.length)}
          >
            <div className="mb-1 flex items-center justify-between text-[10px] font-semibold text-amber-800 dark:text-amber-300">
              <span>待保存 / 在途工作（未落盘）</span>
              <span className="font-mono">{state.unsavedItems.length}</span>
            </div>
            <ul className="flex flex-col gap-1">
              {state.unsavedItems.map((item) => (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-950 dark:text-amber-200"
                >
                  <span className="truncate">{item.label}</span>
                  <span className="shrink-0 text-[9px]">进行中</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      {/* Last Diagnostic Error (if any) */}
      {state.lastError ? (
        <div
          className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-[10px] text-destructive"
          data-testid="agent-presence-error"
        >
          {state.lastError}
        </div>
      ) : null}

      {/* Polite ARIA Live Region (NEVER steals keyboard focus; never spammed by 1s ticks!) */}
      <div
        role="status"
        aria-live="polite"
        data-testid="agent-presence-live-region"
        data-announcement-seq={String(state.statusAnnouncementSeq)}
        className="rounded-md bg-muted/35 px-2 py-1 text-[10px] text-muted-foreground"
      >
        {state.statusAnnouncement}
      </div>
    </section>
  )
}
