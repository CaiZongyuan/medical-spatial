import * as React from "react"
import {
  AgentSessionRuntime,
  MockModelDriver,
  ModelCatalogService,
  type AgentSessionEvent,
  type ContextCompactionSnapshot,
  type DurableSessionRecord,
  type EgressAuthorizationPolicy,
  type HostIdentityPort,
  type HostToolDefinition,
  type HostToolRegistryPort,
  type ModelCatalogEntry,
  type ThinkingLevel,
} from "@medical-spatial/agent-sdk"
import { InMemoryHostStorage } from "@medical-spatial/agent-sdk/testing"
import { AssistantApprovalCard } from "./components/AssistantApprovalCard.js"
import { AssistantEventTimeline } from "./components/AssistantEventTimeline.js"
import { AssistantModelPicker } from "./components/AssistantModelPicker.js"
import { AssistantStatusBar } from "./components/AssistantStatusBar.js"
import { AssistantThinkingPicker } from "./components/AssistantThinkingPicker.js"
import { AssistantWaitingLine } from "./components/AssistantWaitingLine.js"
import {
  AssistantThemeProvider,
  CLINMESH_CLINICAL_THEME,
  STUDIO_WARM_ATELIER_THEME,
  type AssistantThemeTokens,
} from "./themes.js"
import {
  buildApprovalViewModelFromToolRecord,
  deriveWaitingPhaseFromSession,
  extractRecoveryStateFromSession,
  findSelectedCatalogModel,
  projectSessionEventsToActivityItems,
  type AssistantActivityItem,
  type AssistantApprovalViewModel,
  type AssistantConnectionState,
  type AssistantWaitingPhase,
} from "./view-model.js"

export type ReferenceHostKind = "studio" | "clinmesh"

export interface ReferenceHostRuntimeBundle {
  readonly hostKind: ReferenceHostKind
  readonly hostLabel: string
  readonly theme: AssistantThemeTokens
  readonly runtime: AgentSessionRuntime
  readonly catalog: ModelCatalogService
  readonly driver: MockModelDriver
  readonly storage: InMemoryHostStorage
  readonly egressPolicy: EgressAuthorizationPolicy
  readonly sessionId: string
  readonly operatorId: string
  readonly initialModels: readonly ModelCatalogEntry[]
  readonly expireAuthorization: () => void
  readonly restoreAuthorization: () => void
  readonly getToolExecutionCount: () => number
  readonly createDomainApprovalSample: (options?: {
    readonly isStale?: boolean
  }) => AssistantApprovalViewModel
  readonly createFreshRebindGrant: () => {
    readonly grantToken: string
    readonly authorizationEpoch: string
    readonly pinnedRevisions: Record<string, string>
  }
}

/**
 * Builds a deterministic, self-contained `@medical-spatial/agent-sdk` runtime
 * bundle for either Host 1 (Medical Spatial Studio) or Host 2 (ClinMesh Clinical Host).
 * Contains ZERO local filesystem paths, ZERO Medical Spatial Core/Imaging code,
 * and ZERO external network dependencies.
 */
