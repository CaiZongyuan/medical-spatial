import type {
  AgentSessionEvent,
  ContextCompactionSnapshot,
  DurableSessionRecord,
  InferenceDestinationClass,
  ModelCatalogEntry,
  ModelSelectionState,
  ModelSourceKind,
  SessionStatus,
  ThinkingLevel,
  ToolApprovalRecord,
} from "@medical-spatial/agent-sdk"
import { sanitizeDiagnosticDetails, sanitizeDiagnosticText } from "./sanitize.js"

export type AssistantConnectionState =
  | "connected"
  | "reconnecting"
  | "resyncing"

export type AssistantWaitingPhase =
  | "idle"
  | "thinking"
  | "tool_wait"
  | "compacting"
  | "awaiting_approval"
  | "awaiting_rebind"
  | "stopping"
  | "stopped"
  | "reconnecting"
  | "error"

export type AssistantApprovalDomainKind =
  | "tool_execution_approval"
  | "host_domain_approval"

export interface AssistantApprovalMetadataRow {
  readonly label: string
  readonly value: string
}

/**
 * Strictly host-permitted sanitized view model for `AssistantApprovalCard`.
 * Generic UI components accept ONLY these safe fields — never raw DICOM pixels,
 * spatial transforms, credentials, or host internals.
 */
export interface AssistantApprovalViewModel {
  readonly id: string
  readonly domainKind: AssistantApprovalDomainKind
  readonly badgeLabel: string
  readonly title: string
  readonly summary: string
  readonly boundaryNotice: string
  readonly requestedBy: string
  readonly status: "pending" | "allowed" | "denied" | "expired"
  readonly isStale?: boolean
  readonly staleReason?: string | null
  readonly staleActionLabel?: string
  readonly inspectActionLabel?: string
  readonly approveLabel?: string
  readonly denyLabel?: string
  readonly secondaryActionLabel?: string
  readonly metadata: readonly AssistantApprovalMetadataRow[]
  readonly createdAt?: string
}

export type AssistantActivityCategory =
  | "session"
  | "model"
  | "turn"
  | "tool"
  | "approval"
  | "compaction"
  | "recovery"
  | "error"

export interface AssistantActivityItem {
  readonly id: string
  readonly sequence: number
  readonly timestamp: string
  readonly category: AssistantActivityCategory
  readonly eventType: string
  readonly title: string
  readonly detail?: string
  readonly status: "info" | "running" | "succeeded" | "warning" | "error"
  readonly badges?: readonly string[]
  readonly diagnosticCode?: string
  readonly diagnosticDetails?: Readonly<Record<string, string>>
  readonly compactedTurnCount?: number
  readonly reclaimedTokens?: number
  readonly preservedRevisionCount?: number
  readonly isRecoveryEvent?: boolean
}

export interface AssistantActivityGroup {
  readonly groupId: string
  readonly category: AssistantActivityCategory
  readonly label: string
  readonly latestSequence: number
  readonly latestTimestamp: string
  readonly status: AssistantActivityItem["status"]
  readonly items: readonly AssistantActivityItem[]
  readonly summaryText: string
  readonly badges: readonly string[]
  readonly hasCompaction: boolean
  readonly hasRecovery: boolean
}

export interface AssistantRecoveryState {
  readonly connectionState: AssistantConnectionState
  readonly resyncCount: number
  readonly lastResyncedSequence: number | null
  readonly compactionCount: number
  readonly latestCompactionSnapshotId: string | null
  readonly scopeStatus: "active" | "expired" | "revoked"
  readonly authorizationEpoch: string
  readonly invalidatedObservationCount: number
}

export const DESTINATION_CLASS_LABELS: Record<
  InferenceDestinationClass,
  { readonly shortLabel: string; readonly tierTag: string; readonly detail: string }
> = {
  local_loopback: {
    shortLabel: "本地回环",
    tierTag: "local",
    detail: "仅在本机回环地址推理，数据不离机",
  },
  private_lan: {
    shortLabel: "私有内网",
    tierTag: "private_vpc",
    detail: "院内/私有受控网络推理",
  },
  external_cloud: {
    shortLabel: "外部云端",
    tierTag: "cloud",
    detail: "外部云端推理目的地，需宿主显式放行外发策略",
  },
}

export const MODEL_SOURCE_LABELS: Record<ModelSourceKind, string> = {
  server_config: "服务端配置",
  user_config: "用户配置",
  approved_local_cli: "已批准本地 CLI",
  explicit_mock: "显式模拟",
}

