import {
  AgentSessionRuntime,
  ModelCatalogService,
  classifyEndpointHost,
  redactSecrets,
  type AgentSessionEvent,
  type EgressAuthorizationPolicy,
  type HostIdentityPort,
  type HostSessionScope,
  type HostToolDefinition,
  type HostToolRegistryPort,
  type ModelRegistrationInput,
  type ModelTurnStreamEvent,
  type ThinkingLevel,
  type ToolApprovalRecord,
  type TurnContentPart,
  type TurnReceipt,
} from "@medical-spatial/agent-sdk"
import type {
  AgentChatImageAttachment,
  LlmLocalProviderSummary,
} from "@medical-spatial/contracts"
import {
  ServerProxyModelDriver,
  type ServerProxyProviderTarget,
} from "./server-proxy-model-driver"
import { StudioAgentSessionStorage } from "./studio-pi-orchestrator"
import type { StudioAgentSettings } from "./studio-settings-store"
import type { StudioConnectionConfig } from "./studio-types"
import type { StudioPlatformViewContext } from "./studio-agent-orchestration"

export const DEFAULT_STUDIO_SIDEBAR_EGRESS_POLICY: EgressAuthorizationPolicy = {
  allowedDestinations: ["local_loopback", "private_lan", "external_cloud"],
  allowCloudText: true,
  allowCloudImages: false,
  requireExplicitMockOptIn: true,
}

export interface SidebarResolvedModelConfig {
  readonly registration: ModelRegistrationInput
  readonly target: ServerProxyProviderTarget
  readonly explicitMockEnabled: boolean
}

export interface SidebarSeedTurn {
  readonly role: "user" | "assistant"
  readonly text: string
}

function normalizeEndpointUrl(rawHostOrUrl: string | null | undefined): string | undefined {
  if (!rawHostOrUrl || rawHostOrUrl.trim().length === 0) return undefined
  const trimmed = rawHostOrUrl.trim()
  if (trimmed.includes("://")) return trimmed
  return `http://${trimmed}`
}

export function resolveSidebarModelConfig(
  agentSettings: StudioAgentSettings,
  localProviders: readonly LlmLocalProviderSummary[],
): SidebarResolvedModelConfig {
  const activeLocalProvider =
    agentSettings.mode === "local-cli" && agentSettings.localProviderId
      ? localProviders.find((p) => p.id === agentSettings.localProviderId) ?? null
      : null
  const activeLocalModel =
    activeLocalProvider?.models.find((m) => m.id === agentSettings.modelId) ?? null

  const supportedLevels: ThinkingLevel[] =
    activeLocalModel?.supportedThinkingLevels &&
    activeLocalModel.supportedThinkingLevels.length > 0
      ? [...activeLocalModel.supportedThinkingLevels]
      : ["off", "minimal", "low", "medium", "high", "xhigh", "max"]

  if (agentSettings.mode === "local-cli") {
    const providerId = agentSettings.localProviderId ?? "local-cli"
    const endpointUrl = normalizeEndpointUrl(activeLocalProvider?.baseUrlHost)
    const destinationClass = classifyEndpointHost(endpointUrl)
    return {
      registration: {
        providerId,
        modelId: agentSettings.modelId,
        displayName: activeLocalProvider?.displayName ?? providerId,
        api: "local-cli",
        destinationClass,
        ...(endpointUrl ? { endpointUrl } : {}),
        contextWindow: activeLocalModel?.contextWindow ?? 128_000,
        maxOutputTokens: activeLocalModel?.maxTokens ?? 8_192,
        supportsImages: true,
        supportsTools: true,
        reasoning: true,
        supportedThinkingLevels: supportedLevels,
        defaultThinkingLevel: agentSettings.reasoningEffort,
        supportsAdaptiveThinking: activeLocalModel?.supportsAdaptiveThinking ?? false,
        authReady: activeLocalProvider?.authReady ?? true,
        isDefault: true,
      },
      target: {
        mode: "local-cli",
        localProviderId: providerId,
        modelId: agentSettings.modelId,
        ...(endpointUrl ? { endpointUrl } : {}),
        reasoningEffort: agentSettings.reasoningEffort,
        thinkingMode: agentSettings.thinkingMode,
        temperature: 0.2,
      },
      explicitMockEnabled: false,
    }
  }

  if (agentSettings.mode === "mock") {
    return {
      registration: {
        providerId: "studio-explicit-mock",
        modelId: agentSettings.modelId || "mock-model",
        displayName: "Studio Mock",
        api: "mock",
        destinationClass: "local_loopback",
        endpointUrl: "http://127.0.0.1:43101",
        supportsImages: true,
        supportsTools: true,
        reasoning: true,
        supportedThinkingLevels: supportedLevels,
        defaultThinkingLevel: agentSettings.reasoningEffort,
        isDefault: true,
      },
      target: {
        mode: "mock",
        modelId: agentSettings.modelId || "mock-model",
        reasoningEffort: agentSettings.reasoningEffort,
        thinkingMode: agentSettings.thinkingMode,
        temperature: 0.2,
      },
      explicitMockEnabled: true,
    }
  }

  const rawBaseUrl = agentSettings.baseUrl.trim()
  const effectiveUrl =
    rawBaseUrl ||
    (agentSettings.byokProvider === "ollama"
      ? "http://127.0.0.1:11434/v1"
      : undefined)
  const destinationClass = classifyEndpointHost(effectiveUrl)
  const apiMap = {
    "openai-compatible": "openai-completions",
    anthropic: "anthropic-messages",
    gemini: "google-generative-ai",
    ollama: "openai-completions",
  } as const

  return {
    registration: {
      providerId: `byok:${agentSettings.byokProvider}`,
      modelId: agentSettings.modelId,
      displayName: `${agentSettings.byokProvider} · ${agentSettings.modelId}`,
      api: apiMap[agentSettings.byokProvider],
      destinationClass,
      ...(effectiveUrl ? { endpointUrl: effectiveUrl } : {}),
      supportsImages: true,
      supportsTools: true,
      reasoning: true,
      supportedThinkingLevels: supportedLevels,
      defaultThinkingLevel: agentSettings.reasoningEffort,
      isDefault: true,
    },
    target: {
      mode: "byok",
      provider: agentSettings.byokProvider,
      ...(rawBaseUrl ? { baseUrl: rawBaseUrl } : {}),
      ...(effectiveUrl ? { endpointUrl: effectiveUrl } : {}),
      modelId: agentSettings.modelId,
      reasoningEffort: agentSettings.reasoningEffort,
      thinkingMode: agentSettings.thinkingMode,
      temperature: 0.2,
    },
    explicitMockEnabled: false,
  }
}

