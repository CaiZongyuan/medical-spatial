import * as React from "react"
import type { ContextCompactionSnapshot } from "@medical-spatial/agent-sdk"
import { sanitizeDiagnosticDetails, sanitizeDiagnosticText } from "../sanitize.js"
import {
  groupAssistantActivityItems,
  type AssistantActivityItem,
  type AssistantRecoveryState,
} from "../view-model.js"

export const DEFAULT_RECENT_GROUP_LIMIT = 6

export interface AssistantEventTimelineProps {
  readonly items: readonly AssistantActivityItem[]
  readonly compactionSnapshots?: readonly ContextCompactionSnapshot[]
  readonly recoveryState?: AssistantRecoveryState | null
  readonly recentLimit?: number
  readonly knownSecrets?: readonly string[]
  readonly title?: string
  readonly testIdPrefix?: string
}

function statusSymbol(status: AssistantActivityItem["status"]): string {
  switch (status) {
    case "succeeded":
      return "✓"
    case "warning":
      return "!"
    case "error":
      return "✕"
    case "running":
      return "●"
    case "info":
    default:
      return "·"
  }
}

/**
 * Shared grouped activity timeline (`@medical-spatial/agent-sdk-ui`).
 * - Groups consecutive events cleanly, showing recent 6 by default with full expandable log.
 * - Preserves context compaction snapshots and recovery/resync/rebind badges.
 * - Strictly sanitizes ALL diagnostic messages & metadata before rendering.
 */
