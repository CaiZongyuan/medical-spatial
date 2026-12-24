import {
  AgentSessionRuntime,
  ModelCatalogService,
  classifyEndpointHost,
  type AgentSessionEvent,
  type EgressAuthorizationPolicy,
  type HostIdentityPort,
  type HostSessionScope,
  type HostToolDefinition,
  type HostToolRegistryPort,
  type ModelRegistrationInput,
  type ModelTurnStreamEvent,
  type ThinkingLevel,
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
  readonly systemPrompt: string
  readonly promptText: string
  readonly initialImages: readonly AgentChatImageAttachment[]
  readonly getToolCapturedImages: () => readonly AgentChatImageAttachment[]
  readonly tools: readonly HostToolDefinition[]
  readonly storage: StudioAgentSessionStorage
  readonly existingSessionId: string | null
  readonly fetchImpl?: typeof globalThis.fetch
  readonly signal?: AbortSignal
  readonly onStreamEvent?: (event: ModelTurnStreamEvent) => void
  readonly onRuntimeEvent?: (event: AgentSessionEvent) => void
}

export interface StudioSidebarTurnExecutionOutput {
  readonly sessionId: string
  readonly receipt: TurnReceipt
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

export async function runStudioSidebarAgentTurn(
  input: StudioSidebarTurnExecutionInput,
): Promise<StudioSidebarTurnExecutionOutput> {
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
    resolveToolResultImages: () => input.getToolCapturedImages(),
  })

  const runtime = new AgentSessionRuntime({
    identity,
    storage: observedStorage,
    tools: toolRegistry,
    modelCatalog: catalog,
    driver,
    egressPolicy: input.egressPolicy,
  })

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
  } else {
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
    signal: input.signal,
    onStreamEvent: input.onStreamEvent,
  })

  return { sessionId, receipt }
}
