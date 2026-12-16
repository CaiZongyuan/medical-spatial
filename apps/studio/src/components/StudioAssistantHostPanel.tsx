import * as React from "react"
import type {
  AgentSessionEvent,
  ContextCompactionSnapshot,
  DurableSessionRecord,
  ModelCatalogEntry,
  ThinkingLevel,
} from "@medical-spatial/agent-sdk"
import {
  AssistantApprovalCard,
  AssistantEventTimeline,
  AssistantModelPicker,
  AssistantStatusBar,
  AssistantThemeProvider,
  AssistantThinkingPicker,
  AssistantWaitingLine,
  STUDIO_WARM_ATELIER_DARK_THEME,
  STUDIO_WARM_ATELIER_THEME,
  buildApprovalViewModelFromToolRecord,
  deriveWaitingPhaseFromSession,
  extractRecoveryStateFromSession,
  findSelectedCatalogModel,
  projectSessionEventsToActivityItems,
  type AssistantConnectionState,
} from "@medical-spatial/agent-sdk-ui"
import { useOptionalTheme } from "@/components/theme-provider"
import { Button } from "@/components/ui/button"
import {
  createStudioAssistantRuntimeHandle,
  type StudioAssistantRuntimeHandle,
} from "@/lib/studio-assistant-runtime"

export interface StudioAssistantHostPanelProps {
  readonly workspaceId: string
  readonly projectId: string
  readonly studyName: string
  readonly volumeRefLabel: string
  readonly segmentationRefLabel: string | null
  readonly approvedHeadLabel: string | null
  readonly activeSliceIndex: number
  readonly reducedMotion?: boolean
  readonly onDisableAssistant: () => void
  readonly onToggleReducedMotion?: () => void
}

/**
 * Optional Medical Spatial Studio Assistant Host Panel (MS-67 / SDK-01.b).
 *
 * - Mounted ONLY when the user explicitly clicks "启用助手".
 * - Consumes shared UI primitives from `@medical-spatial/agent-sdk-ui` styled with
 *   Studio's `warm-atelier` / `clay` theme tokens.
 * - Keeps ALL medical spatial projections, slice thumbnails, and candidate diff
 *   controls strictly inside Studio (never inside `@medical-spatial/agent-sdk-ui`).
 */