export interface StudioSidebarTurnExecutionInput {
  readonly connection: StudioConnectionConfig
  readonly agentSettings: StudioAgentSettings
  readonly localProviders: readonly LlmLocalProviderSummary[]
  readonly viewContext: StudioPlatformViewContext
  readonly egressPolicy: EgressAuthorizationPolicy
  readonly modelPixelAccessAuthorized?: boolean
  readonly systemPrompt: string
  readonly promptText: string
  readonly initialImages: readonly AgentChatImageAttachment[]
  readonly consumeToolCapturedImages: () => readonly AgentChatImageAttachment[]
  readonly tools: readonly HostToolDefinition[]
  readonly storage: StudioAgentSessionStorage
  readonly existingSessionId: string | null
  readonly seedHistory?: readonly SidebarSeedTurn[]
  readonly seedCompactedSummary?: string | null
  readonly maxToolRounds?: number
  readonly fetchImpl?: typeof globalThis.fetch
  readonly signal?: AbortSignal
  readonly onStreamEvent?: (event: ModelTurnStreamEvent) => void
  readonly onRuntimeEvent?: (event: AgentSessionEvent) => void
}

export interface StudioSidebarTurnExecutionOutput {
  readonly sessionId: string
  readonly receipt: TurnReceipt
  readonly pendingApproval: ToolApprovalRecord | null
}

function imageAttachmentsToTurnParts(
  images: readonly AgentChatImageAttachment[],
): TurnContentPart[] {
  return images.map((img, idx) => ({
    type: "image",
    mimeType: img.dataUrl.startsWith("data:image/jpeg") ? "image/jpeg" : "image/png",
    byteLength: Math.max(1, img.dataUrl.length),
    digest: `sidebar-img-${idx}-${img.dataUrl.length}`,
  }))
}

