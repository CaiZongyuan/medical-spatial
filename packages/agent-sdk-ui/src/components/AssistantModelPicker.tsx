import * as React from "react"
import {
  evaluateEgressPolicy,
  type EgressAuthorizationPolicy,
  type ModelCatalogEntry,
  type ModelSelectionState,
} from "@medical-spatial/agent-sdk"
import { sanitizeDiagnosticText } from "../sanitize.js"
import {
  DESTINATION_CLASS_LABELS,
  MODEL_SOURCE_LABELS,
} from "../view-model.js"

export interface AssistantModelPickerProps {
  readonly models: readonly ModelCatalogEntry[]
  readonly selection: ModelSelectionState
  readonly egressPolicy?: EgressAuthorizationPolicy
  readonly explicitMockEnabled?: boolean
  readonly disabled?: boolean
  readonly label?: string
  readonly id?: string
  readonly testIdPrefix?: string
  readonly onSelectModel: (model: ModelCatalogEntry) => void
}

function modelKey(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`
}

function checkModelEgressStatus(
  model: ModelCatalogEntry,
  policy: EgressAuthorizationPolicy | undefined,
  explicitMockEnabled: boolean,
): { readonly allowed: boolean; readonly reason: string | null } {
  if (!policy) return { allowed: true, reason: null }
  try {
    evaluateEgressPolicy({
      model,
      policy,
      hasImagePayload: false,
      hasTools: false,
      explicitMockEnabled,
    })
    return { allowed: true, reason: null }
  } catch (error) {
    return {
      allowed: false,
      reason: sanitizeDiagnosticText(
        error instanceof Error ? error.message : String(error),
      ),
    }
  }
}

/**
 * Shared catalog-driven Model Picker (`@medical-spatial/agent-sdk-ui`).
 * Displays model capabilities (`imageInput`, `toolCalling`, `thinkingLevels`) and
 * inference destination egress class (`local` / `private_vpc` / `cloud`), and keeps
 * visible options aligned with the actual submitted `ModelSelectionState`.
 */
export function AssistantModelPicker({
  models,
  selection,
  egressPolicy,
  explicitMockEnabled = false,
  disabled = false,
  label = "推理模型与外发目的地",
  id,
  testIdPrefix = "assistant-model-picker",
  onSelectModel,
}: AssistantModelPickerProps) {
  const autoId = React.useId()
  const selectId = id ?? `ms-asst-model-${autoId}`
  const descId = `${selectId}-capabilities`

  const selectedKey = modelKey(selection.providerId, selection.modelId)
  const activeEntry = React.useMemo(
    () =>
      models.find(
        (m) =>
          m.providerId === selection.providerId &&
          m.modelId === selection.modelId,
      ) ?? null,
    [models, selection.providerId, selection.modelId],
  )

  const egressCheck = React.useMemo(() => {
    if (!activeEntry) {
      return {
        allowed: false,
        reason: sanitizeDiagnosticText(
          `所选模型 ${selection.providerId}/${selection.modelId} 不在当前可用目录中（已失效或已移除），请重新选择目录中的模型。`,
        ),
      }
    }
    return checkModelEgressStatus(activeEntry, egressPolicy, explicitMockEnabled)
  }, [
    activeEntry,
    egressPolicy,
    explicitMockEnabled,
    selection.providerId,
    selection.modelId,
  ])

  const destMeta = DESTINATION_CLASS_LABELS[selection.destinationClass]
  const thinkingSummary = activeEntry
    ? activeEntry.reasoning
      ? activeEntry.supportedThinkingLevels.join(" / ")
      : "off（不支持思考）"
    : selection.submittedThinkingLevel

  const handleChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    const nextKey = event.target.value
    const found = models.find(
      (entry) => modelKey(entry.providerId, entry.modelId) === nextKey,
    )
    if (found) {
      onSelectModel(found)
    }
  }

  return (
    <div
      data-testid={testIdPrefix}
      data-selected-provider={selection.providerId}
      data-selected-model={selection.modelId}
      data-destination-class={selection.destinationClass}
      data-destination-tier={destMeta.tierTag}
      data-supports-images={selection.supportsImages ? "true" : "false"}
      data-supports-tools={selection.supportsTools ? "true" : "false"}
      data-stale-selection={activeEntry === null ? "true" : "false"}
      data-egress-allowed={egressCheck.allowed ? "true" : "false"}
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
        <label
          htmlFor={selectId}
          style={{
            fontSize: "12px",
            fontWeight: 600,
            color: "var(--ms-asst-fg, #0f172a)",
          }}
        >
          {label}
        </label>
        <span
          data-testid={`${testIdPrefix}-egress-badge`}
          data-destination-class={selection.destinationClass}
          title={destMeta.detail}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "4px",
            padding: "2px 7px",
            borderRadius: "999px",
            fontSize: "11px",
            fontWeight: 600,
            fontFamily: "var(--ms-asst-font-mono, monospace)",
            border:
              selection.destinationClass === "external_cloud"
                ? "1px solid var(--ms-asst-danger-border, #fca5a5)"
                : selection.destinationClass === "private_lan"
                  ? "1px solid var(--ms-asst-info-border, #93c5fd)"
                  : "1px solid var(--ms-asst-success-border, #86efac)",
            background:
              selection.destinationClass === "external_cloud"
                ? "var(--ms-asst-danger-soft, #fef2f2)"
                : selection.destinationClass === "private_lan"
                  ? "var(--ms-asst-info-soft, #eff6ff)"
                  : "var(--ms-asst-success-soft, #f0fdf4)",
            color:
              selection.destinationClass === "external_cloud"
                ? "var(--ms-asst-danger, #b91c1c)"
                : selection.destinationClass === "private_lan"
                  ? "var(--ms-asst-info, #1d4ed8)"
                  : "var(--ms-asst-success, #15803d)",
          }}
        >
          {destMeta.shortLabel} ({destMeta.tierTag})
        </span>
      </div>

      <select
        id={selectId}
        className="ms-asst-focusable"
        data-testid={`${testIdPrefix}-select`}
        aria-describedby={descId}
        disabled={disabled || models.length === 0}
        value={selectedKey}
        onChange={handleChange}
        style={{
          width: "100%",
          padding: "7px 10px",
          fontSize: "12px",
          fontWeight: 500,
          borderRadius: "calc(var(--ms-asst-radius, 10px) * 0.75)",
          border: "1px solid var(--ms-asst-border, #cbd5e1)",
          background: "var(--ms-asst-surface-muted, #f8fafc)",
          color: "var(--ms-asst-fg, #0f172a)",
          cursor: disabled ? "not-allowed" : "pointer",
        }}
      >
        {activeEntry === null ? (
          <option
            key={selectedKey}
            value={selectedKey}
            disabled
            data-testid={`${testIdPrefix}-stale-option`}
          >
            {`模型不可用（不在目录）：${sanitizeDiagnosticText(selection.providerId)}/${sanitizeDiagnosticText(selection.modelId)}`}
          </option>
        ) : null}
        {models.map((entry) => {
          const entryKey = modelKey(entry.providerId, entry.modelId)
          const entryDest = DESTINATION_CLASS_LABELS[entry.destinationClass]
          const entryEgress = checkModelEgressStatus(
            entry,
            egressPolicy,
            explicitMockEnabled,
          )
          const caps = [
            entry.supportsImages ? "图像" : "仅文本",
            entry.supportsTools ? "工具" : "无工具",
            entryDest.tierTag,
            entryEgress.allowed ? "" : "策略阻断",
          ]
            .filter(Boolean)
            .join(" · ")
          return (
            <option key={entryKey} value={entryKey}>
              {sanitizeDiagnosticText(entry.displayName)} [{caps}]
            </option>
          )
        })}
      </select>

      <div
        id={descId}
        data-testid={`${testIdPrefix}-capabilities`}
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: "6px",
          fontSize: "11px",
        }}
      >
        <span
          data-testid={`${testIdPrefix}-cap-image`}
          data-supported={selection.supportsImages ? "true" : "false"}
          style={{
            padding: "2px 6px",
            borderRadius: "6px",
            border: "1px solid var(--ms-asst-border, #cbd5e1)",
            background: selection.supportsImages
              ? "var(--ms-asst-accent-soft, #fff0eb)"
              : "var(--ms-asst-surface-muted, #f1f5f9)",
            color: selection.supportsImages
              ? "var(--ms-asst-accent, #ae5132)"
              : "var(--ms-asst-fg-muted, #64748b)",
            fontWeight: 600,
          }}
        >
          图像输入：{selection.supportsImages ? "支持" : "不支持"}
        </span>
        <span
          data-testid={`${testIdPrefix}-cap-tools`}
          data-supported={selection.supportsTools ? "true" : "false"}
          style={{
            padding: "2px 6px",
            borderRadius: "6px",
            border: "1px solid var(--ms-asst-border, #cbd5e1)",
            background: selection.supportsTools
              ? "var(--ms-asst-accent-soft, #fff0eb)"
              : "var(--ms-asst-surface-muted, #f1f5f9)",
            color: selection.supportsTools
              ? "var(--ms-asst-accent, #ae5132)"
              : "var(--ms-asst-fg-muted, #64748b)",
            fontWeight: 600,
          }}
        >
          工具调用：{selection.supportsTools ? "支持" : "不支持"}
        </span>
        <span
          data-testid={`${testIdPrefix}-cap-thinking`}
          style={{
            padding: "2px 6px",
            borderRadius: "6px",
            border: "1px solid var(--ms-asst-border, #cbd5e1)",
            background: "var(--ms-asst-surface-muted, #f1f5f9)",
            color: "var(--ms-asst-fg-muted, #475569)",
            fontFamily: "var(--ms-asst-font-mono, monospace)",
          }}
        >
          可用档位：{thinkingSummary}
        </span>
        <span
          data-testid={`${testIdPrefix}-source`}
          style={{
            padding: "2px 6px",
            borderRadius: "6px",
            border: "1px solid var(--ms-asst-border, #cbd5e1)",
            background: "var(--ms-asst-surface-muted, #f1f5f9)",
            color: "var(--ms-asst-fg-muted, #475569)",
          }}
        >
          来源：{MODEL_SOURCE_LABELS[selection.sourceKind]}
        </span>
      </div>

      {!egressCheck.allowed ? (
        <div
          role="status"
          aria-live="polite"
          data-testid={`${testIdPrefix}-egress-warning`}
          style={{
            padding: "6px 8px",
            borderRadius: "6px",
            fontSize: "11px",
            fontWeight: 500,
            border: "1px solid var(--ms-asst-danger-border, #fca5a5)",
            background: "var(--ms-asst-danger-soft, #fef2f2)",
            color: "var(--ms-asst-danger, #b91c1c)",
          }}
        >
          {activeEntry === null
            ? `模型不可用：${egressCheck.reason}`
            : `外发策略拦截（${destMeta.shortLabel} / ${destMeta.tierTag}）：${egressCheck.reason ?? "当前宿主策略不允许使用该推理目的地，请切换至获准模型。"}`}
        </div>
      ) : null}
    </div>
  )
}