export async function createReferenceHostRuntimeBundle(
  hostKind: ReferenceHostKind,
): Promise<ReferenceHostRuntimeBundle> {
  const storage = new InMemoryHostStorage()
  const driver = new MockModelDriver()
  let authStatus: "active" | "expired" = "active"
  let currentEpoch =
    hostKind === "studio" ? "studio-grant-epoch-1" : "his-sim-epoch-1"
  let pinnedRevisions: Record<string, string> =
    hostKind === "studio"
      ? {
          volume: "vol-crlm-ct-1005@1",
          segmentation: "seg-crlm-liver@1",
        }
      : {
          encounter: "enc-outpatient-402@3",
          medicationList: "meds-402@2",
        }
  let toolExecutions = 0

  const operatorId =
    hostKind === "studio" ? "clinician-reviewer-01" : "physician-attending-09"
  const principalId =
    hostKind === "studio" ? "researcher-studio-01" : "physician-attending-09"
  const hostLabel =
    hostKind === "studio"
      ? "Medical Spatial Studio"
      : "ClinMesh Clinical Host"

  const identity: HostIdentityPort = {
    async resolveInitialScope(request) {
      const domainAttributes: Record<string, string | number | boolean | null> =
        hostKind === "studio"
          ? {
              projectId: "proj-liver-study",
              studyId: "study-crlm-1005",
              allowedSegment: "Tumor_1",
            }
          : {
              patientId: "pat-sim-402",
              encounterId: "enc-outpatient-402",
              department: "cardiology-outpatient",
            }
      return {
        workspaceId: request.workspaceId,
        principalId: request.principalId ?? principalId,
        actorRole:
          hostKind === "studio" ? "imaging-researcher" : "attending-physician",
        authorizationEpoch: currentEpoch,
        pinnedRevisions: { ...pinnedRevisions },
        domainAttributes,
      }
    },
    async refreshScope(session) {
      if (authStatus === "expired") {
        return {
          status: "expired",
          scope: session.scope,
          staleObservationReason:
            hostKind === "studio"
              ? "studio_comment_grant_expired"
              : "his_ephemeral_auth_ttl_expired",
        }
      }
      return {
        status: "active",
        scope: {
          ...session.scope,
          authorizationEpoch: currentEpoch,
          pinnedRevisions: { ...pinnedRevisions },
        },
      }
    },
    async validateRebindScope(session, grant) {
      const prefix = hostKind === "studio" ? "studio-fresh-" : "his-fresh-"
      if (!grant.grantToken.startsWith(prefix)) {
        return { status: "revoked", scope: session.scope }
      }
      authStatus = "active"
      currentEpoch =
        grant.authorizationEpoch ??
        (hostKind === "studio" ? "studio-grant-epoch-2" : "his-sim-epoch-2")
      if (grant.pinnedRevisions) {
        pinnedRevisions = { ...grant.pinnedRevisions }
      }
      return {
        status: "active",
        scope: {
          ...session.scope,
          authorizationEpoch: currentEpoch,
          pinnedRevisions: { ...pinnedRevisions },
        },
      }
    },
    async authorizeSessionAccess({ session, actorId, action }) {
      if (actorId === session.scope.principalId) return { allowed: true }
      if (action === "resolve_tool_approval" && actorId === operatorId) {
        return { allowed: true, reason: "delegated_clinical_reviewer" }
      }
      return { allowed: false, reason: "cross_actor_access_denied" }
    },
  }

  const readTool: HostToolDefinition =
    hostKind === "studio"
      ? {
          name: "medical.observation.bundle",
          description: "Read calibrated CT ROI slices via Medical SDK.",
          sideEffectKind: "read",
          requiresHumanApproval: false,
          idempotent: true,
          async execute(_args, ctx) {
            return {
              output: {
                volumeRef: ctx.scope.pinnedRevisions.volume,
                meanHu: 248.4,
              },
              externalReceiptId: "core-obs-1",
              observationSummary: "Observed slices z=12..16 (3/5) meanHu=248.4",
            }
          },
        }
      : {
          name: "his.read_visible_case",
          description: "Read visible outpatient encounter labs & medications.",
          sideEffectKind: "read",
          requiresHumanApproval: false,
          idempotent: true,
          async execute(_args, ctx) {
            return {
              output: {
                encounterRef: ctx.scope.pinnedRevisions.encounter,
                eGFR: 54,
              },
              externalReceiptId: "his-read-1",
              observationSummary: "Read encounter labs eGFR=54",
            }
          },
        }

  const approvalTool: HostToolDefinition =
    hostKind === "studio"
      ? {
          name: "medical.draft.apply_stroke",
          description:
            "Apply ROI-bounded candidate mask stroke (tool execution permission only).",
          sideEffectKind: "draft",
          requiresHumanApproval: true,
          idempotent: true,
          async execute(_args, ctx) {
            toolExecutions += 1
            return {
              output: {
                draftHead: "seg-crlm-liver@2",
                approvedHead: null,
                approvalId: ctx.approvalId,
              },
              externalReceiptId: `core-op-draft-${toolExecutions}`,
              observationSummary:
                "Created candidate draft seg-crlm-liver@2 (approvedHead=null)",
            }
          },
        }
      : {
          name: "his.draft_order_set",
          description:
            "Draft clinical order set pending attending confirmation (tool execution permission only).",
          sideEffectKind: "write",
          requiresHumanApproval: true,
          idempotent: true,
          async execute(_args, ctx) {
            toolExecutions += 1
            return {
              output: {
                orderDraftId: `ord-draft-${toolExecutions}`,
                signed: false,
                approvalId: ctx.approvalId,
              },
              externalReceiptId: `his-order-receipt-${toolExecutions}`,
              observationSummary: "Drafted unsigned HIS order set",
            }
          },
        }

  const toolMap = new Map<string, HostToolDefinition>([
    [readTool.name, readTool],
    [approvalTool.name, approvalTool],
  ])

  const tools: HostToolRegistryPort = {
    async listTools() {
      return Array.from(toolMap.values())
    },
    async getTool(name) {
      return toolMap.get(name) ?? null
    },
  }

  const egressPolicy: EgressAuthorizationPolicy =
    hostKind === "studio"
      ? {
          allowedDestinations: ["local_loopback", "private_lan"],
          allowCloudText: false,
          allowCloudImages: false,
          requireExplicitMockOptIn: true,
        }
      : {
          allowedDestinations: ["local_loopback", "private_lan"],
          allowCloudText: false,
          allowCloudImages: false,
          requireExplicitMockOptIn: true,
        }

  const catalog = new ModelCatalogService({
    serverConfigModels:
      hostKind === "studio"
        ? [
            {
              providerId: "studio-local-vllm",
              modelId: "qwen-vl-local-high",
              displayName: "Studio Local VLM (High)",
              api: "openai-completions",
              destinationClass: "local_loopback",
              endpointUrl: "http://127.0.0.1:8080/v1",
              supportsImages: true,
              supportsTools: true,
              reasoning: true,
              supportedThinkingLevels: ["off", "low", "medium", "high"],
              defaultThinkingLevel: "high",
              isDefault: true,
            },
            {
              providerId: "studio-vpc-gateway",
              modelId: "hospital-vpc-low-reasoner",
              displayName: "Hospital Private VPC (Low Max)",
              api: "openai-responses",
              destinationClass: "private_lan",
              endpointUrl: "http://10.20.4.18:8080/v1",
              supportsImages: true,
              supportsTools: true,
              reasoning: true,
              supportedThinkingLevels: ["off", "minimal", "low"],
              defaultThinkingLevel: "low",
            },
            {
              providerId: "studio-local-vllm",
              modelId: "fast-text-only",
              displayName: "Studio Fast Text Only (No Reasoning)",
              api: "openai-completions",
              destinationClass: "local_loopback",
              endpointUrl: "http://127.0.0.1:8080/v1",
              supportsImages: false,
              supportsTools: false,
              reasoning: false,
              supportedThinkingLevels: ["off"],
              defaultThinkingLevel: "off",
            },
          ]
        : [
            {
              providerId: "clinmesh-hospital-gw",
              modelId: "clinical-vlm-high",
              displayName: "Hospital Local Clinical VLM (High)",
              api: "openai-responses",
              destinationClass: "local_loopback",
              endpointUrl: "http://127.0.0.1:9000/v1",
              supportsImages: true,
              supportsTools: true,
              reasoning: true,
              supportedThinkingLevels: ["off", "low", "medium", "high"],
              defaultThinkingLevel: "high",
              isDefault: true,
            },
            {
              providerId: "clinmesh-vpc-gw",
              modelId: "clinmesh-vpc-low-reasoner",
              displayName: "ClinMesh Private VPC (Low Max)",
              api: "openai-responses",
              destinationClass: "private_lan",
              endpointUrl: "http://10.18.2.10:9000/v1",
              supportsImages: true,
              supportsTools: true,
              reasoning: true,
              supportedThinkingLevels: ["off", "minimal", "low"],
              defaultThinkingLevel: "low",
            },
            {
              providerId: "clinmesh-hospital-gw",
              modelId: "clinical-summary-text-only",
              displayName: "ClinMesh Fast Text Summary (No Reasoning)",
              api: "openai-completions",
              destinationClass: "local_loopback",
              endpointUrl: "http://127.0.0.1:9000/v1",
              supportsImages: false,
              supportsTools: false,
              reasoning: false,
              supportedThinkingLevels: ["off"],
              defaultThinkingLevel: "off",
            },
          ],
    userConfigModels: [
      {
        providerId:
          hostKind === "studio" ? "studio-byok-cloud" : "clinmesh-byok-cloud",
        modelId: "external-cloud-vision",
        displayName: "BYOK External Cloud Vision (Blocked by Egress)",
        api: "openai-responses",
        destinationClass: "external_cloud",
        endpointUrl: "https://api.example.invalid/v1",
        supportsImages: true,
        supportsTools: true,
        reasoning: true,
        supportedThinkingLevels: ["off", "low", "medium", "high"],
        defaultThinkingLevel: "medium",
      },
    ],
    approvedLocalCliModels: [
      {
        providerId:
          hostKind === "studio" ? "approved-local-pi" : "approved-local-codex",
        modelId:
          hostKind === "studio" ? "local-cli-low-reasoner" : "codex-local-low",
        displayName: "Approved Local CLI (Low Effort)",
        api: "local-cli",
        destinationClass: "local_loopback",
        endpointUrl: "http://127.0.0.1:11434/v1",
        supportsImages: true,
        supportsTools: true,
        reasoning: true,
        supportedThinkingLevels: ["off", "minimal", "low"],
        defaultThinkingLevel: "low",
      },
    ],
    allowExplicitMock: false,
  })

  let clockMs = Date.parse("2026-12-16T14:00:00.000Z")
  const runtime = new AgentSessionRuntime({
    identity,
    storage,
    tools,
    modelCatalog: catalog,
    driver,
    egressPolicy,
    now: () => {
      clockMs += 1_000
      return new Date(clockMs)
    },
  })

  const defaultModel = catalog.resolveDefaultModel()
  const session = await runtime.createSession({
    sessionId:
      hostKind === "studio"
        ? "sess-studio-ui-ref-1"
        : "sess-clinmesh-ui-ref-1",
    title:
      hostKind === "studio"
        ? "CRLM-CT-1005 病灶边界核查"
        : "心内科门诊随访与医嘱起草",
    workspaceId:
      hostKind === "studio"
        ? "ws-studio-liver-research"
        : "ws-clinmesh-hospital-sim",
    principalId,
    model: {
      providerId: defaultModel.providerId,
      modelId: defaultModel.modelId,
    },
    requestedThinkingLevel: "high",
  })

  const createDomainApprovalSample = (options?: {
    readonly isStale?: boolean
  }): AssistantApprovalViewModel =>
    hostKind === "studio"
      ? {
          id: "review-studio-cand-01",
          domainKind: "host_domain_approval",
          badgeLabel: "医学候选修订审核",
          title: "审核候选分割修订：seg-crlm-liver@2",
          summary:
            "独立四支柱校验通过 (4/4)，肿瘤体积变化 +0.42 mL，ROI 外变化 0 体素。请先查看差异叠加后再由人工裁决。",
          boundaryNotice:
            "宿主领域审批：仅授权人工审核者可推进 Core 认可版本；单次工具调用许可不可替代医学审核。",
          requestedBy: "researcher-studio-01",
          status: "pending",
          isStale: options?.isStale === true,
          staleReason: options?.isStale
            ? "认可基线已推进，请点击“重新比较”刷新差异后再裁决。"
            : null,
          staleActionLabel: "重新比较",
          inspectActionLabel: "查看影像差异",
          approveLabel: "批准医学修订",
          denyLabel: "拒绝修订",
          metadata: [
            { label: "基线", value: "seg-crlm-liver@1" },
            { label: "候选", value: "seg-crlm-liver@2" },
            { label: "体积差", value: "+0.42 mL" },
            { label: "四支柱核验", value: "4/4 通过" },
          ],
        }
      : {
          id: "his-order-sign-01",
          domainKind: "host_domain_approval",
          badgeLabel: "HIS 临床医嘱确认",
          title: "确认门诊检验医嘱草稿：RENAL-PANEL-FOLLOWUP",
          summary:
            "草稿包含复查肾功能与电解质项目（结合 eGFR=54），当前处于未签发状态，须由主治医师独立确认签发。",
          boundaryNotice:
            "宿主领域审批：允许工具起草医嘱不等于正式签发医嘱，临床签发责任由医师独立承担。",
          requestedBy: "physician-attending-09",
          status: "pending",
          isStale: options?.isStale === true,
          staleReason: options?.isStale
            ? "就诊记录已更新至 enc-outpatient-402@4，请重新核对最新化验结果。"
            : null,
          staleActionLabel: "重新核对病历",
          inspectActionLabel: "查看医嘱明细",
          approveLabel: "确认签发医嘱",
          denyLabel: "退回草稿",
          metadata: [
            { label: "就诊版本", value: "enc-outpatient-402@3" },
            { label: "医嘱代码", value: "RENAL-PANEL-FOLLOWUP" },
            { label: "关键指标", value: "eGFR=54" },
            { label: "签发状态", value: "未签发草稿" },
          ],
        }

  return {
    hostKind,
    hostLabel,
    theme:
      hostKind === "studio"
        ? STUDIO_WARM_ATELIER_THEME
        : CLINMESH_CLINICAL_THEME,
    runtime,
    catalog,
    driver,
    storage,
    egressPolicy,
    sessionId: session.sessionId,
    operatorId,
    initialModels: catalog.listModels(),
    expireAuthorization: () => {
      authStatus = "expired"
    },
    restoreAuthorization: () => {
      authStatus = "active"
    },
    getToolExecutionCount: () => toolExecutions,
    createDomainApprovalSample,
    createFreshRebindGrant: (): {
      readonly grantToken: string
      readonly authorizationEpoch: string
      readonly pinnedRevisions: Record<string, string>
    } => {
      if (hostKind === "studio") {
        return {
          grantToken: "studio-fresh-grant-2",
          authorizationEpoch: "studio-grant-epoch-2",
          pinnedRevisions: {
            volume: "vol-crlm-ct-1005@1",
            segmentation: "seg-crlm-liver@2",
          },
        }
      }
      return {
        grantToken: "his-fresh-reauth-2",
        authorizationEpoch: "his-sim-epoch-2",
        pinnedRevisions: {
          encounter: "enc-outpatient-402@4",
          medicationList: "meds-402@2",
        },
      }
    },
  }
}

