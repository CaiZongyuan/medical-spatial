import { sanitizeDiagnosticText } from "../sanitize.js"
import type {
  AssistantApprovalViewModel,
  AssistantConnectionState,
} from "../view-model.js"

export interface AssistantApprovalCardProps {
  readonly approval: AssistantApprovalViewModel
  readonly connectionState?: AssistantConnectionState
  readonly busy?: boolean
  readonly disabled?: boolean
  readonly testIdPrefix?: string
  readonly onApprove?: (approval: AssistantApprovalViewModel) => void
  readonly onDeny?: (approval: AssistantApprovalViewModel) => void
  readonly onSecondaryAction?: (approval: AssistantApprovalViewModel) => void
  readonly onInspect?: (approval: AssistantApprovalViewModel) => void
  readonly onRefreshStale?: (approval: AssistantApprovalViewModel) => void
}

/**
 * Shared static Approval Card (`@medical-spatial/agent-sdk-ui`).
 * - Accepts ONLY host-permitted sanitized `AssistantApprovalViewModel` fields.
 * - Explicitly distinguishes single tool/compute permission (`tool_execution_approval`)
 *   from host-owned domain approval (`host_domain_approval`).
 * - Disables mutating controls while disconnected/reconnecting/resyncing.
 * - Handles expired/stale approvals by replacing Approve/Deny with a safe refresh/recompare CTA.
 * - Keyboard operable with zero focus theft and polite `role="status"` announcements.
 */