export const THINKING_LEVEL_LABELS: Record<ThinkingLevel, string> = {
  off: "关闭 (off)",
  minimal: "极低 (minimal)",
  low: "低 (low)",
  medium: "中 (medium)",
  high: "高 (high)",
  xhigh: "极高 (xhigh)",
  max: "最高 (max)",
}

export const WAITING_PHASE_LABELS: Record<AssistantWaitingPhase, string> = {
  idle: "空闲",
  thinking: "思考中",
  tool_wait: "等待工具执行",
  compacting: "正在压缩上下文",
  awaiting_approval: "等待人工许可",
  awaiting_rebind: "授权已过期 · 待重绑",
  stopping: "正在停止",
  stopped: "已停止",
  reconnecting: "正在重连",
  error: "执行受阻",
}

export function formatElapsedCompact(elapsedMs: number): string {
  const safeMs = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0)
  const sec = safeMs / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const min = Math.floor(sec / 60)
  const rem = Math.round(sec % 60)
  return `${min}分${rem}秒`
}

export function deriveWaitingPhaseFromSession(
  sessionStatus: SessionStatus,
  connectionState: AssistantConnectionState,
  stopLifecycle: "none" | "stopping" | "stopped" = "none",
  activeToolName?: string | null,
): AssistantWaitingPhase {
  if (connectionState !== "connected") return "reconnecting"
  if (stopLifecycle === "stopping") return "stopping"
  if (stopLifecycle === "stopped" || sessionStatus === "stopped") {
    return "stopped"
  }
  if (sessionStatus === "awaiting_tool_approval") return "awaiting_approval"
  if (sessionStatus === "awaiting_rebind") return "awaiting_rebind"
  if (sessionStatus === "compacting") return "compacting"
  if (sessionStatus === "error") return "error"
  if (sessionStatus === "running") {
    return activeToolName ? "tool_wait" : "thinking"
  }
  return "idle"
}

/**
 * Projects a `@medical-spatial/agent-sdk` `ToolApprovalRecord` into a strictly
 * host-permitted sanitized `AssistantApprovalViewModel`.
 */
export function buildApprovalViewModelFromToolRecord(
  record: ToolApprovalRecord,
  options: {
    readonly hostLabel?: string
    readonly requestedBy?: string
    readonly summary?: string
    readonly isStale?: boolean
    readonly staleReason?: string | null
    readonly knownSecrets?: Iterable<string>
  } = {},
): AssistantApprovalViewModel {
  const revisionsSummary = Object.entries(record.boundPinnedRevisions)
    .map(([key, ref]) => `${key}=${ref}`)
    .join(", ")

  const isExpired = record.status === "expired"
  const metadata: AssistantApprovalMetadataRow[] = [
    { label: "工具名称", value: sanitizeDiagnosticText(record.toolName) },
    {
      label: "参数摘要",
      value: `${sanitizeDiagnosticText(record.argumentsDigest).slice(0, 16)}…`,
    },
    {
      label: "授权纪元",
      value: sanitizeDiagnosticText(record.boundAuthorizationEpoch),
    },
  ]
  if (revisionsSummary.length > 0) {
    metadata.push({
      label: "绑定修订",
      value: sanitizeDiagnosticText(revisionsSummary, options.knownSecrets),
    })
  }
  if (options.hostLabel) {
    metadata.push({
      label: "宿主边界",
      value: sanitizeDiagnosticText(options.hostLabel),
    })
  }

  return {
    id: record.approvalId,
    domainKind: "tool_execution_approval",
    badgeLabel: "单次工具/计算许可",
    title: `允许执行工具：${sanitizeDiagnosticText(record.toolName)}`,
    summary: sanitizeDiagnosticText(
      options.summary ??
        `请求以幂等键 ${record.idempotencyKey} 执行一次受控宿主工具调用。`,
      options.knownSecrets,
    ),
    boundaryNotice:
      "权限边界：仅允许本次单次工具/计算调用，不等于批准宿主领域修订、签发医嘱或推进临床认可版本。",
    requestedBy: sanitizeDiagnosticText(
      options.requestedBy ?? record.decidedBy ?? "assistant-session",
    ),
    status: record.status,
    isStale: options.isStale === true || isExpired,
    staleReason:
      options.staleReason ??
      (isExpired
        ? "该工具许可已因授权纪元变化或超时过期，请先刷新宿主授权后再继续。"
        : null),
    staleActionLabel: "刷新授权作用域",
    approveLabel: "允许本次调用",
    denyLabel: "拒绝调用",
    metadata,
    createdAt: record.createdAt,
  }
}