export interface SharedHostAssistantViewProps {
  readonly hostId: string
  readonly hostLabel: string
  readonly theme: AssistantThemeTokens
  readonly models: readonly ModelCatalogEntry[]
  readonly session: DurableSessionRecord
  readonly egressPolicy: EgressAuthorizationPolicy
  readonly events: readonly AgentSessionEvent[]
  readonly compactions: readonly ContextCompactionSnapshot[]
  readonly extraActivities?: readonly AssistantActivityItem[]
  readonly domainApprovals?: readonly AssistantApprovalViewModel[]
  readonly connectionState: AssistantConnectionState
  readonly resyncCount?: number
  readonly elapsedMs?: number
  readonly activeToolName?: string | null
  readonly stopLifecycle?: "none" | "stopping" | "stopped"
  readonly reducedMotionOverride?: boolean | null
  readonly collapsed?: boolean
  readonly testIdPrefix: string
  readonly hostSpecificSlot?: React.ReactNode
  readonly onSelectModel: (model: ModelCatalogEntry) => void
  readonly onSelectThinking: (level: ThinkingLevel) => void
  readonly onApproveTool: (approvalId: string) => void
  readonly onDenyTool: (approvalId: string) => void
  readonly onApproveDomain?: (approval: AssistantApprovalViewModel) => void
  readonly onDenyDomain?: (approval: AssistantApprovalViewModel) => void
  readonly onRefreshStale?: (approval: AssistantApprovalViewModel) => void
  readonly onStop: () => void
  readonly onResync: () => void
  readonly onToggleReducedMotion?: () => void
  readonly onToggleCollapsed?: () => void
}

