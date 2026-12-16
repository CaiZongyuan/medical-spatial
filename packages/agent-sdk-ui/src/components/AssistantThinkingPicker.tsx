import * as React from "react"
import {
  resolveThinkingLevelFallback,
  type ModelCatalogEntry,
  type ThinkingFallbackResolution,
  type ThinkingLevel,
} from "@medical-spatial/agent-sdk"
import { sanitizeDiagnosticText } from "../sanitize.js"
import { THINKING_LEVEL_LABELS } from "../view-model.js"

const CORE_THINKING_OPTIONS: readonly ThinkingLevel[] = [
  "off",
  "low",
  "medium",
  "high",
]

export interface AssistantThinkingPickerProps {
  readonly model: Pick<
    ModelCatalogEntry,
    | "providerId"
    | "modelId"
    | "displayName"
    | "reasoning"
    | "supportedThinkingLevels"
    | "defaultThinkingLevel"
  >
  readonly requestedLevel: ThinkingLevel
  /**
   * Optional authoritative `submittedThinkingLevel` returned by the runtime's
   * `ModelSelectionState` / `TurnReceipt`; defaults to `resolveThinkingLevelFallback`.
   */
  readonly submittedLevel?: ThinkingLevel
  readonly disabled?: boolean
  readonly label?: string
  readonly testIdPrefix?: string
  readonly onSelectLevel: (
    requested: ThinkingLevel,
    resolution: ThinkingFallbackResolution,
  ) => void
}

function fallbackReasonText(
  reason: ThinkingFallbackResolution["reason"],
): string {
  switch (reason) {
    case "reasoning_disabled":
      return "当前模型未启用思考能力，已自动回退为关闭 (off)"
    case "clamped_down":
      return "当前模型不支持该高档位，已按能力上限自动降档"
    case "model_default":
      return "当前模型已回退至默认思考档位"
    case "supported":
    default:
      return "当前档位与模型实际提交能力一致"
  }
}

/**
 * Shared model-aware Thinking Level Picker (`@medical-spatial/agent-sdk-ui`).
 * Applies `resolveThinkingLevelFallback` from `@medical-spatial/agent-sdk` and
 * explicitly shows both the requested level and the actual submitted `thinkingLevel`.
 */