function buildSidebarRuntimeBundle(input: {
  readonly connection: StudioConnectionConfig
  readonly agentSettings: StudioAgentSettings
  readonly localProviders: readonly LlmLocalProviderSummary[]
  readonly viewContext: StudioPlatformViewContext
  readonly egressPolicy: EgressAuthorizationPolicy
  readonly modelPixelAccessAuthorized?: boolean
  readonly systemPrompt: string
  readonly initialImages: readonly AgentChatImageAttachment[]
  readonly consumeToolCapturedImages: () => readonly AgentChatImageAttachment[]
  readonly tools: readonly HostToolDefinition[]
  readonly storage: StudioAgentSessionStorage
  readonly fetchImpl?: typeof globalThis.fetch
  readonly onRuntimeEvent?: (event: AgentSessionEvent) => void
}) {
  const resolved = resolveSidebarModelConfig(
    input.agentSettings,
    input.localProviders,
  )

  const catalog = new ModelCatalogService({
    ...(input.agentSettings.mode === "local-cli"
      ? resolved.registration.destinationClass === "external_cloud"
        ? { userConfigModels: [resolved.registration] }
        : { approvedLocalCliModels: [resolved.registration] }
      : input.agentSettings.mode === "mock"
        ? {
            explicitMockModels: [resolved.registration],
            allowExplicitMock: true,
          }
        : { userConfigModels: [resolved.registration] }),
  })

  const observedStorage = new Proxy(input.storage, {
    get(target, prop) {
      if (prop === "appendEvent") {
        return async (sessionId: string, event: AgentSessionEvent) => {
          await target.appendEvent(sessionId, event)
          input.onRuntimeEvent?.(event)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })

  const buildScope = (): HostSessionScope => {
    const study = input.viewContext.study as
      | (NonNullable<StudioPlatformViewContext["study"]> & {
          readonly volumeRef?: string
          readonly segmentationRef?: string | null
          readonly studyName?: string
        })
      | null
    const volumeRevisionLabel = study?.volumeRefLabel || study?.volumeRef
    const segRevisionLabel = study?.segmentationRefLabel || study?.segmentationRef
    const pixelAccess =
      input.modelPixelAccessAuthorized ?? study?.modelPixelAccessAuthorized
    return {
      workspaceId: input.viewContext.workspaceId || "default",
      principalId: "studio-sidebar-operator",
      actorRole: "imaging-researcher",
      authorizationEpoch: `sidebar-epoch-${input.viewContext.workspaceId || "default"}`,
      pinnedRevisions: {
        ...(volumeRevisionLabel ? { volume: volumeRevisionLabel } : {}),
        ...(segRevisionLabel ? { segmentation: segRevisionLabel } : {}),
      },
      domainAttributes: {
        projectId: input.viewContext.activeProjectId ?? "workspace",
        activeView: input.viewContext.activeView,
        ...(pixelAccess !== undefined
          ? { modelPixelAccessAuthorized: pixelAccess }
          : {}),
      },
    }
  }

  const identity: HostIdentityPort = {
    async resolveInitialScope() {
      return buildScope()
    },
    async refreshScope() {
      return { status: "active", scope: buildScope() }
    },
    async validateRebindScope() {
      return { status: "active", scope: buildScope() }
    },
  }

  const toolMap = new Map<string, HostToolDefinition>(
    input.tools.map((t) => [t.name, t]),
  )
  const toolRegistry: HostToolRegistryPort = {
    async listTools() {
      return input.tools
    },
    async getTool(name) {
      return toolMap.get(name) ?? null
    },
  }

  const driver = new ServerProxyModelDriver({
    connection: input.connection,
    target: resolved.target,
    egressPolicy: input.egressPolicy,
    explicitMockEnabled: resolved.explicitMockEnabled,
    fetchImpl: input.fetchImpl,
    buildSystemPrompt: () => input.systemPrompt,
    resolveImageAttachments: () => input.initialImages,
    resolveToolResultImages: () => input.consumeToolCapturedImages(),
  })

  const runtime = new AgentSessionRuntime({
    identity,
    storage: observedStorage,
    tools: toolRegistry,
    modelCatalog: catalog,
    driver,
    egressPolicy: input.egressPolicy,
  })

  return { resolved, runtime }
}

export async function dismissSidebarPendingApprovals(
  storage: StudioAgentSessionStorage,
  sessionId: string,
  reason = "resolved_in_sidebar_ui",
): Promise<void> {
  const loaded = await storage.loadSession(sessionId)
  if (!loaded) return
  let changed = false
  const now = new Date().toISOString()
  for (const item of loaded.pendingApprovals) {
    if (item.status === "pending") {
      item.status = "denied"
      item.decidedBy = "studio-sidebar-operator"
      item.decidedAt = now
      item.reason = reason
      changed = true
    }
  }
  if (loaded.status === "awaiting_tool_approval") {
    loaded.status = "idle"
    changed = true
  }
  if (changed) {
    loaded.updatedAt = now
    await storage.saveSession(loaded)
  }
}

export async function compactSidebarRuntimeSession(
  storage: StudioAgentSessionStorage,
  sessionId: string,
  summaryText: string,
  keepRecentMessages = 2,
): Promise<void> {
  const loaded = await storage.loadSession(sessionId)
  if (!loaded || loaded.activeMessages.length <= keepRecentMessages) return
  loaded.activeMessages = loaded.activeMessages.slice(-keepRecentMessages)
  loaded.latestCompactionSummary = redactSecrets(summaryText)
  loaded.compactionCount += 1
  loaded.updatedAt = new Date().toISOString()
  await storage.saveSession(loaded)
}

export async function runStudioSidebarAgentTurn(
  input: StudioSidebarTurnExecutionInput,
): Promise<StudioSidebarTurnExecutionOutput> {
  const { resolved, runtime } = buildSidebarRuntimeBundle(input)

  let sessionId = input.existingSessionId
  const existing = sessionId ? await input.storage.loadSession(sessionId) : null
  if (!existing) {
    const studyTitle =
      input.viewContext.study?.name ||
      (input.viewContext.study as { readonly studyName?: string } | null)?.studyName
    const created = await runtime.createSession({
      ...(sessionId ? { sessionId } : {}),
      title: studyTitle || input.viewContext.workspaceName || "Studio Agent",
      workspaceId: input.viewContext.workspaceId || "default",
      principalId: "studio-sidebar-operator",
      model: {
        providerId: resolved.registration.providerId,
        modelId: resolved.registration.modelId,
      },
      requestedThinkingLevel: input.agentSettings.reasoningEffort,
      thinkingMode: input.agentSettings.thinkingMode,
    })
    sessionId = created.sessionId

    if (
      (input.seedHistory && input.seedHistory.length > 0) ||
      input.seedCompactedSummary
    ) {
      const loaded = await input.storage.loadSession(sessionId)
      if (loaded && loaded.activeMessages.length === 0) {
        const now = new Date().toISOString()
        if (input.seedCompactedSummary) {
          loaded.latestCompactionSummary = redactSecrets(input.seedCompactedSummary)
        }
        for (let i = 0; i < (input.seedHistory?.length ?? 0); i += 1) {
          const item = input.seedHistory![i]!
          const cleaned = redactSecrets(item.text)
          if (!cleaned) continue
          loaded.activeMessages.push({
            turnId: `seed-${i + 1}`,
            role: item.role,
            contentText: cleaned,
            estimatedTokens: Math.max(1, Math.ceil(cleaned.length / 4)),
            authorizationEpoch: loaded.scope.authorizationEpoch,
            createdAt: now,
          })
        }
        await input.storage.saveSession(loaded)
      }
    }
  } else {
    if (existing.status === "awaiting_tool_approval") {
      await dismissSidebarPendingApprovals(
        input.storage,
        existing.sessionId,
        "superseded_by_new_user_turn",
      )
    }
    await runtime.selectModel(existing.sessionId, {
      providerId: resolved.registration.providerId,
      modelId: resolved.registration.modelId,
      requestedThinkingLevel: input.agentSettings.reasoningEffort,
      thinkingMode: input.agentSettings.thinkingMode,
    })
    sessionId = existing.sessionId
  }

  const parts: TurnContentPart[] = [
    { type: "text", text: input.promptText },
    ...imageAttachmentsToTurnParts(input.initialImages),
  ]

  const receipt = await runtime.submitTurn(sessionId, {
    parts,
    maxToolRounds: input.maxToolRounds ?? 6,
    signal: input.signal,
    onStreamEvent: input.onStreamEvent,
  })

  let pendingApproval: ToolApprovalRecord | null = null
  if (receipt.status === "awaiting_tool_approval" && receipt.pendingApprovalId) {
    const updatedSession = await input.storage.loadSession(sessionId)
    pendingApproval =
      updatedSession?.pendingApprovals.find(
        (item) => item.approvalId === receipt.pendingApprovalId,
      ) ?? null
  }

  return { sessionId, receipt, pendingApproval }
}
