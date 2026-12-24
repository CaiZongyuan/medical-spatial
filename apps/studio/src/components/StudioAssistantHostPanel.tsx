import * as React from "react"
import {
  evaluateEgressPolicy,
  type AgentSessionEvent,
  type ContextCompactionSnapshot,
  type DurableSessionRecord,
  type ModelCatalogEntry,
  type ThinkingLevel,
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
  sanitizeDiagnosticText,
  type AssistantConnectionState,
} from "@medical-spatial/agent-sdk-ui"
import type { ArtifactRef } from "@medical-spatial/contracts"
import type { MedicalSpatialClient } from "@medical-spatial/sdk"
import { useOptionalTheme } from "@/components/theme-provider"
import { Button } from "@/components/ui/button"
import {
  createStudioAssistantRuntimeHandle,
  type StudioAssistantRuntimeHandle,
  type StudioAssistantScopeInput,
} from "@/lib/studio-assistant-runtime"
import {
  StudioPiAgentOrchestrator,
  type ScopeReverificationReport,
  type SpatialCommentTaskInput,
  type SpatialCommentTaskOutcome,
} from "@/lib/studio-pi-orchestrator"
import {
  STUDIO_PI_STRICTLY_EXCLUDED_TOOLS,
  type StudioLiveUiSessionAdapter,
} from "@/ui-bridge"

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
  /**
   * Optional Core SDK client + pinned refs for MS-68 Studio Pi integration.
   * Strictly lazy-used ONLY while this panel is mounted (Assistant ON).
   */
  readonly client?: MedicalSpatialClient
  readonly volumeRef?: ArtifactRef
  readonly segmentationRef?: ArtifactRef | null
  readonly viewSessionId?: string | null
  readonly liveUiAdapter?: StudioLiveUiSessionAdapter | null
  readonly onAuthorizationEpochChange?: (nextEpoch: string) => void
  readonly onWorkflowUpdated?: () => void | Promise<void>
  /**
   * Optional runtime factory override for deterministic error/recovery testing.
   */
  readonly runtimeFactory?: (
    scopeInput: StudioAssistantScopeInput,
  ) => Promise<StudioAssistantRuntimeHandle>
}

/**
 * Optional Medical Spatial Studio Assistant Host Panel (MS-67 / SDK-01.b).
 *
 * - Mounted ONLY when the user explicitly clicks "启用助手".
 * - Keyed strictly on study identity (`[workspaceId, projectId, volumeRefLabel]`) so
 *   study draft edits or review approvals refresh scope metadata in place without
 *   wiping the active assistant session.
 * - Consumes shared UI primitives from `@medical-spatial/agent-sdk-ui` styled with
 *   Studio's `warm-atelier` / `clay` theme tokens.
 * - Keeps ALL medical spatial projections, slice thumbnails, and candidate diff
 *   controls strictly inside Studio (never inside `@medical-spatial/agent-sdk-ui`).
 */
function formatPiOutcomeStatusNote(out: SpatialCommentTaskOutcome): string {
  switch (out.status) {
    case "already_replied":
      return `该投递已有历史回复${out.existingReplyId ? ` (${out.existingReplyId})` : ""}，本次未新建运行`
    case "claimed_by_other_session":
      return `该投递已由会话 ${out.claimedBySessionId ?? "其他会话"} 认领，本次未执行`
    case "reassigned_to_other_session":
      return `该投递已改派至会话 ${out.targetSessionId ?? "其他会话"}，本次未执行`
    case "delivery_cancelled":
      return "该投递已取消或授权已撤销，本次未执行"
    case "deduplicated":
      return `该投递已完成过处理（去重跳过）${out.runId ? ` · run=${out.runId}` : ""}`
    case "stopped":
      return "空间评论协作已中止"
    default:
      return out.reviewId
        ? `已完成独立观察并提交候选审核 (${out.reviewId})，人工裁决待执行`
        : `已完成空间评论协作 (${out.status})`
  }
}