export function AssistantApprovalCard({
  approval,
  connectionState = "connected",
  busy = false,
  disabled = false,
  testIdPrefix = "assistant-approval-card",
  onApprove,
  onDeny,
  onSecondaryAction,
  onInspect,
  onRefreshStale,
}: AssistantApprovalCardProps) {
  const isDisconnected = connectionState !== "connected"
  const isExpiredOrStale =
    approval.status === "expired" || approval.isStale === true
  const isResolved =
    approval.status === "allowed" || approval.status === "denied"
  const mutatingDisabled = disabled || busy || isDisconnected || isResolved

  const isToolApproval = approval.domainKind === "tool_execution_approval"
  const safeTitle = sanitizeDiagnosticText(approval.title)
  const safeSummary = sanitizeDiagnosticText(approval.summary)
  const safeBoundary = sanitizeDiagnosticText(approval.boundaryNotice)
  const safeRequestedBy = sanitizeDiagnosticText(approval.requestedBy)
  const safeStaleReason = sanitizeDiagnosticText(
    approval.staleReason ??
      "该待确认项已过期或基线发生变化，请先重新比较或刷新授权后再裁决。",
  )

  return (
    <article
      role="region"
      aria-label={`${approval.badgeLabel}：${safeTitle}`}
      data-testid={`${testIdPrefix}-${approval.id}`}
      data-approval-id={approval.id}
      data-approval-domain-kind={approval.domainKind}
      data-approval-status={approval.status}
      data-stale={isExpiredOrStale ? "true" : "false"}
      data-connection-state={connectionState}
      data-mutating-disabled={mutatingDisabled ? "true" : "false"}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "8px",
        padding: "10px 12px",
        borderRadius: "var(--ms-asst-radius, 10px)",
        border: isToolApproval
          ? "1.5px solid var(--ms-asst-warning-border, #f59e0b)"
          : "1.5px solid var(--ms-asst-accent-border, #d97757)",
        background: "var(--ms-asst-surface, #ffffff)",
        color: "var(--ms-asst-fg, #0f172a)",
        fontSize: "12px",
        boxShadow: "var(--ms-asst-shadow, none)",
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          flexWrap: "wrap",
        }}
      >
        <strong
          data-testid={`${testIdPrefix}-title-${approval.id}`}
          style={{
            fontSize: "12px",
            color: isToolApproval
              ? "var(--ms-asst-warning, #9a4b13)"
              : "var(--ms-asst-accent, #ae5132)",
          }}
        >
          {safeTitle}
        </strong>
        <span
          data-testid={`${testIdPrefix}-kind-badge-${approval.id}`}
          style={{
            padding: "2px 7px",
            borderRadius: "999px",
            fontSize: "10px",
            fontWeight: 700,
            border: isToolApproval
              ? "1px solid var(--ms-asst-warning-border, #fcd34d)"
              : "1px solid var(--ms-asst-accent-border, #d97757)",
            background: isToolApproval
              ? "var(--ms-asst-warning-soft, #fffbeb)"
              : "var(--ms-asst-accent-soft, #fff0eb)",
            color: isToolApproval
              ? "var(--ms-asst-warning, #9a4b13)"
              : "var(--ms-asst-accent, #ae5132)",
          }}
        >
          {sanitizeDiagnosticText(approval.badgeLabel)}
        </span>
      </div>

      {/* Summary */}
      <p
        style={{
          margin: 0,
          fontSize: "12px",
          lineHeight: 1.45,
          color: "var(--ms-asst-fg, #0f172a)",
        }}
      >
        {safeSummary}
      </p>

      {/* Explicit Boundary Separation Notice */}
      <div
        data-testid={`${testIdPrefix}-boundary-${approval.id}`}
        style={{
          padding: "6px 8px",
          borderRadius: "6px",
          fontSize: "11px",
          fontWeight: 500,
          border: isToolApproval
            ? "1px solid var(--ms-asst-warning-border, #fcd34d)"
            : "1px solid var(--ms-asst-accent-border, #d97757)",
          background: isToolApproval
            ? "var(--ms-asst-warning-soft, #fffbeb)"
            : "var(--ms-asst-accent-soft, #fff0eb)",
          color: isToolApproval
            ? "var(--ms-asst-warning, #9a4b13)"
            : "var(--ms-asst-accent, #ae5132)",
        }}
      >
        {safeBoundary}
      </div>

      {/* Host-Permitted Sanitized Metadata */}
      <dl
        style={{
          margin: 0,
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
          gap: "4px 12px",
          fontSize: "11px",
          fontFamily: "var(--ms-asst-font-mono, monospace)",
        }}
      >
        <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>
          <dt
            style={{
              display: "inline",
              color: "var(--ms-asst-fg-muted, #64748b)",
            }}
          >
            发起者：
          </dt>
          <dd style={{ display: "inline", margin: 0 }}>{safeRequestedBy}</dd>
        </div>
        {approval.metadata.map((row) => (
          <div key={row.label} style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            <dt
              style={{
                display: "inline",
                color: "var(--ms-asst-fg-muted, #64748b)",
              }}
            >
              {sanitizeDiagnosticText(row.label)}：
            </dt>
            <dd style={{ display: "inline", margin: 0 }}>
              {sanitizeDiagnosticText(row.value)}
            </dd>
          </div>
        ))}
      </dl>

      {/* Disconnected notice */}
      {isDisconnected ? (
        <div
          role="status"
          aria-live="polite"
          data-testid={`${testIdPrefix}-disconnected-${approval.id}`}
          style={{
            padding: "5px 8px",
            borderRadius: "6px",
            fontSize: "11px",
            border: "1px solid var(--ms-asst-danger-border, #fca5a5)",
            background: "var(--ms-asst-danger-soft, #fef2f2)",
            color: "var(--ms-asst-danger, #b91c1c)",
          }}
        >
          连接尚未恢复（{connectionState === "resyncing" ? "正在校正快照" : "正在重连"}
          ），已锁定审批操作按钮。
        </div>
      ) : null}

      {/* Actions: Resolved vs Stale/Expired vs Active Pending */}
      {isResolved ? (
        <div
          role="status"
          aria-live="polite"
          data-testid={`${testIdPrefix}-resolved-${approval.id}`}
          style={{
            padding: "6px 8px",
            borderRadius: "6px",
            fontSize: "11px",
            fontWeight: 600,
            border:
              approval.status === "allowed"
                ? "1px solid var(--ms-asst-success-border, #86efac)"
                : "1px solid var(--ms-asst-border, #cbd5e1)",
            background:
              approval.status === "allowed"
                ? "var(--ms-asst-success-soft, #f0fdf4)"
                : "var(--ms-asst-surface-muted, #f8fafc)",
            color:
              approval.status === "allowed"
                ? "var(--ms-asst-success, #15803d)"
                : "var(--ms-asst-fg-muted, #475569)",
          }}
        >
          已处理：{approval.status === "allowed" ? "已允许" : "已拒绝"}
        </div>
      ) : isExpiredOrStale ? (
        <div
          role="status"
          aria-live="polite"
          data-testid={`${testIdPrefix}-stale-${approval.id}`}
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "6px",
            padding: "7px 9px",
            borderRadius: "6px",
            fontSize: "11px",
            border: "1px solid var(--ms-asst-warning-border, #fcd34d)",
            background: "var(--ms-asst-warning-soft, #fffbeb)",
            color: "var(--ms-asst-warning, #9a4b13)",
          }}
        >
          <span>{safeStaleReason}</span>
          {onRefreshStale ? (
            <div>
              <button
                type="button"
                className="ms-asst-focusable"
                disabled={mutatingDisabled}
                onClick={() => onRefreshStale(approval)}
                data-testid={`${testIdPrefix}-refresh-${approval.id}`}
                style={{
                  padding: "4px 10px",
                  fontSize: "11px",
                  fontWeight: 600,
                  borderRadius: "6px",
                  border: "1px solid var(--ms-asst-accent, #d97757)",
                  background: "var(--ms-asst-accent, #d97757)",
                  color: "var(--ms-asst-accent-fg, #ffffff)",
                  opacity: mutatingDisabled ? 0.55 : 1,
                  cursor: mutatingDisabled ? "not-allowed" : "pointer",
                }}
              >
                {approval.staleActionLabel ?? "重新比较 / 刷新授权"}
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "6px",
            paddingTop: "2px",
          }}
        >
          {onInspect ? (
            <button
              type="button"
              className="ms-asst-focusable"
              onClick={() => onInspect(approval)}
              data-testid={`${testIdPrefix}-inspect-${approval.id}`}
              style={{
                padding: "4px 10px",
                fontSize: "11px",
                fontWeight: 600,
                borderRadius: "6px",
                border: "1px solid var(--ms-asst-border, #cbd5e1)",
                background: "var(--ms-asst-surface, #ffffff)",
                color: "var(--ms-asst-fg, #0f172a)",
                cursor: "pointer",
              }}
            >
              {approval.inspectActionLabel ?? "查看详情"}
            </button>
          ) : null}

          {onApprove ? (
            <button
              type="button"
              className="ms-asst-focusable"
              disabled={mutatingDisabled}
              onClick={() => onApprove(approval)}
              data-testid={`${testIdPrefix}-approve-${approval.id}`}
              style={{
                padding: "4px 10px",
                fontSize: "11px",
                fontWeight: 600,
                borderRadius: "6px",
                border: "1px solid var(--ms-asst-accent, #d97757)",
                background: "var(--ms-asst-accent, #d97757)",
                color: "var(--ms-asst-accent-fg, #ffffff)",
                opacity: mutatingDisabled ? 0.55 : 1,
                cursor: mutatingDisabled ? "not-allowed" : "pointer",
              }}
            >
              {approval.approveLabel ??
                (isToolApproval ? "允许本次调用" : "批准")}
            </button>
          ) : null}

          {onDeny ? (
            <button
              type="button"
              className="ms-asst-focusable"
              disabled={mutatingDisabled}
              onClick={() => onDeny(approval)}
              data-testid={`${testIdPrefix}-deny-${approval.id}`}
              style={{
                padding: "4px 10px",
                fontSize: "11px",
                fontWeight: 600,
                borderRadius: "6px",
                border: "1px solid var(--ms-asst-border, #cbd5e1)",
                background: "var(--ms-asst-surface-muted, #f8fafc)",
                color: "var(--ms-asst-fg, #0f172a)",
                opacity: mutatingDisabled ? 0.55 : 1,
                cursor: mutatingDisabled ? "not-allowed" : "pointer",
              }}
            >
              {approval.denyLabel ?? (isToolApproval ? "拒绝调用" : "拒绝")}
            </button>
          ) : null}

          {onSecondaryAction && approval.secondaryActionLabel ? (
            <button
              type="button"
              className="ms-asst-focusable"
              disabled={mutatingDisabled}
              onClick={() => onSecondaryAction(approval)}
              data-testid={`${testIdPrefix}-secondary-${approval.id}`}
              style={{
                padding: "4px 10px",
                fontSize: "11px",
                fontWeight: 500,
                borderRadius: "6px",
                border: "1px solid transparent",
                background: "transparent",
                color: "var(--ms-asst-fg-muted, #475569)",
                opacity: mutatingDisabled ? 0.55 : 1,
                cursor: mutatingDisabled ? "not-allowed" : "pointer",
              }}
            >
              {approval.secondaryActionLabel}
            </button>
          ) : null}
        </div>
      )}
    </article>
  )
}