export function StudioAssistantHostPanel({
  workspaceId,
  projectId,
  studyName,
  volumeRefLabel,
  segmentationRefLabel,
  approvedHeadLabel,
  activeSliceIndex,
  reducedMotion,
  onDisableAssistant,
  onToggleReducedMotion,
}: StudioAssistantHostPanelProps) {
  const studioTheme = useOptionalTheme()
  const isDark =
    studioTheme?.theme === "dark" ||
    (typeof document !== "undefined" &&
      document.documentElement.classList.contains("dark"))
  const themeTokens = isDark
    ? STUDIO_WARM_ATELIER_DARK_THEME
    : STUDIO_WARM_ATELIER_THEME

  const [handle, setHandle] =
    React.useState<StudioAssistantRuntimeHandle | null>(null)
  const [session, setSession] = React.useState<DurableSessionRecord | null>(
    null,
  )
  const [events, setEvents] = React.useState<readonly AgentSessionEvent[]>([])
  const [compactions, setCompactions] = React.useState<
    readonly ContextCompactionSnapshot[]
  >([])
  const [connectionState, setConnectionState] =
    React.useState<AssistantConnectionState>("connected")
  const [resyncCount, setResyncCount] = React.useState(0)
  const [stopLifecycle, setStopLifecycle] = React.useState<
    "none" | "stopping" | "stopped"
  >("none")
  const [lastSubmittedInfo, setLastSubmittedInfo] = React.useState<string | null>(
    null,
  )

  React.useEffect(() => {
    let cancelled = false
    void createStudioAssistantRuntimeHandle({
      workspaceId,
      projectId,
      studyName,
      volumeRefLabel,
      segmentationRefLabel,
      approvedHeadLabel,
    }).then(async (created) => {
      if (cancelled) return
      const snap = await created.readState()
      if (cancelled) return
      setHandle(created)
      setSession(snap.session)
      setEvents(snap.events)
      setCompactions(snap.compactions)
    })
    return () => {
      cancelled = true
    }
  }, [
    workspaceId,
    projectId,
    studyName,
    volumeRefLabel,
    segmentationRefLabel,
    approvedHeadLabel,
  ])

  const refreshHandleState = React.useCallback(
    async (target: StudioAssistantRuntimeHandle) => {
      const snap = await target.readState()
      setSession(snap.session)
      setEvents(snap.events)
      setCompactions(snap.compactions)
      return snap.session
    },
    [],
  )

  const handleSelectModel = React.useCallback(
    async (model: ModelCatalogEntry) => {
      if (!handle || !session) return
      await handle.runtime.selectModel(handle.sessionId, {
        providerId: model.providerId,
        modelId: model.modelId,
        requestedThinkingLevel: session.modelSelection.requestedThinkingLevel,
      })
      const next = await refreshHandleState(handle)
      setLastSubmittedInfo(
        `已切换至 ${next.modelSelection.modelId}（实际提交档位：${next.modelSelection.submittedThinkingLevel}）`,
      )
    },
    [handle, session, refreshHandleState],
  )

  const handleSelectThinking = React.useCallback(
    async (level: ThinkingLevel) => {
      if (!handle || !session) return
      await handle.runtime.selectModel(handle.sessionId, {
        providerId: session.modelSelection.providerId,
        modelId: session.modelSelection.modelId,
        requestedThinkingLevel: level,
      })
      const next = await refreshHandleState(handle)
      setLastSubmittedInfo(
        `请求档位 ${level} → 实际提交 ${next.modelSelection.submittedThinkingLevel}`,
      )
    },
    [handle, session, refreshHandleState],
  )

  const handleRequestToolApprovalDemo = React.useCallback(async () => {
    if (!handle || !session) return
    if (session.status === "stopped") return
    handle.driver.enqueueResponse({
      assistantText: "请求单次 ROI 候选编辑工具许可。",
      toolCalls: [
        {
          callId: `call-studio-${Date.now()}`,
          name: "medical.draft.propose_roi_refinement",
          arguments: { sliceIndex: activeSliceIndex, segmentation: segmentationRefLabel ?? "none" },
          idempotencyKey: `studio-ui-tool-${session.sequence + 1}`,
        },
      ],
    })
    const receipt = await handle.runtime.submitTurn(handle.sessionId, {
      message: `在当前第 ${activeSliceIndex + 1} 层申请一次受控工具调用（非医学批准）。`,
    })
    await refreshHandleState(handle)
    setLastSubmittedInfo(
      `已提交回合：submittedThinkingLevel=${receipt.submittedThinkingLevel}`,
    )
  }, [
    handle,
    session,
    activeSliceIndex,
    segmentationRefLabel,
    refreshHandleState,
  ])

  const handleCompactContext = React.useCallback(async () => {
    if (!handle) return
    await handle.runtime.compactSession(handle.sessionId, {
      trigger: "manual",
      keepRecentMessages: 1,
    })
    await refreshHandleState(handle)
  }, [handle, refreshHandleState])

  const handleApproveTool = React.useCallback(
    async (approvalId: string) => {
      if (!handle) return
      await handle.runtime.resolveToolApproval(handle.sessionId, approvalId, {
        decision: "allow",
        decidedBy: handle.operatorId,
        reason: "Studio 操作员批准单次工具执行",
      })
      await refreshHandleState(handle)
    },
    [handle, refreshHandleState],
  )

  const handleDenyTool = React.useCallback(
    async (approvalId: string) => {
      if (!handle) return
      await handle.runtime.resolveToolApproval(handle.sessionId, approvalId, {
        decision: "deny",
        decidedBy: handle.operatorId,
        reason: "Studio 操作员拒绝本次工具执行",
      })
      await refreshHandleState(handle)
    },
    [handle, refreshHandleState],
  )

  const handleStop = React.useCallback(async () => {
    if (!handle) return
    setStopLifecycle("stopping")
    await handle.runtime.stop(handle.sessionId, "studio_operator_stopped")
    await refreshHandleState(handle)
    setStopLifecycle("stopped")
  }, [handle, refreshHandleState])

  const handleResync = React.useCallback(async () => {
    if (!handle) return
    setConnectionState("resyncing")
    await refreshHandleState(handle)
    setResyncCount((c) => c + 1)
    setConnectionState("connected")
  }, [handle, refreshHandleState])

  if (!handle || !session) {
    return (
      <section
        data-testid="studio-assistant-host-loading"
        className="rounded-xl border border-border bg-card p-3 text-xs text-muted-foreground"
      >
        正在按需初始化共享助手运行时…
      </section>
    )
  }

  const activeModel =
    findSelectedCatalogModel(handle.models, session.modelSelection) ??
    handle.models[0]!
  const phase = deriveWaitingPhaseFromSession(
    session.status,
    connectionState,
    stopLifecycle,
  )
  const pendingToolApprovals = session.pendingApprovals
    .filter((rec) => rec.status === "pending" || rec.status === "expired")
    .map((rec) =>
      buildApprovalViewModelFromToolRecord(rec, {
        hostLabel: "Medical Spatial Studio",
        requestedBy: session.scope.principalId,
      }),
    )
  const activities = projectSessionEventsToActivityItems(events, compactions)
  const recoveryState = extractRecoveryStateFromSession(
    session,
    connectionState,
    resyncCount,
    resyncCount > 0 ? session.sequence : null,
  )
  const canStop =
    phase === "thinking" ||
    phase === "tool_wait" ||
    phase === "compacting" ||
    phase === "awaiting_approval"

  return (
    <AssistantThemeProvider
      theme={themeTokens}
      hostId="medical-spatial-studio"
      testId="studio-assistant-theme-root"
      reducedMotionOverride={reducedMotion ?? null}
    >
      <section
        aria-label="共享助手控制与许可面板"
        data-testid="studio-assistant-host-panel"
        data-session-id={session.sessionId}
        data-submitted-thinking={session.modelSelection.submittedThinkingLevel}
        className="flex flex-col gap-2.5 rounded-xl border border-warm-clay/40 bg-card p-2.5 text-xs shadow-xs"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="truncate text-xs font-semibold text-foreground">
              共享助手面板（可选 · Studio 主题）
            </h2>
            <p className="truncate font-mono text-[10px] text-muted-foreground">
              影像投影与候选差异保留在 Studio，通用组件仅接收脱敏状态
            </p>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={onDisableAssistant}
            data-testid="studio-assistant-disable-btn"
          >
            关闭助手
          </Button>
        </div>

        <AssistantStatusBar
          hostLabel="Studio"
          phase={phase}
          connectionState={connectionState}
          modelSelection={session.modelSelection}
          activeStepLabel={lastSubmittedInfo ?? session.title}
          pendingToolApprovalCount={pendingToolApprovals.length}
          compactionCount={session.compactionCount}
          resyncCount={resyncCount}
          canStop={canStop}
          isStopping={stopLifecycle === "stopping"}
          reducedMotion={reducedMotion}
          testIdPrefix="studio-shared-status"
          onStop={() => void handleStop()}
          onResync={() => void handleResync()}
          onToggleReducedMotion={onToggleReducedMotion}
        />

        <AssistantWaitingLine
          phase={phase}
          connectionState={connectionState}
          canStop={canStop}
          isStopping={stopLifecycle === "stopping"}
          reducedMotion={reducedMotion}
          testIdPrefix="studio-shared-waiting"
          onStop={() => void handleStop()}
          onResync={() => void handleResync()}
        />

        <AssistantModelPicker
          models={handle.models}
          selection={session.modelSelection}
          egressPolicy={handle.egressPolicy}
          disabled={connectionState !== "connected"}
          testIdPrefix="studio-shared-model"
          onSelectModel={(model) => void handleSelectModel(model)}
        />

        <AssistantThinkingPicker
          model={activeModel}
          requestedLevel={session.modelSelection.requestedThinkingLevel}
          submittedLevel={session.modelSelection.submittedThinkingLevel}
          disabled={connectionState !== "connected"}
          testIdPrefix="studio-shared-thinking"
          onSelectLevel={(level) => void handleSelectThinking(level)}
        />

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="secondary"
            disabled={
              connectionState !== "connected" || session.status === "stopped"
            }
            onClick={() => void handleRequestToolApprovalDemo()}
            data-testid="studio-shared-trigger-tool-approval-btn"
          >
            发起工具许可请求
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={connectionState !== "connected"}
            onClick={() => void handleCompactContext()}
            data-testid="studio-shared-compact-btn"
          >
            压缩上下文
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() =>
              setConnectionState((prev) =>
                prev === "connected" ? "reconnecting" : "connected",
              )
            }
            data-testid="studio-shared-toggle-disconnect-btn"
          >
            {connectionState === "connected" ? "模拟断线" : "恢复连接"}
          </Button>
        </div>

        {pendingToolApprovals.map((approval) => (
          <AssistantApprovalCard
            key={approval.id}
            approval={approval}
            connectionState={connectionState}
            testIdPrefix="studio-shared-approval"
            onApprove={(item) => void handleApproveTool(item.id)}
            onDeny={(item) => void handleDenyTool(item.id)}
          />
        ))}

        {/* Studio-owned spatial boundary summary (kept strictly inside Studio!) */}
        <div
          data-testid="studio-local-imaging-boundary-note"
          className="rounded-lg border border-border/80 bg-muted/40 px-2 py-1.5 font-mono text-[10px] text-muted-foreground"
        >
          Studio 本地影像上下文：层 z={activeSliceIndex + 1} · {volumeRefLabel}
          {segmentationRefLabel ? ` · ${segmentationRefLabel}` : ""}
          {approvedHeadLabel ? ` · 认可=${approvedHeadLabel}` : " · 认可=无"}
        </div>

        <AssistantEventTimeline
          items={activities}
          compactionSnapshots={compactions}
          recoveryState={recoveryState}
          testIdPrefix="studio-shared-timeline"
        />
      </section>
    </AssistantThemeProvider>
  )
}
