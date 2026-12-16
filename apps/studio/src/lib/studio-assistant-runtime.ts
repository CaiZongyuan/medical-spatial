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
} from "@medical-spatial/agent-sdk"
import { InMemoryHostStorage } from "@medical-spatial/agent-sdk/testing"

export interface StudioAssistantInitMetrics {
  runtimeInitCount: number
  lastInitializedWorkspaceId: string | null
  lastInitializedProjectId: string | null
}

let runtimeInitCount = 0
let lastInitializedWorkspaceId: string | null = null
let lastInitializedProjectId: string | null = null

function syncWindowMetrics(): void {
  if (typeof window === "undefined") return
  ;(
    window as unknown as {
      __MS_STUDIO_ASSISTANT_METRICS__?: StudioAssistantInitMetrics
    }
  ).__MS_STUDIO_ASSISTANT_METRICS__ = {
    runtimeInitCount,
    lastInitializedWorkspaceId,
    lastInitializedProjectId,
  }
}

export function getStudioAssistantRuntimeInitCount(): number {
  return runtimeInitCount
}

export function resetStudioAssistantRuntimeInitCount(): void {
  runtimeInitCount = 0
  lastInitializedWorkspaceId = null
  lastInitializedProjectId = null
  syncWindowMetrics()
}

export interface StudioAssistantScopeInput {
  readonly workspaceId: string
  readonly projectId: string
  readonly studyName: string
  readonly volumeRefLabel: string
  readonly segmentationRefLabel: string | null
  readonly approvedHeadLabel: string | null
  /**
   * Optional live scope reader so study revision/approval updates refresh scope
   * metadata in place without tearing down the active assistant session.
   */
  readonly getLiveScope?: () => {
    readonly studyName: string
    readonly segmentationRefLabel: string | null
    readonly approvedHeadLabel: string | null
  }
}

export interface StudioAssistantRuntimeHandle {
  readonly runtime: AgentSessionRuntime
  readonly catalog: ModelCatalogService
  readonly driver: MockModelDriver
  readonly storage: InMemoryHostStorage
  readonly egressPolicy: EgressAuthorizationPolicy
  readonly models: readonly ModelCatalogEntry[]
  readonly sessionId: string
  readonly operatorId: string
  readonly readState: () => Promise<{
    readonly session: DurableSessionRecord
    readonly events: readonly AgentSessionEvent[]
    readonly compactions: readonly ContextCompactionSnapshot[]
  }>
}

/**
 * Lazily initializes the optional Studio assistant runtime ONLY when the user
 * explicitly enables the assistant ("启用助手").
 * Never called at module import time and never fetches any extra imaging slices.
 */