/**
 * Converts raw `@medical-spatial/agent-sdk` `AgentSessionEvent` items into
 * strictly sanitized `AssistantActivityItem[]` suitable for `AssistantEventTimeline`.
 */
export function projectSessionEventsToActivityItems(
  events: readonly AgentSessionEvent[],
  compactionSnapshots: readonly ContextCompactionSnapshot[] = [],
  knownSecrets: Iterable<string> = [],
): AssistantActivityItem[] {
  const compactionById = new Map<string, ContextCompactionSnapshot>(
    compactionSnapshots.map((snap) => [snap.snapshotId, snap]),
  )

  return events.map((ev) => {
    const payload = ev.payload ?? {}
    const sanitizedDetails = sanitizeDiagnosticDetails(payload, knownSecrets)
    const id = `${ev.sessionId}:${ev.sequence}:${ev.type}`

    switch (ev.type) {
      case "session.created": {
        const ms =
          payload.modelSelection &&
          typeof payload.modelSelection === "object"
            ? (payload.modelSelection as Record<string, unknown>)
            : null
        const providerId = String(
          ms?.providerId ?? payload.providerId ?? "",
        ).trim()
        const modelId = String(ms?.modelId ?? payload.modelId ?? "").trim()
        const modelLabel =
          providerId && modelId
            ? `${providerId}/${modelId}`
            : modelId || providerId || "未指定"
        const scopeObj =
          payload.scope && typeof payload.scope === "object"
            ? (payload.scope as Record<string, unknown>)
            : null
        const wsId = String(
          payload.workspaceId ?? scopeObj?.workspaceId ?? "-",
        )
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "session",
          eventType: ev.type,
          title: "建立助手持久会话",
          detail: sanitizeDiagnosticText(
            `工作空间 ${wsId} · 模型 ${modelLabel}`,
            knownSecrets,
          ),
          status: "succeeded",
          badges: ["持久会话"],
          diagnosticDetails: sanitizedDetails,
        }
      }
      case "model.selected": {
        const requested = String(payload.requestedThinkingLevel ?? "off")
        const submitted = String(payload.submittedThinkingLevel ?? "off")
        const fallback = payload.fallbackApplied === true
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "model",
          eventType: ev.type,
          title: `切换模型：${sanitizeDiagnosticText(String(payload.providerId ?? ""))}/${sanitizeDiagnosticText(String(payload.modelId ?? ""))}`,
          detail: fallback
            ? `思考档位已回退：请求 ${requested} → 实际提交 ${submitted} (${sanitizeDiagnosticText(String(payload.fallbackReason ?? "clamped_down"))})`
            : `思考档位：${submitted} · 图像=${payload.supportsImages ? "支持" : "不支持"} · 工具=${payload.supportsTools ? "支持" : "不支持"}`,
          status: fallback ? "warning" : "info",
          badges: fallback
            ? [`回退 ${requested}→${submitted}`, String(payload.destinationClass ?? "local")]
            : [`档位 ${submitted}`, String(payload.destinationClass ?? "local")],
          diagnosticDetails: sanitizedDetails,
        }
      }
      case "turn.started":
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "turn",
          eventType: ev.type,
          title: "开始处理回合",
          detail: sanitizeDiagnosticText(
            `提交档位 ${String(payload.submittedThinkingLevel ?? "-")} · turn ${String(payload.turnId ?? "-")}`,
            knownSecrets,
          ),
          status: "running",
          badges: [String(payload.submittedThinkingLevel ?? "off")],
        }
      case "turn.text_delta":
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "turn",
          eventType: ev.type,
          title: "收到流式回复",
          detail: sanitizeDiagnosticText(
            `turn ${String(payload.turnId ?? "-")} 流式文本更新`,
            knownSecrets,
          ),
          status: "info",
          badges: ["流式输出"],
        }
      case "turn.completed":
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "turn",
          eventType: ev.type,
          title: "回合完成",
          detail: sanitizeDiagnosticText(
            `实际提交档位 ${String(payload.submittedThinkingLevel ?? "-")} · 状态 ${String(payload.status ?? "completed")}`,
            knownSecrets,
          ),
          status: "succeeded",
          badges: [
            `submitted:${String(payload.submittedThinkingLevel ?? "-")}`,
          ],
        }
      case "turn.failed":
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "error",
          eventType: ev.type,
          title: "回合受阻（诊断已脱敏）",
          detail: sanitizeDiagnosticText(
            String(payload.message ?? payload.errorMessage ?? payload.errorCode ?? "执行失败"),
            knownSecrets,
          ),
          status: "error",
          badges: [sanitizeDiagnosticText(String(payload.errorCode ?? "ERROR"))],
          diagnosticCode: sanitizeDiagnosticText(
            String(payload.errorCode ?? "ERROR"),
          ),
          diagnosticDetails: sanitizedDetails,
        }
      case "tool.approval_requested":
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "approval",
          eventType: ev.type,
          title: `等待工具许可：${sanitizeDiagnosticText(String(payload.toolName ?? "tool"))}`,
          detail: sanitizeDiagnosticText(
            `许可单 ${String(payload.approvalId ?? "-")} · 单次工具许可（非领域审批）`,
            knownSecrets,
          ),
          status: "warning",
          badges: ["待人工许可", "tool_execution_approval"],
        }
      case "tool.approval_resolved":
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "approval",
          eventType: ev.type,
          title: `工具许可已裁决：${payload.decision === "allow" ? "允许" : "拒绝"}`,
          detail: sanitizeDiagnosticText(
            `工具 ${String(payload.toolName ?? "-")} · 裁决人 ${String(payload.decidedBy ?? "-")}`,
            knownSecrets,
          ),
          status: payload.decision === "allow" ? "succeeded" : "warning",
          badges: [payload.decision === "allow" ? "已允许" : "已拒绝"],
        }
      case "tool.executed":
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "tool",
          eventType: ev.type,
          title: `工具已执行：${sanitizeDiagnosticText(String(payload.toolName ?? "tool"))}`,
          detail: sanitizeDiagnosticText(
            `回执 ${String(payload.receiptId ?? "-")} ${payload.externalReceiptId ? `· 外部回执 ${String(payload.externalReceiptId)}` : ""}`,
            knownSecrets,
          ),
          status: "succeeded",
          badges: ["已收回执"],
        }
      case "tool.replayed":
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "recovery",
          eventType: ev.type,
          title: `幂等回放已复用回执：${sanitizeDiagnosticText(String(payload.toolName ?? "tool"))}`,
          detail: sanitizeDiagnosticText(
            `复用既有回执 ${String(payload.receiptId ?? "-")}，未重复产生副作用`,
            knownSecrets,
          ),
          status: "info",
          badges: ["幂等恢复", "0重复执行"],
          isRecoveryEvent: true,
        }
      case "context.compacted": {
        const snapId =
          typeof payload.snapshotId === "string" ? payload.snapshotId : ""
        const snap = compactionById.get(snapId)
        const compactedTurns =
          typeof payload.compactedTurnCount === "number"
            ? payload.compactedTurnCount
            : (snap?.compactedTurnCount ?? 0)
        const reclaimed =
          typeof payload.reclaimedTokens === "number"
            ? payload.reclaimedTokens
            : (snap?.reclaimedTokens ?? 0)
        const pinnedCount = snap
          ? Object.keys(snap.pinnedRevisions).length
          : Object.keys(
              (payload.pinnedRevisions as Record<string, unknown> | undefined) ??
                {},
            ).length
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "compaction",
          eventType: ev.type,
          title: `上下文已压缩（保留固定修订与回执）`,
          detail: sanitizeDiagnosticText(
            `压缩 ${compactedTurns} 轮对话 · 回收 ${reclaimed} tokens · 保留 ${pinnedCount} 项固定修订`,
            knownSecrets,
          ),
          status: "info",
          badges: [
            "上下文压缩",
            `-${reclaimed} tok`,
            `修订×${pinnedCount}`,
          ],
          compactedTurnCount: compactedTurns,
          reclaimedTokens: reclaimed,
          preservedRevisionCount: pinnedCount,
        }
      }
      case "scope.rebind_required":
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "recovery",
          eventType: ev.type,
          title: "授权已过期 · 等待宿主重新绑定",
          detail: sanitizeDiagnosticText(
            String(payload.reason ?? "过期前的观察已标记失效，重绑后需重新采集"),
            knownSecrets,
          ),
          status: "warning",
          badges: ["授权过期", "待重绑"],
          isRecoveryEvent: true,
        }
      case "scope.rebound":
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "recovery",
          eventType: ev.type,
          title: "宿主作用域已恢复重绑",
          detail: sanitizeDiagnosticText(
            `新纪元 ${String(payload.authorizationEpoch ?? "-")}`,
            knownSecrets,
          ),
          status: "succeeded",
          badges: ["恢复完成", String(payload.authorizationEpoch ?? "rebound")],
          isRecoveryEvent: true,
        }
      case "session.snapshot":
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "recovery",
          eventType: ev.type,
          title: "断线缺口快照校正完成",
          detail: sanitizeDiagnosticText(
            `已从权威快照同步至 seq #${ev.sequence}，恢复操作权限`,
            knownSecrets,
          ),
          status: "succeeded",
          badges: ["断线恢复", "快照校正"],
          isRecoveryEvent: true,
        }
      case "session.stopped":
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "session",
          eventType: ev.type,
          title: "会话已安全停止",
          detail: sanitizeDiagnosticText(
            String(payload.reason ?? "用户请求停止运行，已保存成果保持不变"),
            knownSecrets,
          ),
          status: "warning",
          badges: ["已停止"],
        }
      default:
        return {
          id,
          sequence: ev.sequence,
          timestamp: ev.timestamp,
          category: "session",
          eventType: ev.type,
          title: sanitizeDiagnosticText(ev.type),
          detail: sanitizeDiagnosticText(
            String(payload.summary ?? payload.message ?? ""),
            knownSecrets,
          ),
          status: "info",
        }
    }
  })
}

