import type { ModelSelectionState } from "@medical-spatial/agent-sdk"
import { sanitizeDiagnosticText } from "../sanitize.js"
import { useAssistantTheme } from "../themes.js"
import {
  DESTINATION_CLASS_LABELS,
  WAITING_PHASE_LABELS,
  formatElapsedCompact,
  type AssistantConnectionState,
  type AssistantWaitingPhase,
} from "../view-model.js"

export interface AssistantStatusBarProps {
  readonly hostLabel: string
  readonly phase: AssistantWaitingPhase
  readonly connectionState?: AssistantConnectionState
  readonly modelSelection: ModelSelectionState
  readonly activeStepLabel?: string
  readonly elapsedMs?: number
  readonly pendingToolApprovalCount?: number
  readonly pendingDomainApprovalCount?: number
  readonly compactionCount?: number
  readonly resyncCount?: number
  readonly collapsed?: boolean
  readonly canStop?: boolean
  readonly isStopping?: boolean
  readonly reducedMotion?: boolean
  readonly testIdPrefix?: string
  readonly onStop?: () => void
  readonly onResync?: () => void
  readonly onToggleReducedMotion?: () => void
  readonly onToggleCollapsed?: () => void
}

function normalizeNonNegativeInt(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0
}

/**
 * Shared Assistant Status Bar (`@medical-spatial/agent-sdk-ui`).
 * Works both in expanded sidebars and collapsed top/bottom strips, exposing:
 * - Current phase, connection state, and elapsed time
 * - Active model + actual submitted `thinkingLevel` (highlighting fallback)
 * - Pending approval counts (separating tool permission vs host domain approval)
 * - Compaction & recovery badges
 * - Direct keyboard/pointer Stop button, Reduced Motion toggle, and Expand/Collapse toggle.
 */