function formatPiOutcomeSummaryLine(out: SpatialCommentTaskOutcome): string {
  const parts: string[] = []
  if (out.runId) {
    parts.push(`run=${out.runId}`)
  } else {
    parts.push(`状态=${out.status}`)
    if (out.claimedBySessionId) {
      parts.push(`认领会话=${out.claimedBySessionId}`)
    } else if (out.targetSessionId) {
      parts.push(`目标会话=${out.targetSessionId}`)
    }
    if (out.existingReplyId) {
      parts.push(`回复=${out.existingReplyId}`)
    }
  }
  if (out.observedSlices.length > 0) {
    parts.push(`观察层=${out.observedSlices.join(",")}`)
  }
  if (out.reviewId) {
    parts.push(`待审=${out.reviewId}`)
  }
  return `最近协作：${parts.join(" · ")}`
}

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
  client,
  volumeRef,
  segmentationRef,
  viewSessionId,
  liveUiAdapter,
  onAuthorizationEpochChange,
  onWorkflowUpdated,
  runtimeFactory = createStudioAssistantRuntimeHandle,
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
  const [actionError, setActionError] = React.useState<string | null>(null)
  const [busyApprovalIds, setBusyApprovalIds] = React.useState<
    readonly string[]
  >([])
  const [isMutating, setIsMutating] = React.useState(false)
  const [piOrchestrator, setPiOrchestrator] =
    React.useState<StudioPiAgentOrchestrator | null>(null)
  const [piToolNames, setPiToolNames] = React.useState<readonly string[]>([])
  const [piScopeCheck, setPiScopeCheck] =
    React.useState<ScopeReverificationReport | null>(null)
  const [piLastOutcome, setPiLastOutcome] =
    React.useState<SpatialCommentTaskOutcome | null>(null)
  const [piStatusNote, setPiStatusNote] = React.useState<string | null>(null)

  const liveUiAdapterRef = React.useRef(liveUiAdapter ?? null)
  liveUiAdapterRef.current = liveUiAdapter ?? null
  const onAuthorizationEpochChangeRef = React.useRef(onAuthorizationEpochChange)
  onAuthorizationEpochChangeRef.current = onAuthorizationEpochChange
  const onWorkflowUpdatedRef = React.useRef(onWorkflowUpdated)
  onWorkflowUpdatedRef.current = onWorkflowUpdated
  const segmentationRefLive = React.useRef(segmentationRef ?? null)
  segmentationRefLive.current = segmentationRef ?? null

  // Live study revision ref — prevents session teardown on draft edits/approvals (B5)
  const liveScopeRef = React.useRef({
    studyName,
    segmentationRefLabel,
    approvedHeadLabel,
  })
  liveScopeRef.current = {
    studyName,
    segmentationRefLabel,
    approvedHeadLabel,
  }

  const mountedRef = React.useRef(true)
  const sessionGenRef = React.useRef(0)
  const inFlightApprovalsRef = React.useRef<Set<string>>(new Set())
  const inFlightMutationRef = React.useRef(false)

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Key initialization strictly on study identity [workspaceId, projectId, volumeRefLabel]
  React.useEffect(() => {
    const gen = sessionGenRef.current + 1
    sessionGenRef.current = gen
    let cancelled = false
    inFlightMutationRef.current = false
    // B3: Clear prior study's session immediately so a failing Study B init can NEVER expose Study A's live session!
    setHandle(null)
    setSession(null)
    setEvents([])
    setCompactions([])
    setLastSubmittedInfo(null)
    setStopLifecycle("none")
    setActionError(null)

    void runtimeFactory({
      workspaceId,
      projectId,
      studyName: liveScopeRef.current.studyName,
      volumeRefLabel,
      segmentationRefLabel: liveScopeRef.current.segmentationRefLabel,
      approvedHeadLabel: liveScopeRef.current.approvedHeadLabel,
      getLiveScope: () => liveScopeRef.current,
    })
      .then(async (created) => {
        if (cancelled || !mountedRef.current || sessionGenRef.current !== gen) {
          return
        }
        const snap = await created.readState()
        if (cancelled || !mountedRef.current || sessionGenRef.current !== gen) {
          return
        }
        setHandle(created)
        setSession(snap.session)
        setEvents(snap.events)
        setCompactions(snap.compactions)
        setStopLifecycle("none")
        setConnectionState("connected")
      })
      .catch((err) => {
        if (cancelled || !mountedRef.current || sessionGenRef.current !== gen) {
          return
        }
        const msg = err instanceof Error ? err.message : String(err)
        setActionError(
          sanitizeDiagnosticText(`助手初始化失败：${msg || "未知错误"}`),
        )
      })

    return () => {
      cancelled = true
    }
  }, [workspaceId, projectId, volumeRefLabel, runtimeFactory])

  // MS-68 (PI-01): Lazily bind StudioPiAgentOrchestrator + StudioLiveUiBridge ONLY when mounted with client
  React.useEffect(() => {
    // Clear prior study's Pi orchestrator immediately on study/project switch
    setPiOrchestrator(null)
    setPiToolNames([])
    setPiScopeCheck(null)
    setPiLastOutcome(null)
    setPiStatusNote(null)
    onAuthorizationEpochChangeRef.current?.("studio-pi-epoch-1")
    if (!client || !volumeRef) {
      return
    }
    let cancelled = false
    void StudioPiAgentOrchestrator.create({
      client,
      workspaceId,
      projectId,
      studyName: liveScopeRef.current.studyName,
      pinnedVolumeRef: volumeRef,
      pinnedSegmentationRef: segmentationRefLive.current,
      liveUiSessionId: viewSessionId ?? null,
      allowLiveUiActions: Boolean(viewSessionId && liveUiAdapterRef.current),
      liveUiAdapter: liveUiAdapterRef.current,
      taskIntent: "edit",
      allowExplicitMock: false,
      onEpochChanged: (nextEpoch) => {
        onAuthorizationEpochChangeRef.current?.(nextEpoch)
      },
    })
      .then(async (orch) => {
        if (cancelled || !mountedRef.current) return
        const names = await orch.listAuthorizedToolNames()
        const check = await orch.reverifyScope("reconnect")
        if (cancelled || !mountedRef.current) return
        setPiOrchestrator(orch)
        setPiToolNames(names)
        setPiScopeCheck(check)
        if (typeof window !== "undefined") {
          ;(
            window as unknown as {
              __MS_STUDIO_PI_BRIDGE__?: {
                orchestrator: StudioPiAgentOrchestrator
                executeCommentTask: (
                  input: SpatialCommentTaskInput,
                ) => Promise<SpatialCommentTaskOutcome>
                restartFromSnapshot: () => Promise<StudioPiAgentOrchestrator>
                refreshWorkflow: () => Promise<void>
              }
            }
          ).__MS_STUDIO_PI_BRIDGE__ = {
            orchestrator: orch,
            executeCommentTask: async (input) => {
              const activeOrch =
                (
                  window as unknown as {
                    __MS_STUDIO_PI_BRIDGE__?: {
                      orchestrator: StudioPiAgentOrchestrator
                    }
                  }
                ).__MS_STUDIO_PI_BRIDGE__?.orchestrator ?? orch
              const out = await activeOrch.executeSpatialCommentTask(input)
              if (mountedRef.current) {
                setPiLastOutcome(out)
                setPiStatusNote(formatPiOutcomeStatusNote(out))
              }
              await onWorkflowUpdatedRef.current?.()
              return out
            },
            restartFromSnapshot: async () => {
              const bridge = (
                window as unknown as {
                  __MS_STUDIO_PI_BRIDGE__?: {
                    orchestrator: StudioPiAgentOrchestrator
                  }
                }
              ).__MS_STUDIO_PI_BRIDGE__
              const prevOrch = bridge?.orchestrator ?? orch
              const snap = prevOrch.storage.exportSnapshot()
              const restarted = await StudioPiAgentOrchestrator.restartFromSnapshot({
                snapshot: snap,
                sessionId: prevOrch.sessionId,
                client,
                workspaceId,
                projectId,
                studyName: liveScopeRef.current.studyName,
                pinnedVolumeRef: volumeRef,
                pinnedSegmentationRef: segmentationRefLive.current,
                liveUiSessionId: viewSessionId ?? null,
                allowLiveUiActions: Boolean(
                  viewSessionId && liveUiAdapterRef.current,
                ),
                liveUiAdapter: liveUiAdapterRef.current,
                taskIntent: "edit",
                onEpochChanged: (nextEpoch) => {
                  onAuthorizationEpochChangeRef.current?.(nextEpoch)
                },
              })
              if (bridge) bridge.orchestrator = restarted
              if (mountedRef.current) {
                setPiOrchestrator(restarted)
                setPiStatusNote(
                  `已从独立会话快照冷重启 Pi 会话 (${restarted.sessionId})，准备先查 Core 回执续接`,
                )
              }
              return restarted
            },
            refreshWorkflow: async () => {
              await onWorkflowUpdatedRef.current?.()
            },
          }
        }
      })
      .catch((err) => {
        if (cancelled || !mountedRef.current) return
        const msg = err instanceof Error ? err.message : String(err)
        setPiStatusNote(
          sanitizeDiagnosticText(`Pi Bridge 初始化提示：${msg || "未就绪"}`),
        )
      })

    return () => {
      cancelled = true
      if (typeof window !== "undefined") {
        delete (
          window as unknown as { __MS_STUDIO_PI_BRIDGE__?: unknown }
        ).__MS_STUDIO_PI_BRIDGE__
      }
    }
  }, [client, workspaceId, projectId, volumeRef?.id, volumeRef?.revision, viewSessionId])

  const isCurrentGeneration = (gen: number) =>
    mountedRef.current && sessionGenRef.current === gen

  const refreshHandleState = React.useCallback(
    async (target: StudioAssistantRuntimeHandle, gen: number) => {
      const snap = await target.readState()
      if (!isCurrentGeneration(gen)) return null
      setSession(snap.session)
      setEvents(snap.events)
      setCompactions(snap.compactions)
      return snap.session
    },
    [],
  )

  const reportSanitizedError = React.useCallback(
    (prefix: string, err: unknown, gen: number) => {
      if (!isCurrentGeneration(gen)) return
      const msg = err instanceof Error ? err.message : String(err)
      setActionError(
        sanitizeDiagnosticText(`${prefix}：${msg || "操作失败，请重试"}`),
      )
    },
    [],
  )

  const handleReverifyPiScope = React.useCallback(async () => {
    if (!piOrchestrator || inFlightMutationRef.current) return
    const gen = sessionGenRef.current
    inFlightMutationRef.current = true
    setIsMutating(true)
    setActionError(null)
    try {
      const check = await piOrchestrator.reverifyScope("epoch_rotation")
      const names = await piOrchestrator.listAuthorizedToolNames()
      if (isCurrentGeneration(gen)) {
        setPiScopeCheck(check)
        setPiToolNames(names)
        setPiStatusNote(
          `范围复核完成：project=${check.projectId} · epoch=${check.authorizationEpoch} · liveUI=${check.liveUiAvailable ? "已绑定" : "离线(headless可用)"}`,
        )
      }
    } catch (err) {
      reportSanitizedError("重新验证 Pi 范围失败", err, gen)
    } finally {
      inFlightMutationRef.current = false
      if (isCurrentGeneration(gen)) setIsMutating(false)
    }
  }, [piOrchestrator, reportSanitizedError])

  const handleSelectModel = React.useCallback(
    async (model: ModelCatalogEntry) => {
      if (!handle || !session || inFlightMutationRef.current) return
      const gen = sessionGenRef.current
      inFlightMutationRef.current = true
      setIsMutating(true)
      setActionError(null)
      try {
        await handle.runtime.selectModel(handle.sessionId, {
          providerId: model.providerId,
          modelId: model.modelId,
          requestedThinkingLevel: session.modelSelection.requestedThinkingLevel,
        })
        if (piOrchestrator) {
          const piRes = await piOrchestrator.selectModel({
            providerId: model.providerId,
            modelId: model.modelId,
            requestedThinkingLevel:
              session.modelSelection.requestedThinkingLevel,
          })
          const names = await piOrchestrator.listAuthorizedToolNames()
          if (isCurrentGeneration(gen)) {
            setPiScopeCheck(piRes.verification)
            setPiToolNames(names)
          }
        }
        const next = await refreshHandleState(handle, gen)
        if (next && isCurrentGeneration(gen)) {
          setLastSubmittedInfo(
            `已切换至 ${next.modelSelection.modelId}（实际提交档位：${next.modelSelection.submittedThinkingLevel}）`,
          )
        }
      } catch (err) {
        reportSanitizedError("切换模型失败", err, gen)
      } finally {
        inFlightMutationRef.current = false
        if (isCurrentGeneration(gen)) setIsMutating(false)
      }
    },
    [handle, session, piOrchestrator, refreshHandleState, reportSanitizedError],
  )

  const handleSelectThinking = React.useCallback(
    async (level: ThinkingLevel) => {
      if (!handle || !session || inFlightMutationRef.current) return
      const gen = sessionGenRef.current
      inFlightMutationRef.current = true
      setIsMutating(true)
      setActionError(null)
      try {
        await handle.runtime.selectModel(handle.sessionId, {
          providerId: session.modelSelection.providerId,
          modelId: session.modelSelection.modelId,
          requestedThinkingLevel: level,
        })
        if (piOrchestrator) {
          const piRes = await piOrchestrator.selectModel({
            providerId: session.modelSelection.providerId,
            modelId: session.modelSelection.modelId,
            requestedThinkingLevel: level,
          })
          const names = await piOrchestrator.listAuthorizedToolNames()
          if (isCurrentGeneration(gen)) {
            setPiScopeCheck(piRes.verification)
            setPiToolNames(names)
          }
        }
        const next = await refreshHandleState(handle, gen)
        if (next && isCurrentGeneration(gen)) {
          setLastSubmittedInfo(
            `请求档位 ${level} → 实际提交 ${next.modelSelection.submittedThinkingLevel}`,
          )
        }
      } catch (err) {
        reportSanitizedError("切换思考档位失败", err, gen)
      } finally {
        inFlightMutationRef.current = false
        if (isCurrentGeneration(gen)) setIsMutating(false)
      }
    },
    [handle, session, piOrchestrator, refreshHandleState, reportSanitizedError],
  )

  const activeModel =
    handle && session
      ? findSelectedCatalogModel(handle.models, session.modelSelection)
      : null

  const activeEgressCheck = React.useMemo(() => {
    if (!handle || !session) return { allowed: false, reason: null as string | null }
    if (!activeModel) {
      return {
        allowed: false,
        reason: "当前选中模型不在可用目录中，已阻止发起工具请求。",
      }
    }
    try {
      evaluateEgressPolicy({
        model: activeModel,
        policy: handle.egressPolicy,
        hasImagePayload: false,
        hasTools: true,
        requireTools: true,
        explicitMockEnabled: handle.catalog.explicitMockEnabled,
      })
      return { allowed: true, reason: null as string | null }
    } catch (err) {
      return {
        allowed: false,
        reason: sanitizeDiagnosticText(
          err instanceof Error ? err.message : String(err),
        ),
      }
    }
  }, [handle, session, activeModel])

  const canTriggerToolApproval =
    Boolean(handle && session) &&
    connectionState === "connected" &&
    session?.status !== "stopped" &&
    !isMutating &&
    activeEgressCheck.allowed &&
    session?.modelSelection.supportsTools === true

  const handleRequestToolApprovalDemo = React.useCallback(async () => {
    if (!handle || !session || inFlightMutationRef.current) return
    const gen = sessionGenRef.current
    if (!canTriggerToolApproval) {
      setActionError(
        sanitizeDiagnosticText(
          activeEgressCheck.reason ??
            "当前模型不支持工具调用或外发策略未放行，无法发起工具许可请求。",
        ),
      )
      return
    }
    inFlightMutationRef.current = true
    setIsMutating(true)
    setActionError(null)
    try {
      // Strictly re-verify egress & tool support BEFORE enqueueing any driver response (B2)
      if (!activeModel) {
        throw new Error("MODEL_NOT_FOUND")
      }
      evaluateEgressPolicy({
        model: activeModel,
        policy: handle.egressPolicy,
        hasImagePayload: false,
        hasTools: true,
        requireTools: true,
        explicitMockEnabled: handle.catalog.explicitMockEnabled,
      })
      handle.driver.enqueueResponse({
        assistantText: "请求单次 ROI 候选编辑工具许可。",
        toolCalls: [
          {
            callId: `call-studio-${Date.now()}`,
            name: "medical.draft.propose_roi_refinement",
            arguments: {
              sliceIndex: activeSliceIndex,
              segmentation:
                liveScopeRef.current.segmentationRefLabel ?? "none",
            },
            idempotencyKey: `studio-ui-tool-${session.sequence + 1}`,
          },
        ],
      })
      const receipt = await handle.runtime.submitTurn(handle.sessionId, {
        message: `在当前第 ${activeSliceIndex + 1} 层申请一次受控工具调用（非医学批准）。`,
        requireTools: true,
      })
      await refreshHandleState(handle, gen)
      if (isCurrentGeneration(gen)) {
        setLastSubmittedInfo(
          `已提交回合：submittedThinkingLevel=${receipt.submittedThinkingLevel}`,
        )
      }
    } catch (err) {
      reportSanitizedError("发起工具许可请求失败", err, gen)
      await refreshHandleState(handle, gen).catch(() => {})
    } finally {
      inFlightMutationRef.current = false
      if (isCurrentGeneration(gen)) setIsMutating(false)
    }
  }, [
    handle,
    session,
    canTriggerToolApproval,
    activeEgressCheck.reason,
    activeModel,
    activeSliceIndex,
    refreshHandleState,
    reportSanitizedError,
  ])

  const handleCompactContext = React.useCallback(async () => {
    if (!handle || inFlightMutationRef.current) return
    const gen = sessionGenRef.current
    inFlightMutationRef.current = true
    setIsMutating(true)
    setActionError(null)
    try {
      await handle.runtime.compactSession(handle.sessionId, {
        trigger: "manual",
        keepRecentMessages: 1,
      })
      if (piOrchestrator) {
        const piCompact = await piOrchestrator.compactAndReverify(1)
        const names = await piOrchestrator.listAuthorizedToolNames()
        if (isCurrentGeneration(gen)) {
          setPiScopeCheck(piCompact.verification)
          setPiToolNames(names)
        }
      }
      await refreshHandleState(handle, gen)
    } catch (err) {
      reportSanitizedError("上下文压缩失败", err, gen)
    } finally {
      inFlightMutationRef.current = false
      if (isCurrentGeneration(gen)) setIsMutating(false)
    }
  }, [handle, piOrchestrator, refreshHandleState, reportSanitizedError])

  const resolveApprovalDecision = React.useCallback(
    async (approvalId: string, decision: "allow" | "deny") => {
      if (!handle) return
      if (inFlightApprovalsRef.current.has(approvalId)) return
      const gen = sessionGenRef.current
      inFlightApprovalsRef.current.add(approvalId)
      setBusyApprovalIds((prev) =>
        prev.includes(approvalId) ? prev : [...prev, approvalId],
      )
      setActionError(null)
      try {
        await handle.runtime.resolveToolApproval(handle.sessionId, approvalId, {
          decision,
          decidedBy: handle.operatorId,
          reason:
            decision === "allow"
              ? "Studio 操作员批准单次工具执行"
              : "Studio 操作员拒绝本次工具执行",
        })
        await refreshHandleState(handle, gen)
      } catch (err) {
        reportSanitizedError(
          decision === "allow" ? "批准工具调用失败" : "拒绝工具调用失败",
          err,
          gen,
        )
        await refreshHandleState(handle, gen).catch(() => {})
      } finally {
        inFlightApprovalsRef.current.delete(approvalId)
        if (isCurrentGeneration(gen)) {
          setBusyApprovalIds((prev) => prev.filter((id) => id !== approvalId))
        }
      }
    },
    [handle, refreshHandleState, reportSanitizedError],
  )

  const handleStop = React.useCallback(async () => {
    if (!handle || inFlightMutationRef.current) return
    const gen = sessionGenRef.current
    inFlightMutationRef.current = true
    setStopLifecycle("stopping")
    setActionError(null)
    try {
      await handle.runtime.stop(handle.sessionId, "studio_operator_stopped")
      if (piOrchestrator) {
        await piOrchestrator.stop("studio_operator_stopped").catch(() => {})
        const check = await piOrchestrator.reverifyScope("reconnect").catch(() => null)
        if (check && isCurrentGeneration(gen)) {
          setPiScopeCheck(check)
        }
      }
      await refreshHandleState(handle, gen)
      if (isCurrentGeneration(gen)) {
        setStopLifecycle("stopped")
      }
    } catch (err) {
      if (isCurrentGeneration(gen)) {
        setStopLifecycle("none")
      }
      reportSanitizedError("停止助手运行失败", err, gen)
    } finally {
      inFlightMutationRef.current = false
    }
  }, [handle, piOrchestrator, refreshHandleState, reportSanitizedError])

  const handleResync = React.useCallback(async () => {
    if (!handle) return
    const gen = sessionGenRef.current
    setConnectionState("resyncing")
    setActionError(null)
    try {
      await refreshHandleState(handle, gen)
      if (isCurrentGeneration(gen)) {
        setResyncCount((c) => c + 1)
        setConnectionState("connected")
      }
    } catch (err) {
      if (isCurrentGeneration(gen)) {
        setConnectionState("reconnecting")
      }
      reportSanitizedError("快照校正失败，请重试重连", err, gen)
    }
  }, [handle, refreshHandleState, reportSanitizedError])

  if (!handle || !session) {
    return (
      <section
        data-testid="studio-assistant-host-loading"
        className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3 text-xs text-muted-foreground"
      >
        <span>
          {actionError ?? "正在按需初始化共享助手运行时…"}
        </span>
        {actionError ? (
          <div>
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
        ) : null}
      </section>
    )
  }

  const thinkingModel = activeModel ?? {
    providerId: session.modelSelection.providerId,
    modelId: session.modelSelection.modelId,
    displayName: `${session.modelSelection.providerId}/${session.modelSelection.modelId}`,
    reasoning: false,
    supportedThinkingLevels: ["off"] as const,
    defaultThinkingLevel: "off" as const,
  }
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

        {actionError ? (
          <div
            role="status"
            aria-live="polite"
            data-testid="studio-assistant-error-banner"
            className="rounded-lg border border-destructive/50 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive"
          >
            {actionError}
          </div>
        ) : null}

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
          disabled={connectionState !== "connected" || isMutating}
          testIdPrefix="studio-shared-model"
          onSelectModel={(model) => void handleSelectModel(model)}
        />

        <AssistantThinkingPicker
          model={thinkingModel}
          requestedLevel={session.modelSelection.requestedThinkingLevel}
          submittedLevel={session.modelSelection.submittedThinkingLevel}
          disabled={connectionState !== "connected" || isMutating}
          testIdPrefix="studio-shared-thinking"
          onSelectLevel={(level) => void handleSelectThinking(level)}
        />

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="secondary"
            disabled={!canTriggerToolApproval}
            title={
              !canTriggerToolApproval
                ? (activeEgressCheck.reason ??
                  (!session.modelSelection.supportsTools
                    ? "当前模型不支持工具调用"
                    : "当前状态不可发起工具请求"))
                : "发起单次受控工具许可请求"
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
            disabled={connectionState !== "connected" || isMutating}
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
          <div key={approval.id} data-agent-hidden="">
            <AssistantApprovalCard
              approval={approval}
              connectionState={connectionState}
              busy={busyApprovalIds.includes(approval.id)}
              testIdPrefix="studio-shared-approval"
              onApprove={(item) => resolveApprovalDecision(item.id, "allow")}
              onDeny={(item) => resolveApprovalDecision(item.id, "deny")}
            />
          </div>
        ))}

        {/* Studio-owned spatial boundary & MS-68 Pi UI Bridge summary (kept strictly inside Studio!) */}
        <div
          data-testid="studio-local-imaging-boundary-note"
          className="rounded-lg border border-border/80 bg-muted/40 px-2 py-1.5 font-mono text-[10px] text-muted-foreground"
        >
          Studio 本地影像上下文：层 z={activeSliceIndex + 1} · {volumeRefLabel}
          {segmentationRefLabel ? ` · ${segmentationRefLabel}` : ""}
          {approvedHeadLabel ? ` · 认可=${approvedHeadLabel}` : " · 认可=无"}
        </div>

        <div
          data-testid="studio-pi-bridge-status"
          data-pi-ready={piOrchestrator ? "true" : "false"}
          data-review-approve-excluded={
            STUDIO_PI_STRICTLY_EXCLUDED_TOOLS.includes("review.approve")
              ? "true"
              : "false"
          }
          data-storage-isolation={
            piOrchestrator?.storage.storageIsolation ?? "separate_from_core_sqlite"
          }
          className="flex flex-col gap-1 rounded-lg border border-border/80 bg-background/70 px-2 py-1.5 text-[10px]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-foreground">
              Pi UI Bridge · 独立会话存储
            </span>
            {piOrchestrator ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isMutating}
                onClick={() => void handleReverifyPiScope()}
                data-testid="studio-pi-reverify-scope-btn"
              >
                复验范围
              </Button>
            ) : null}
          </div>
          <div className="font-mono text-muted-foreground">
            已授权工具：{piToolNames.length > 0 ? piToolNames.length : 0} ·
            已排除：review.approve / review.reject / shell / fs / net
          </div>
          <div className="font-mono text-muted-foreground">
            Live UI：{piScopeCheck?.liveUiAvailable ? "已绑定当前会话" : "未绑定（headless 可用）"}
            {piScopeCheck ? ` · Epoch=${piScopeCheck.authorizationEpoch}` : ""}
          </div>
          {piStatusNote ? (
            <div
              data-testid="studio-pi-status-note"
              className="text-foreground"
            >
              {piStatusNote}
            </div>
          ) : null}
          {piLastOutcome ? (
            <div
              data-testid="studio-pi-last-outcome"
              data-outcome-status={piLastOutcome.status}
              data-delivery-id={piLastOutcome.deliveryId}
              data-review-id={piLastOutcome.reviewId ?? ""}
              data-duplicate-core-writes={String(piLastOutcome.duplicateCoreWrites)}
              className="font-mono text-muted-foreground"
            >
              {formatPiOutcomeSummaryLine(piLastOutcome)}
            </div>
          ) : null}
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