export function AssistantEventTimeline({
  items,
  compactionSnapshots = [],
  recoveryState = null,
  recentLimit = DEFAULT_RECENT_GROUP_LIMIT,
  knownSecrets = [],
  title = "活动时间线与压缩恢复记录",
  testIdPrefix = "assistant-event-timeline",
}: AssistantEventTimelineProps) {
  const [showFullLog, setShowFullLog] = React.useState(false)

  const groups = React.useMemo(
    () => groupAssistantActivityItems(items),
    [items],
  )
  const visibleGroups = showFullLog
    ? groups
    : groups.slice(Math.max(0, groups.length - recentLimit))
  const hiddenCount = Math.max(0, groups.length - visibleGroups.length)
  const latestCompaction =
    compactionSnapshots.length > 0
      ? compactionSnapshots[compactionSnapshots.length - 1]
      : null

  return (
    <section
      aria-label={title}
      data-testid={testIdPrefix}
      data-total-items={String(items.length)}
      data-total-groups={String(groups.length)}
      data-visible-groups={String(visibleGroups.length)}
      data-full-log-open={showFullLog ? "true" : "false"}
      data-compaction-count={String(
        recoveryState?.compactionCount ?? compactionSnapshots.length,
      )}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "8px",
        padding: "10px 12px",
        borderRadius: "var(--ms-asst-radius, 10px)",
        border: "1px solid var(--ms-asst-border, #cbd5e1)",
        background: "var(--ms-asst-surface, #ffffff)",
        color: "var(--ms-asst-fg, #0f172a)",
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
        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
          <strong style={{ fontSize: "12px" }}>{title}</strong>
          <span
            data-testid={`${testIdPrefix}-count`}
            style={{
              fontSize: "11px",
              fontFamily: "var(--ms-asst-font-mono, monospace)",
              color: "var(--ms-asst-fg-muted, #64748b)",
            }}
          >
            ({visibleGroups.length}/{groups.length} 组 · 共 {items.length} 条)
          </span>
        </div>

        {groups.length > recentLimit ? (
          <button
            type="button"
            className="ms-asst-focusable"
            aria-expanded={showFullLog}
            onClick={() => setShowFullLog((prev) => !prev)}
            data-testid={`${testIdPrefix}-toggle-full`}
            style={{
              padding: "3px 8px",
              fontSize: "11px",
              fontWeight: 600,
              borderRadius: "6px",
              border: "1px solid var(--ms-asst-border, #cbd5e1)",
              background: "var(--ms-asst-surface-muted, #f8fafc)",
              color: "var(--ms-asst-fg, #0f172a)",
              cursor: "pointer",
            }}
          >
            {showFullLog
              ? `仅看最近 ${recentLimit} 组`
              : `展开完整日志 (+${hiddenCount} 组)`}
          </button>
        ) : null}
      </div>

      {/* Preserved Context Compaction & Recovery Summary Banner */}
      {latestCompaction || (recoveryState && (recoveryState.compactionCount > 0 || recoveryState.resyncCount > 0 || recoveryState.scopeStatus !== "active")) ? (
        <div
          data-testid={`${testIdPrefix}-compaction-recovery-summary`}
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "6px",
            padding: "7px 9px",
            borderRadius: "7px",
            border: "1px solid var(--ms-asst-info-border, #93c5fd)",
            background: "var(--ms-asst-info-soft, #eff6ff)",
            color: "var(--ms-asst-info, #1d4ed8)",
            fontSize: "11px",
          }}
        >
          {latestCompaction ? (
            <span data-testid={`${testIdPrefix}-compaction-pill`}>
              上下文压缩 {sanitizeDiagnosticText(latestCompaction.snapshotId, knownSecrets)}：
              回收 {latestCompaction.reclaimedTokens} tokens · 保留{" "}
              {Object.keys(latestCompaction.pinnedRevisions).length} 项固定修订 ·{" "}
              {latestCompaction.preservedToolReceiptIds.length} 项回执
            </span>
          ) : null}
          {recoveryState && recoveryState.resyncCount > 0 ? (
            <span data-testid={`${testIdPrefix}-recovery-pill`}>
              断线恢复 {recoveryState.resyncCount} 次
              {recoveryState.lastResyncedSequence !== null
                ? `（已同步至 seq #${recoveryState.lastResyncedSequence}）`
                : ""}
            </span>
          ) : null}
          {recoveryState && recoveryState.scopeStatus !== "active" ? (
            <span
              data-testid={`${testIdPrefix}-scope-pill`}
              style={{
                fontWeight: 700,
                color: "var(--ms-asst-warning, #9a4b13)",
              }}
            >
              作用域状态：{recoveryState.scopeStatus}（纪元{" "}
              {sanitizeDiagnosticText(recoveryState.authorizationEpoch, knownSecrets)}）
            </span>
          ) : null}
        </div>
      ) : null}

      {visibleGroups.length === 0 ? (
        <div
          data-testid={`${testIdPrefix}-empty`}
          style={{
            fontSize: "11px",
            color: "var(--ms-asst-fg-muted, #64748b)",
            padding: "6px 2px",
          }}
        >
          暂无助手活动记录。
        </div>
      ) : (
        <ol
          data-testid={`${testIdPrefix}-list`}
          style={{
            listStyle: "none",
            margin: 0,
            padding: 0,
            display: "flex",
            flexDirection: "column",
            gap: "6px",
          }}
        >
          {visibleGroups.map((group) => {
            const latestItem = group.items[group.items.length - 1]!
            const safeSummary = sanitizeDiagnosticText(
              group.summaryText,
              knownSecrets,
            )
            const safeDetail = sanitizeDiagnosticText(
              latestItem.detail,
              knownSecrets,
            )
            const safeDetailsMap = latestItem.diagnosticDetails
              ? sanitizeDiagnosticDetails(
                  latestItem.diagnosticDetails,
                  knownSecrets,
                )
              : null

            return (
              <li
                key={group.groupId}
                data-testid={`${testIdPrefix}-group-${group.latestSequence}`}
                data-category={group.category}
                data-has-compaction={group.hasCompaction ? "true" : "false"}
                data-has-recovery={group.hasRecovery ? "true" : "false"}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                  padding: "7px 9px",
                  borderRadius: "7px",
                  border:
                    group.status === "error"
                      ? "1px solid var(--ms-asst-danger-border, #fca5a5)"
                      : group.hasCompaction || group.hasRecovery
                        ? "1px solid var(--ms-asst-info-border, #93c5fd)"
                        : "1px solid var(--ms-asst-border, #e2e8f0)",
                  background:
                    group.status === "error"
                      ? "var(--ms-asst-danger-soft, #fef2f2)"
                      : "var(--ms-asst-surface-muted, #f8fafc)",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "6px",
                    flexWrap: "wrap",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "6px",
                      minWidth: 0,
                    }}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        fontFamily: "var(--ms-asst-font-mono, monospace)",
                        fontWeight: 700,
                      }}
                    >
                      {statusSymbol(group.status)}
                    </span>
                    <span style={{ fontWeight: 600 }}>{safeSummary}</span>
                  </div>
                  <span
                    style={{
                      fontFamily: "var(--ms-asst-font-mono, monospace)",
                      fontSize: "10px",
                      color: "var(--ms-asst-fg-muted, #64748b)",
                    }}
                  >
                    #{group.latestSequence} · {group.label}
                  </span>
                </div>

                {safeDetail ? (
                  <div
                    data-testid={`${testIdPrefix}-detail-${group.latestSequence}`}
                    style={{
                      fontSize: "11px",
                      color:
                        group.status === "error"
                          ? "var(--ms-asst-danger, #b91c1c)"
                          : "var(--ms-asst-fg-muted, #475569)",
                      wordBreak: "break-word",
                    }}
                  >
                    {safeDetail}
                  </div>
                ) : null}

                {group.badges.length > 0 ? (
                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      gap: "4px",
                    }}
                  >
                    {group.badges.map((badge) => (
                      <span
                        key={badge}
                        style={{
                          padding: "1px 6px",
                          borderRadius: "4px",
                          fontSize: "10px",
                          fontFamily: "var(--ms-asst-font-mono, monospace)",
                          border: "1px solid var(--ms-asst-border, #cbd5e1)",
                          background: "var(--ms-asst-surface, #ffffff)",
                          color: "var(--ms-asst-fg-muted, #475569)",
                        }}
                      >
                        {sanitizeDiagnosticText(badge, knownSecrets)}
                      </span>
                    ))}
                  </div>
                ) : null}

                {latestItem.status === "error" &&
                safeDetailsMap &&
                Object.keys(safeDetailsMap).length > 0 ? (
                  <div
                    data-testid={`${testIdPrefix}-sanitized-diag-${group.latestSequence}`}
                    style={{
                      fontFamily: "var(--ms-asst-font-mono, monospace)",
                      fontSize: "10px",
                      color: "var(--ms-asst-danger, #b91c1c)",
                      padding: "4px 6px",
                      borderRadius: "4px",
                      background: "var(--ms-asst-surface, #ffffff)",
                      border: "1px dashed var(--ms-asst-danger-border, #fca5a5)",
                    }}
                  >
                    诊断摘要（已脱敏）：
                    {Object.entries(safeDetailsMap)
                      .slice(0, 4)
                      .map(([k, v]) => `${k}=${v}`)
                      .join(" · ")}
                  </div>
                ) : null}
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}