export function AssistantThinkingPicker({
  model,
  requestedLevel,
  submittedLevel,
  disabled = false,
  label = "思考档位 (thinkingLevel)",
  testIdPrefix = "assistant-thinking-picker",
  onSelectLevel,
}: AssistantThinkingPickerProps) {
  const resolution = React.useMemo(
    () => resolveThinkingLevelFallback(requestedLevel, model),
    [requestedLevel, model],
  )
  const effectiveSubmitted = submittedLevel ?? resolution.submittedThinkingLevel
  const fallbackApplied =
    resolution.fallbackApplied || effectiveSubmitted !== requestedLevel

  const visibleLevels = React.useMemo(() => {
    const merged = new Set<ThinkingLevel>(CORE_THINKING_OPTIONS)
    merged.add(requestedLevel)
    merged.add(effectiveSubmitted)
    for (const lvl of model.supportedThinkingLevels) {
      merged.add(lvl)
    }
    const order: readonly ThinkingLevel[] = [
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]
    return order.filter((lvl) => merged.has(lvl))
  }, [model.supportedThinkingLevels, requestedLevel, effectiveSubmitted])

  return (
    <div
      data-testid={testIdPrefix}
      data-requested-thinking={requestedLevel}
      data-submitted-thinking={effectiveSubmitted}
      data-fallback-applied={fallbackApplied ? "true" : "false"}
      data-fallback-reason={resolution.reason}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "8px",
        padding: "10px 12px",
        borderRadius: "var(--ms-asst-radius, 10px)",
        border: "1px solid var(--ms-asst-border, #e2e8f0)",
        background: "var(--ms-asst-surface, #ffffff)",
        color: "var(--ms-asst-fg, #0f172a)",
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
        <span style={{ fontSize: "12px", fontWeight: 600 }}>{label}</span>
        <span
          data-testid={`${testIdPrefix}-submitted-badge`}
          data-submitted-thinking={effectiveSubmitted}
          style={{
            padding: "2px 7px",
            borderRadius: "999px",
            fontSize: "11px",
            fontWeight: 600,
            fontFamily: "var(--ms-asst-font-mono, monospace)",
            border: fallbackApplied
              ? "1px solid var(--ms-asst-warning-border, #fcd34d)"
              : "1px solid var(--ms-asst-accent-border, #d97757)",
            background: fallbackApplied
              ? "var(--ms-asst-warning-soft, #fffbeb)"
              : "var(--ms-asst-accent-soft, #fff0eb)",
            color: fallbackApplied
              ? "var(--ms-asst-warning, #9a4b13)"
              : "var(--ms-asst-accent, #ae5132)",
          }}
        >
          实际提交：{effectiveSubmitted}
        </span>
      </div>

      <div
        role="group"
        aria-label={label}
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: "6px",
        }}
      >
        {visibleLevels.map((level) => {
          const isSelectable = model.reasoning
            ? model.supportedThinkingLevels.includes(level)
            : level === "off"
          const isSubmittedActive = effectiveSubmitted === level
          const isRequestedOnly =
            requestedLevel === level && effectiveSubmitted !== level

          return (
            <button
              key={level}
              type="button"
              className="ms-asst-focusable"
              disabled={disabled || !isSelectable}
              aria-pressed={isSubmittedActive}
              data-testid={`${testIdPrefix}-opt-${level}`}
              data-thinking-level={level}
              data-supported={isSelectable ? "true" : "false"}
              data-active-submitted={isSubmittedActive ? "true" : "false"}
              data-requested-fallback={isRequestedOnly ? "true" : "false"}
              onClick={() => {
                const nextRes = resolveThinkingLevelFallback(level, model)
                onSelectLevel(level, nextRes)
              }}
              title={
                isSelectable
                  ? `切换思考档位为 ${THINKING_LEVEL_LABELS[level]}`
                  : `当前模型 ${sanitizeDiagnosticText(model.displayName)} 不支持 ${level}`
              }
              style={{
                padding: "4px 9px",
                fontSize: "11px",
                fontWeight: isSubmittedActive ? 700 : 500,
                fontFamily: "var(--ms-asst-font-mono, monospace)",
                borderRadius: "7px",
                border: isSubmittedActive
                  ? "1.5px solid var(--ms-asst-accent, #d97757)"
                  : isRequestedOnly
                    ? "1px dashed var(--ms-asst-warning-border, #f59e0b)"
                    : "1px solid var(--ms-asst-border, #cbd5e1)",
                background: isSubmittedActive
                  ? "var(--ms-asst-accent, #d97757)"
                  : !isSelectable
                    ? "var(--ms-asst-surface-muted, #f1f5f9)"
                    : "var(--ms-asst-surface, #ffffff)",
                color: isSubmittedActive
                  ? "var(--ms-asst-accent-fg, #ffffff)"
                  : !isSelectable
                    ? "var(--ms-asst-fg-muted, #94a3b8)"
                    : "var(--ms-asst-fg, #0f172a)",
                opacity: !isSelectable || disabled ? 0.55 : 1,
                cursor: !isSelectable || disabled ? "not-allowed" : "pointer",
                textDecoration: !isSelectable ? "line-through" : "none",
              }}
            >
              {level}
            </button>
          )
        })}
      </div>

      {fallbackApplied ? (
        <div
          role="status"
          aria-live="polite"
          data-testid={`${testIdPrefix}-fallback-notice`}
          style={{
            padding: "6px 8px",
            borderRadius: "6px",
            fontSize: "11px",
            border: "1px solid var(--ms-asst-warning-border, #fcd34d)",
            background: "var(--ms-asst-warning-soft, #fffbeb)",
            color: "var(--ms-asst-warning, #9a4b13)",
          }}
        >
          <strong>已触发档位回退：</strong>
          请求 <code style={{ fontFamily: "var(--ms-asst-font-mono, monospace)" }}>{requestedLevel}</code>{" "}
          → 实际提交{" "}
          <code style={{ fontFamily: "var(--ms-asst-font-mono, monospace)" }}>{effectiveSubmitted}</code>
          （{fallbackReasonText(resolution.reason)}）
        </div>
      ) : (
        <div
          style={{
            fontSize: "11px",
            color: "var(--ms-asst-fg-muted, #64748b)",
          }}
          data-testid={`${testIdPrefix}-aligned-note`}
        >
          请求档位与提交能力一致（{THINKING_LEVEL_LABELS[effectiveSubmitted]}）
        </div>
      )}
    </div>
  )
}