export function AssistantStatusBar({
  hostLabel,
  phase,
  connectionState = "connected",
  modelSelection,
  activeStepLabel,
  elapsedMs = 0,
  pendingToolApprovalCount = 0,
  pendingDomainApprovalCount = 0,
  compactionCount = 0,
  resyncCount = 0,
  collapsed = false,
  canStop = false,
  isStopping = false,
  reducedMotion,
  testIdPrefix = "assistant-status-bar",
  onStop,
  onResync,
  onToggleReducedMotion,
  onToggleCollapsed,
}: AssistantStatusBarProps) {
  const themeCtx = useAssistantTheme()
  const effectiveReducedMotion = reducedMotion ?? themeCtx.reducedMotion
  const handleToggleMotion =
    onToggleReducedMotion ?? themeCtx.toggleReducedMotion

  const isDisconnected = connectionState !== "connected"
  const safePendingTool = normalizeNonNegativeInt(pendingToolApprovalCount)
  const safePendingDomain = normalizeNonNegativeInt(pendingDomainApprovalCount)
  const safeCompactionCount = normalizeNonNegativeInt(compactionCount)
  const safeResyncCount = normalizeNonNegativeInt(resyncCount)
  const safeElapsedMs =
    typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs > 0
      ? elapsedMs
      : 0
  const totalPending = safePendingTool + safePendingDomain
  const isHumanWait =
    phase === "awaiting_approval" || phase === "awaiting_rebind"
  const isActiveWork =
    phase === "thinking" ||
    phase === "tool_wait" ||
    phase === "compacting" ||
    phase === "stopping"
  const shouldAnimate =
    !effectiveReducedMotion && !isHumanWait && !isDisconnected && isActiveWork

  const statusLabel = isDisconnected
    ? connectionState === "resyncing"
      ? "正在校正快照"
      : "正在重连"
    : WAITING_PHASE_LABELS[phase]

  const destMeta = DESTINATION_CLASS_LABELS[modelSelection.destinationClass]
  const safeHostLabel = sanitizeDiagnosticText(hostLabel)
  const safeStepLabel = sanitizeDiagnosticText(activeStepLabel)

  return (
    <div
      role="region"
      aria-label={`${safeHostLabel} 助手状态条`}
      data-testid={testIdPrefix}
      data-phase={phase}
      data-connection-state={connectionState}
      data-collapsed={collapsed ? "true" : "false"}
      data-reduced-motion={effectiveReducedMotion ? "true" : "false"}
      data-should-animate={shouldAnimate ? "true" : "false"}
      data-submitted-thinking={modelSelection.submittedThinkingLevel}
      data-pending-total={String(totalPending)}
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "8px",
        padding: "8px 10px",
        borderRadius: "var(--ms-asst-radius, 10px)",
        border: "1px solid var(--ms-asst-border, #cbd5e1)",
        background: "var(--ms-asst-surface, #ffffff)",
        color: "var(--ms-asst-fg, #0f172a)",
        fontSize: "12px",
        boxShadow: "var(--ms-asst-shadow, none)",
      }}
    >
      {/* Left: Phase + Model/Thinking + Compaction/Recovery indicators */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "6px",
          minWidth: 0,
        }}
      >
        <span
          data-testid={`${testIdPrefix}-phase`}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "5px",
            padding: "2px 8px",
            borderRadius: "999px",
            fontSize: "11px",
            fontWeight: 700,
            border: isDisconnected
              ? "1px solid var(--ms-asst-danger-border, #fca5a5)"
              : isHumanWait
                ? "1px solid var(--ms-asst-warning-border, #fcd34d)"
                : "1px solid var(--ms-asst-accent-border, #d97757)",
            background: isDisconnected
              ? "var(--ms-asst-danger-soft, #fef2f2)"
              : isHumanWait
                ? "var(--ms-asst-warning-soft, #fffbeb)"
                : "var(--ms-asst-accent-soft, #fff0eb)",
            color: isDisconnected
              ? "var(--ms-asst-danger, #b91c1c)"
              : isHumanWait
                ? "var(--ms-asst-warning, #9a4b13)"
                : "var(--ms-asst-accent, #ae5132)",
          }}
        >
          <span
            aria-hidden="true"
            className={shouldAnimate ? "ms-asst-pulse" : undefined}
            style={{
              width: "7px",
              height: "7px",
              borderRadius: "999px",
              background: "currentColor",
              display: "inline-block",
            }}
          />
          {statusLabel}
        </span>

        <span
          data-testid={`${testIdPrefix}-model-summary`}
          style={{
            padding: "2px 7px",
            borderRadius: "6px",
            fontSize: "11px",
            fontFamily: "var(--ms-asst-font-mono, monospace)",
            border: "1px solid var(--ms-asst-border, #cbd5e1)",
            background: "var(--ms-asst-surface-muted, #f8fafc)",
            color: "var(--ms-asst-fg, #0f172a)",
          }}
        >
          {modelSelection.modelId} · 思考:{modelSelection.submittedThinkingLevel}
          {modelSelection.fallbackApplied
            ? ` (由${modelSelection.requestedThinkingLevel}回退)`
            : ""}
          {" · "}
          {destMeta.tierTag}
        </span>

        {safeElapsedMs >= 3_000 && isActiveWork ? (
          <span
            data-testid={`${testIdPrefix}-elapsed`}
            style={{
              fontFamily: "var(--ms-asst-font-mono, monospace)",
              fontSize: "11px",
              color: "var(--ms-asst-fg-muted, #64748b)",
            }}
          >
            {formatElapsedCompact(safeElapsedMs)}
          </span>
        ) : null}

        {safeCompactionCount > 0 ? (
          <span
            data-testid={`${testIdPrefix}-compaction-badge`}
            style={{
              padding: "2px 6px",
              borderRadius: "6px",
              fontSize: "10px",
              fontWeight: 600,
              border: "1px solid var(--ms-asst-info-border, #93c5fd)",
              background: "var(--ms-asst-info-soft, #eff6ff)",
              color: "var(--ms-asst-info, #1d4ed8)",
            }}
          >
            已压缩 ×{safeCompactionCount}
          </span>
        ) : null}

        {safeResyncCount > 0 ? (
          <span
            data-testid={`${testIdPrefix}-resync-badge`}
            style={{
              padding: "2px 6px",
              borderRadius: "6px",
              fontSize: "10px",
              fontWeight: 600,
              border: "1px solid var(--ms-asst-success-border, #86efac)",
              background: "var(--ms-asst-success-soft, #f0fdf4)",
              color: "var(--ms-asst-success, #15803d)",
            }}
          >
            已恢复 ×{safeResyncCount}
          </span>
        ) : null}

        {safeStepLabel ? (
          <span
            data-testid={`${testIdPrefix}-step`}
            style={{
              fontSize: "11px",
              color: "var(--ms-asst-fg-muted, #64748b)",
              maxWidth: "220px",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={safeStepLabel}
          >
            {safeStepLabel}
          </span>
        ) : null}
      </div>

      {/* Right: Pending Approvals + Direct Stop + Motion Toggle + Expand/Collapse */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "6px",
        }}
      >
        <span
          data-testid={`${testIdPrefix}-pending-badge`}
          data-tool-count={String(safePendingTool)}
          data-domain-count={String(safePendingDomain)}
          style={{
            padding: "2px 7px",
            borderRadius: "6px",
            fontSize: "11px",
            fontWeight: 600,
            border:
              totalPending > 0
                ? "1px solid var(--ms-asst-accent-border, #d97757)"
                : "1px solid var(--ms-asst-border, #cbd5e1)",
            background:
              totalPending > 0
                ? "var(--ms-asst-accent-soft, #fff0eb)"
                : "var(--ms-asst-surface-muted, #f8fafc)",
            color:
              totalPending > 0
                ? "var(--ms-asst-accent, #ae5132)"
                : "var(--ms-asst-fg-muted, #64748b)",
          }}
        >
          待确认 {totalPending}
          {totalPending > 0
            ? ` (工具${safePendingTool}/领域${safePendingDomain})`
            : ""}
        </span>

        {isDisconnected && onResync ? (
          <button
            type="button"
            className="ms-asst-focusable"
            disabled={connectionState === "resyncing"}
            onClick={onResync}
            data-testid={`${testIdPrefix}-resync-btn`}
            style={{
              padding: "3px 8px",
              fontSize: "11px",
              fontWeight: 600,
              borderRadius: "6px",
              border: "1px solid var(--ms-asst-danger-border, #fca5a5)",
              background: "var(--ms-asst-surface, #ffffff)",
              color: "var(--ms-asst-danger, #b91c1c)",
              cursor:
                connectionState === "resyncing" ? "not-allowed" : "pointer",
            }}
          >
            {connectionState === "resyncing" ? "校正中…" : "重新同步"}
          </button>
        ) : null}

        {onStop ? (
          <button
            type="button"
            className="ms-asst-focusable"
            disabled={!canStop || isStopping || isDisconnected}
            onClick={onStop}
            data-testid={`${testIdPrefix}-stop-btn`}
            aria-label={isStopping ? "正在停止助手" : "停止助手"}
            style={{
              padding: "3px 9px",
              fontSize: "11px",
              fontWeight: 600,
              borderRadius: "6px",
              border: "1px solid var(--ms-asst-danger-border, #fca5a5)",
              background:
                canStop && !isDisconnected
                  ? "var(--ms-asst-danger, #c43d2d)"
                  : "var(--ms-asst-surface, #ffffff)",
              color:
                canStop && !isDisconnected
                  ? "#ffffff"
                  : "var(--ms-asst-fg-muted, #64748b)",
              opacity: !canStop || isStopping || isDisconnected ? 0.55 : 1,
              cursor:
                !canStop || isStopping || isDisconnected
                  ? "not-allowed"
                  : "pointer",
            }}
          >
            {isStopping ? "正在停止…" : "停止"}
          </button>
        ) : null}

        <button
          type="button"
          className="ms-asst-focusable"
          aria-pressed={effectiveReducedMotion}
          onClick={handleToggleMotion}
          data-testid={`${testIdPrefix}-motion-toggle`}
          style={{
            padding: "3px 8px",
            fontSize: "11px",
            fontWeight: 500,
            borderRadius: "6px",
            border: "1px solid var(--ms-asst-border, #cbd5e1)",
            background: effectiveReducedMotion
              ? "var(--ms-asst-accent-soft, #fff0eb)"
              : "var(--ms-asst-surface, #ffffff)",
            color: effectiveReducedMotion
              ? "var(--ms-asst-accent, #ae5132)"
              : "var(--ms-asst-fg, #0f172a)",
            cursor: "pointer",
          }}
        >
          {effectiveReducedMotion ? "动效已关" : "减少动效"}
        </button>

        {onToggleCollapsed ? (
          <button
            type="button"
            className="ms-asst-focusable"
            aria-expanded={!collapsed}
            onClick={onToggleCollapsed}
            data-testid={`${testIdPrefix}-collapse-toggle`}
            style={{
              padding: "3px 8px",
              fontSize: "11px",
              fontWeight: 500,
              borderRadius: "6px",
              border: "1px solid var(--ms-asst-border, #cbd5e1)",
              background: "var(--ms-asst-surface, #ffffff)",
              color: "var(--ms-asst-fg, #0f172a)",
              cursor: "pointer",
            }}
          >
            {collapsed ? "展开" : "收起"}
          </button>
        ) : null}
      </div>

      {/* Polite status live region (zero focus theft) */}
      <span
        role="status"
        aria-live="polite"
        data-testid={`${testIdPrefix}-live-region`}
        style={{
          position: "absolute",
          width: "1px",
          height: "1px",
          padding: 0,
          margin: "-1px",
          overflow: "hidden",
          clip: "rect(0, 0, 0, 0)",
          whiteSpace: "nowrap",
          border: 0,
        }}
      >
        {`${safeHostLabel}：${statusLabel}，当前模型 ${modelSelection.modelId}，提交档位 ${modelSelection.submittedThinkingLevel}，待确认 ${totalPending} 项。`}
      </span>
    </div>
  )
}