/**
 * Reference host assistant panel wiring ALL shared `@medical-spatial/agent-sdk-ui`
 * components together under a host-supplied `AssistantThemeTokens` preset.
 * Host-specific visuals (e.g. Studio's spatial projection & candidate diff,
 * or ClinMesh's HIS encounter summary) are injected strictly via `hostSpecificSlot`.
 */
export function SharedHostAssistantView({
  hostId,
  hostLabel,
  theme,
  models,
  session,
  egressPolicy,
  events,
  compactions,
  extraActivities = [],
  domainApprovals = [],
  connectionState,
  resyncCount = 0,
  elapsedMs = 0,
  activeToolName = null,
  stopLifecycle = "none",
  reducedMotionOverride,
  collapsed = false,
  testIdPrefix,
  hostSpecificSlot,
  onSelectModel,
  onSelectThinking,
  onApproveTool,
  onDenyTool,
  onApproveDomain,
  onDenyDomain,
  onRefreshStale,
  onStop,
  onResync,
  onToggleReducedMotion,
  onToggleCollapsed,
}: SharedHostAssistantViewProps) {
  const activeModel =
    findSelectedCatalogModel(models, session.modelSelection) ?? models[0]!

  const phase: AssistantWaitingPhase = deriveWaitingPhaseFromSession(
    session.status,
    connectionState,
    stopLifecycle,
    activeToolName,
  )

  const toolApprovals = React.useMemo(
    () =>
      session.pendingApprovals
        .filter((rec) => rec.status === "pending" || rec.status === "expired")
        .map((rec) =>
          buildApprovalViewModelFromToolRecord(rec, {
            hostLabel,
            requestedBy: session.scope.principalId,
          }),
        ),
    [session.pendingApprovals, session.scope.principalId, hostLabel],
  )

  const allActivities = React.useMemo(() => {
    const projected = projectSessionEventsToActivityItems(events, compactions)
    return [...projected, ...extraActivities].sort(
      (a, b) => a.sequence - b.sequence,
    )
  }, [events, compactions, extraActivities])

  const recoveryState = React.useMemo(
    () =>
      extractRecoveryStateFromSession(
        session,
        connectionState,
        resyncCount,
        resyncCount > 0 ? session.sequence : null,
      ),
    [session, connectionState, resyncCount],
  )

  const canStop =
    phase === "thinking" ||
    phase === "tool_wait" ||
    phase === "compacting" ||
    phase === "awaiting_approval"

  return (
    <AssistantThemeProvider
      theme={theme}
      hostId={hostId}
      testId={`${testIdPrefix}-theme-root`}
      reducedMotionOverride={reducedMotionOverride}
    >
      <div
        data-testid={`${testIdPrefix}-container`}
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "10px",
          padding: "14px",
          borderRadius: "calc(var(--ms-asst-radius, 10px) * 1.2)",
          border: "1px solid var(--ms-asst-border, #cbd5e1)",
          background: "var(--ms-asst-bg, #f8fafc)",
          boxShadow: "var(--ms-asst-shadow, none)",
        }}
      >
        <header
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            flexWrap: "wrap",
          }}
        >
          <div>
            <div
              style={{
                fontSize: "14px",
                fontWeight: 700,
                color: "var(--ms-asst-fg, #0f172a)",
              }}
            >
              {hostLabel}
            </div>
            <div
              style={{
                fontSize: "11px",
                fontFamily: "var(--ms-asst-font-mono, monospace)",
                color: "var(--ms-asst-fg-muted, #64748b)",
              }}
            >
              主题：{theme.id} · 会话：{session.sessionId} · 纪元：
              {session.scope.authorizationEpoch}
            </div>
          </div>
        </header>

        <AssistantStatusBar
          hostLabel={hostLabel}
          phase={phase}
          connectionState={connectionState}
          modelSelection={session.modelSelection}
          activeStepLabel={
            activeToolName ? `工具等待：${activeToolName}` : session.title
          }
          elapsedMs={elapsedMs}
          pendingToolApprovalCount={toolApprovals.length}
          pendingDomainApprovalCount={domainApprovals.length}
          compactionCount={session.compactionCount}
          resyncCount={resyncCount}
          collapsed={collapsed}
          canStop={canStop}
          isStopping={stopLifecycle === "stopping"}
          testIdPrefix={`${testIdPrefix}-status`}
          onStop={onStop}
          onResync={onResync}
          onToggleReducedMotion={onToggleReducedMotion}
          onToggleCollapsed={onToggleCollapsed}
        />

        {!collapsed ? (
          <>
            <AssistantWaitingLine
              phase={phase}
              connectionState={connectionState}
              toolName={activeToolName}
              elapsedMs={elapsedMs}
              canStop={canStop}
              isStopping={stopLifecycle === "stopping"}
              testIdPrefix={`${testIdPrefix}-waiting`}
              onStop={onStop}
              onResync={onResync}
            />

            <AssistantModelPicker
              models={models}
              selection={session.modelSelection}
              egressPolicy={egressPolicy}
              disabled={connectionState !== "connected"}
              testIdPrefix={`${testIdPrefix}-model`}
              onSelectModel={onSelectModel}
            />

            <AssistantThinkingPicker
              model={activeModel}
              requestedLevel={session.modelSelection.requestedThinkingLevel}
              submittedLevel={session.modelSelection.submittedThinkingLevel}
              disabled={connectionState !== "connected"}
              testIdPrefix={`${testIdPrefix}-thinking`}
              onSelectLevel={(level) => onSelectThinking(level)}
            />

            {toolApprovals.map((approval) => (
              <AssistantApprovalCard
                key={approval.id}
                approval={approval}
                connectionState={connectionState}
                testIdPrefix={`${testIdPrefix}-approval`}
                onApprove={(item) => onApproveTool(item.id)}
                onDeny={(item) => onDenyTool(item.id)}
                onRefreshStale={onRefreshStale}
              />
            ))}

            {domainApprovals.map((approval) => (
              <AssistantApprovalCard
                key={approval.id}
                approval={approval}
                connectionState={connectionState}
                testIdPrefix={`${testIdPrefix}-approval`}
                onApprove={onApproveDomain}
                onDeny={onDenyDomain}
                onRefreshStale={onRefreshStale}
              />
            ))}

            {hostSpecificSlot ?? null}

            <AssistantEventTimeline
              items={allActivities}
              compactionSnapshots={compactions}
              recoveryState={recoveryState}
              testIdPrefix={`${testIdPrefix}-timeline`}
            />
          </>
        ) : null}
      </div>
    </AssistantThemeProvider>
  )
}
