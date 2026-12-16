import { sanitizeDiagnosticText } from "../sanitize.js"
import { useAssistantTheme } from "../themes.js"
import {
  WAITING_PHASE_LABELS,
  formatElapsedCompact,
  type AssistantConnectionState,
  type AssistantWaitingPhase,
} from "../view-model.js"

export const WAITING_ELAPSED_THRESHOLD_MS = 3_000
export const WAITING_SLOW_STEP_THRESHOLD_MS = 15_000

export interface AssistantWaitingLineProps {
  readonly phase: AssistantWaitingPhase
  readonly connectionState?: AssistantConnectionState
  readonly activeLabel?: string
  readonly toolName?: string | null
  readonly elapsedMs?: number
  readonly progressCompleted?: number | null
  readonly progressTotal?: number | null
  readonly reducedMotion?: boolean
  readonly canStop?: boolean
  readonly isStopping?: boolean
  readonly terminalSummary?: string | null
  readonly testIdPrefix?: string
  readonly onStop?: () => void
  readonly onResync?: () => void
}

/**
 * Shared waiting & tool-activity line (`@medical-spatial/agent-sdk-ui`).
 * - Pauses looping animations when waiting on human approval, disconnected, or reduced motion is enabled.
 * - Shows real elapsed duration once >= 3s and slow-step notice once >= 15s.
 * - Uses polite `role="status"` announcements without stealing keyboard focus.
 */