export async function createStudioAssistantRuntimeHandle(
  scopeInput: StudioAssistantScopeInput,
): Promise<StudioAssistantRuntimeHandle> {
  runtimeInitCount += 1
  lastInitializedWorkspaceId = scopeInput.workspaceId
  lastInitializedProjectId = scopeInput.projectId
  syncWindowMetrics()

  const storage = new InMemoryHostStorage()
  const driver = new MockModelDriver()
  const operatorId = "clinician-reviewer-01"
  const principalId = "researcher-studio-01"
  let currentEpoch = "studio-grant-epoch-1"
  const readLiveScope = () =>
    scopeInput.getLiveScope?.() ?? {
      studyName: scopeInput.studyName,
      segmentationRefLabel: scopeInput.segmentationRefLabel,
      approvedHeadLabel: scopeInput.approvedHeadLabel,
    }

  const buildPinnedRevisions = (): Record<string, string> => {
    const live = readLiveScope()
    return {
      volume: scopeInput.volumeRefLabel,
      ...(live.segmentationRefLabel
        ? { segmentation: live.segmentationRefLabel }
        : {}),
    }
  }

  const identity: HostIdentityPort = {
    async resolveInitialScope(request) {
      const live = readLiveScope()
      return {
        workspaceId: request.workspaceId,
        principalId: request.principalId ?? principalId,
        actorRole: "imaging-researcher",
        authorizationEpoch: currentEpoch,
        pinnedRevisions: buildPinnedRevisions(),
        domainAttributes: {
          projectId: scopeInput.projectId,
          studyName: live.studyName,
          approvedHead: live.approvedHeadLabel ?? "none",
        },
      }
    },
    async refreshScope(session) {
      const live = readLiveScope()
      return {
        status: "active",
        scope: {
          ...session.scope,
          authorizationEpoch: currentEpoch,
          pinnedRevisions: buildPinnedRevisions(),
          domainAttributes: {
            ...session.scope.domainAttributes,
            studyName: live.studyName,
            approvedHead: live.approvedHeadLabel ?? "none",
          },
        },
      }
    },
    async validateRebindScope(session, grant) {
      currentEpoch = grant.authorizationEpoch ?? "studio-grant-epoch-2"
      return {
        status: "active",
        scope: {
          ...session.scope,
          authorizationEpoch: currentEpoch,
          pinnedRevisions: {
            ...buildPinnedRevisions(),
            ...(grant.pinnedRevisions ?? {}),
          },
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

  let draftExecCount = 0
  const inspectMetadataTool: HostToolDefinition = {
    name: "medical.study.inspect_pinned_metadata",
    description:
      "Read pinned study revision metadata already loaded in Studio scope (zero extra image fetches).",
    sideEffectKind: "read",
    requiresHumanApproval: false,
    idempotent: true,
    async execute(_args, ctx) {
      return {
        output: {
          projectId: ctx.scope.domainAttributes.projectId,
          pinnedRevisions: ctx.scope.pinnedRevisions,
        },
        externalReceiptId: "studio-meta-read-1",
        observationSummary: `Inspected pinned scope ${scopeInput.volumeRefLabel}`,
      }
    },
  }

  const draftCandidateTool: HostToolDefinition = {
    name: "medical.draft.propose_roi_refinement",
    description:
      "Propose a bounded candidate draft edit (single tool execution permission only; never approves medical revision).",
    sideEffectKind: "draft",
    requiresHumanApproval: true,
    idempotent: true,
    async execute(_args, ctx) {
      draftExecCount += 1
      return {
        output: {
          draftRevision: scopeInput.segmentationRefLabel ?? "seg-draft@2",
          approvedHead: scopeInput.approvedHeadLabel,
          approvalId: ctx.approvalId,
        },
        externalReceiptId: `studio-draft-op-${draftExecCount}`,
        observationSummary:
          "Proposed candidate draft edit (human medical review still required)",
      }
    },
  }

  const toolMap = new Map<string, HostToolDefinition>([
    [inspectMetadataTool.name, inspectMetadataTool],
    [draftCandidateTool.name, draftCandidateTool],
  ])

  const tools: HostToolRegistryPort = {
    async listTools() {
      return Array.from(toolMap.values())
    },
    async getTool(name) {
      return toolMap.get(name) ?? null
    },
  }

  const egressPolicy: EgressAuthorizationPolicy = {
    allowedDestinations: ["local_loopback", "private_lan"],
    allowCloudText: false,
    allowCloudImages: false,
    requireExplicitMockOptIn: true,
  }

  const catalog = new ModelCatalogService({
    serverConfigModels: [
      {
        providerId: "studio-local-vllm",
        modelId: "qwen-vl-local-high",
        displayName: "Studio 本地多模态模型 (High)",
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
        displayName: "院内私有网模型 (Low 档上限)",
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
        displayName: "本地纯文本快速模型 (不支持思考)",
        api: "openai-completions",
        destinationClass: "local_loopback",
        endpointUrl: "http://127.0.0.1:8080/v1",
        supportsImages: false,
        supportsTools: false,
        reasoning: false,
        supportedThinkingLevels: ["off"],
        defaultThinkingLevel: "off",
      },
    ],
    userConfigModels: [
      {
        providerId: "studio-byok-cloud",
        modelId: "external-cloud-vision",
        displayName: "外部云端视觉模型 (默认策略阻断)",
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
        providerId: "approved-local-pi",
        modelId: "local-cli-low-reasoner",
        displayName: "已批准本地 CLI (Low Effort)",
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

  const runtime = new AgentSessionRuntime({
    identity,
    storage,
    tools,
    modelCatalog: catalog,
    driver,
    egressPolicy,
  })

  const defaultModel = catalog.resolveDefaultModel()
  const session = await runtime.createSession({
    title: `${scopeInput.studyName} · 共享助手会话`,
    workspaceId: scopeInput.workspaceId,
    principalId,
    model: {
      providerId: defaultModel.providerId,
      modelId: defaultModel.modelId,
    },
    requestedThinkingLevel: "high",
  })

  const readState = async () => {
    const latest = await runtime.getSession(session.sessionId)
    const listed = await storage.listEventsSince(session.sessionId, 0)
    const compactions = await storage.listCompactionSnapshots(session.sessionId)
    return {
      session: latest,
      events: listed.events,
      compactions,
    }
  }

  return {
    runtime,
    catalog,
    driver,
    storage,
    egressPolicy,
    models: catalog.listModels(),
    sessionId: session.sessionId,
    operatorId,
    readState,
  }
}