const CATEGORY_LABELS: Record<AssistantActivityCategory, string> = {
  session: "会话状态",
  model: "模型与档位",
  turn: "对话回合",
  tool: "工具活动",
  approval: "许可与确认",
  compaction: "上下文压缩",
  recovery: "恢复与续接",
  error: "诊断告警",
}

/**
 * Groups consecutive events of the same category (while preserving standalone
 * compaction, approval, and recovery milestones) so the timeline stays scannable.
 */
export function groupAssistantActivityItems(
  items: readonly AssistantActivityItem[],
): AssistantActivityGroup[] {
  const ordered = [...items].sort((a, b) => a.sequence - b.sequence)
  const groups: AssistantActivityGroup[] = []

  for (const item of ordered) {
    const prev = groups[groups.length - 1]
    const shouldMergeWithPrev =
      prev !== undefined &&
      prev.category === item.category &&
      item.category !== "compaction" &&
      item.category !== "approval" &&
      item.category !== "recovery"

    if (shouldMergeWithPrev) {
      const mergedItems = [...prev.items, item]
      const mergedBadges = Array.from(
        new Set([...prev.badges, ...(item.badges ?? [])]),
      ).slice(0, 4)
      groups[groups.length - 1] = {
        ...prev,
        latestSequence: item.sequence,
        latestTimestamp: item.timestamp,
        status: item.status,
        items: mergedItems,
        summaryText:
          mergedItems.length > 1
            ? `${item.title}（本组共 ${mergedItems.length} 条）`
            : item.title,
        badges: mergedBadges,
        hasCompaction: prev.hasCompaction,
        hasRecovery: prev.hasRecovery || item.isRecoveryEvent === true,
      }
    } else {
      groups.push({
        groupId: `grp-${item.sequence}-${item.category}`,
        category: item.category,
        label: CATEGORY_LABELS[item.category],
        latestSequence: item.sequence,
        latestTimestamp: item.timestamp,
        status: item.status,
        items: [item],
        summaryText: item.title,
        badges: [...(item.badges ?? [])].slice(0, 4),
        hasCompaction: item.category === "compaction",
        hasRecovery: item.isRecoveryEvent === true,
      })
    }
  }

  return groups
}

export function extractRecoveryStateFromSession(
  session: DurableSessionRecord,
  connectionState: AssistantConnectionState,
  resyncCount = 0,
  lastResyncedSequence: number | null = null,
): AssistantRecoveryState {
  return {
    connectionState,
    resyncCount,
    lastResyncedSequence,
    compactionCount: session.compactionCount,
    latestCompactionSnapshotId: session.latestCompactionSnapshotId,
    scopeStatus: session.scopeStatus,
    authorizationEpoch: session.scope.authorizationEpoch,
    invalidatedObservationCount: session.observations.filter((o) => !o.valid)
      .length,
  }
}

export function findSelectedCatalogModel(
  models: readonly ModelCatalogEntry[],
  selection: Pick<ModelSelectionState, "providerId" | "modelId">,
): ModelCatalogEntry | null {
  return (
    models.find(
      (m) =>
        m.providerId === selection.providerId &&
        m.modelId === selection.modelId,
    ) ?? null
  )
}