export function AssistantWaitingLine({
  phase,
  connectionState = "connected",
  activeLabel,
  toolName = null,
  elapsedMs = 0,
  progressCompleted = null,
  progressTotal = null,
  reducedMotion,
  canStop = false,
  isStopping = false,
  terminalSummary = null,
  testIdPrefix = "assistant-waiting-line",
  onStop,
  onResync,
}: AssistantWaitingLineProps) {
  const themeCtx = useAssistantTheme()
  const effectiveReducedMotion = reducedMotion ?? themeCtx.reducedMotion
  const isDisconnected = connectionState !== "connected"
  const isHumanWait =
    phase === "awaiting_approval" || phase === "awaiting_rebind"
  const isActiveWork =
    phase === "thinking" ||
    phase === "tool_wait" ||
    phase === "compacting" ||
    phase === "stopping"

  const shouldAnimate =
    !effectiveReducedMotion &&
    !isHumanWait &&
    !isDisconnected &&
    isActiveWork

  const safeElapsedMs =
    typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs > 0
      ? elapsedMs
      : 0

  const hasReliableProgress =
    typeof progressTotal === "number" &&
    Number.isFinite(progressTotal) &&
    progressTotal > 0 &&
    typeof progressCompleted === "number" &&
    Number.isFinite(progressCompleted) &&
    progressCompleted >= 0 &&
    progressCompleted <= progressTotal

  const progressPercent = hasReliableProgress
    ? Math.round((progressCompleted / progressTotal) * 100)
    : null

  const showElapsed =
    isActiveWork && safeElapsedMs >= WAITING_ELAPSED_THRESHOLD_MS
  const showSlowPrompt =
    isActiveWork &&
    !isHumanWait &&
    !isStopping &&
    safeElapsedMs >= WAITING_SLOW_STEP_THRESHOLD_MS

  const phaseText = isDisconnected
    ? connectionState === "resyncing"
      ? "正在校正最新快照…"
      : "连接中断，正在重连…"
    : WAITING_PHASE_LABELS[phase]

  const safeActiveLabel = sanitizeDiagnosticText(
    activeLabel ??
      (toolName
        ? `工具 ${toolName} 正在执行`
        : phase === "awaiting_approval"
          ? "已暂停循环动效，等待人工确认"
          : phase === "awaiting_rebind"
            ? "宿主授权已过期，重新绑定后可继续"
            : phase === "stopped"
              ? terminalSummary ?? "已安全停止，已保存成果保持不变"
              : phase === "idle"
                ? "助手就绪"
                : phaseText),
  )

  const tone = isDisconnected || phase === "error"
    ? {
        border: "var(--ms-asst-danger-border, #fca5a5)",
        bg: "var(--ms-asst-danger-soft, #fef2f2)",
        fg: "var(--ms-asst-danger, #b91c1c)",
      }
    : isHumanWait || phase === "stopping" || showSlowPrompt
      ? {
          border: "var(--ms-asst-warning-border, #fcd34d)",
          bg: "var(--ms-asst-warning-soft, #fffbeb)",
          fg: "var(--ms-asst-warning, #9a4b13)",
        }
      : phase === "compacting" || phase === "tool_wait" || phase === "thinking"
        ? {
            border: "var(--ms-asst-info-border, #93c5fd)",
            bg: "var(--ms-asst-info-soft, #eff6ff)",
            fg: "var(--ms-asst-info, #1d4ed8)",
          }
        : {
            border: "var(--ms-asst-border, #cbd5e1)",
            bg: "var(--ms-asst-surface-muted, #f8fafc)",
            fg: "var(--ms-asst-fg, #0f172a)",
          }

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid={testIdPrefix}
      data-phase={phase}
      data-connection-state={connectionState}
      data-reduced-motion={effectiveReducedMotion ? "true" : "false"}
      data-should-animate={shouldAnimate ? "true" : "false"}
      data-animations-paused={isHumanWait ? "true" : "false"}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "6px",
        padding: "8px 10px",
        borderRadius: "var(--ms-asst-radius, 10px)",
        border: `1px solid ${tone.border}`,
        background: tone.bg,
        color: tone.fg,
        fontSize: "12px",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          flexWrap: "wrap",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "6px",
            minWidth: 0,
            flex: 1,
          }}
        >
          <span
            aria-hidden="true"
            data-testid={`${testIdPrefix}-indicator`}
            className={shouldAnimate ? "ms-asst-pulse" : undefined}
            style={{
              display: "inline-block",
              width: "8px",
              height: "8px",
              borderRadius: "999px",
              background: "currentColor",
              flexShrink: 0,
            }}
          />
          <strong style={{ whiteSpace: "nowrap" }}>{phaseText}</strong>
          <span
            data-testid={`${testIdPrefix}-label`}
            style={{
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              color: "var(--ms-asst-fg, #0f172a)",
            }}
            title={safeActiveLabel}
          >
            {safeActiveLabel}
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
          {showElapsed ? (
            <span
              data-testid={`${testIdPrefix}-elapsed`}
              style={{
                fontFamily: "var(--ms-asst-font-mono, monospace)",
                fontSize: "11px",
              }}
            >
              已耗时 {formatElapsedCompact(safeElapsedMs)}
            </span>
          ) : null}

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
                border: "1px solid currentColor",
                background: "var(--ms-asst-surface, #ffffff)",
                color: "currentColor",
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
              aria-label={isStopping ? "正在停止助手运行" : "停止助手运行"}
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
        </div>
      </div>

      {hasReliableProgress && progressPercent !== null ? (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
          }}
        >
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progressPercent}
            aria-label={safeActiveLabel}
            style={{
              flex: 1,
              height: "6px",
              borderRadius: "999px",
              overflow: "hidden",
              background: "var(--ms-asst-border, #cbd5e1)",
            }}
          >
            <div
              style={{
                width: `${progressPercent}%`,
                height: "100%",
                background: "var(--ms-asst-accent, #d97757)",
              }}
            />
          </div>
          <span
            data-testid={`${testIdPrefix}-progress`}
            style={{
              fontFamily: "var(--ms-asst-font-mono, monospace)",
              fontSize: "11px",
            }}
          >
            {progressCompleted}/{progressTotal} ({progressPercent}%)
          </span>
        </div>
      ) : null}

      {showSlowPrompt ? (
        <div
          data-testid={`${testIdPrefix}-slow-prompt`}
          style={{ fontSize: "11px", fontWeight: 500 }}
        >
          当前步骤已超过 15 秒，可随时点击“停止”终止在途任务。
        </div>
      ) : null}
    </div>
  )
}
