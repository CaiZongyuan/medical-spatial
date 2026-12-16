import { describe, expect, it } from "vitest"
import {
  AgentRuntimeError,
  ModelCatalogService,
  evaluateEgressPolicy,
  resolveThinkingLevelFallback,
  sanitizeEndpointHost,
  type ModelCatalogEntry,
} from "../src/index.js"

describe("ModelCatalogService, thinking-level fallback, and egress policy", () => {
  it("discovers all 4 model sources while enforcing approved_local_cli allowlist and explicit_mock opt-in", () => {
    const baseOptions = {
      serverConfigModels: [
        {
          providerId: "srv-local",
          modelId: "srv-vlm",
          displayName: "Server Local VLM",
          api: "openai-completions" as const,
          destinationClass: "local_loopback" as const,
          endpointUrl: "http://127.0.0.1:8080/v1?token=sk-secret123456",
          supportsImages: true,
          supportsTools: true,
          reasoning: true,
          supportedThinkingLevels: ["off", "low", "medium", "high"] as const,
          defaultThinkingLevel: "medium" as const,
        },
      ],
      userConfigModels: [
        {
          providerId: "user-cloud",
          modelId: "cloud-model",
          displayName: "User Cloud Model",
          api: "anthropic-messages" as const,
          destinationClass: "external_cloud" as const,
          endpointUrl: "https://api.example.invalid/v1/messages",
          supportsImages: true,
          supportsTools: true,
          reasoning: true,
          supportedThinkingLevels: ["off", "low", "medium", "high", "max"] as const,
          defaultThinkingLevel: "high" as const,
        },
      ],
      approvedLocalCliModels: [
        {
          providerId: "approved-cli",
          modelId: "local-codex",
          displayName: "Approved Local CLI",
          api: "local-cli" as const,
          destinationClass: "local_loopback" as const,
          endpointUrl: "http://127.0.0.1:11434/v1",
          supportsImages: false,
          supportsTools: true,
          reasoning: true,
          supportedThinkingLevels: ["off", "minimal", "low"] as const,
          defaultThinkingLevel: "low" as const,
        },
        {
          providerId: "unapproved-cli",
          modelId: "rogue-local",
          displayName: "Unapproved Local CLI",
          api: "local-cli" as const,
          destinationClass: "local_loopback" as const,
          supportsImages: false,
          supportsTools: false,
          reasoning: false,
        },
        {
          providerId: "approved-cli",
          modelId: "sneaky-cloud-cli",
          displayName: "Cloud-targeted CLI (must be rejected)",
          api: "local-cli" as const,
          destinationClass: "external_cloud" as const,
          supportsImages: true,
          supportsTools: true,
          reasoning: true,
        },
      ],
      approvedLocalCliProviderIds: ["approved-cli"],
    }

    const prodCatalog = new ModelCatalogService(baseOptions)
    const prodModels = prodCatalog.listModels()
    expect(prodModels.map((m) => `${m.providerId}/${m.modelId}`)).toEqual([
      "approved-cli/local-codex",
      "srv-local/srv-vlm",
      "user-cloud/cloud-model",
    ])
    // Endpoint host is sanitized — no query strings or secrets leak.
    const srvModel = prodCatalog.resolveModel({
      providerId: "srv-local",
      modelId: "srv-vlm",
    })
    expect(srvModel.endpointHost).toBe("127.0.0.1:8080")
    expect(sanitizeEndpointHost("not a url")).toBeNull()

    // Explicit mock fails closed unless opted in.
    expect(() =>
      prodCatalog.resolveModel({
        providerId: "explicit-mock",
        modelId: "mock-deterministic-v1",
      }),
    ).toThrowError(AgentRuntimeError)

    try {
      prodCatalog.resolveModel({
        providerId: "explicit-mock",
        modelId: "mock-deterministic-v1",
      })
    } catch (err) {
      expect(err).toBeInstanceOf(AgentRuntimeError)
      expect((err as AgentRuntimeError).code).toBe("MOCK_NOT_EXPLICITLY_ENABLED")
    }

    // With explicit opt-in, all 4 sources are available.
    const testCatalog = new ModelCatalogService({
      ...baseOptions,
      allowExplicitMock: true,
    })
    expect(
      Array.from(
        new Set(testCatalog.listModels().map((entry) => entry.sourceKind)),
      ).sort(),
    ).toEqual([
      "approved_local_cli",
      "explicit_mock",
      "server_config",
      "user_config",
    ])
  })

  it("computes deterministic thinking-level fallback across capability tiers", () => {
    const lowOnly = {
      reasoning: true,
      supportedThinkingLevels: ["off", "minimal", "low"] as const,
      defaultThinkingLevel: "low" as const,
    }
    expect(resolveThinkingLevelFallback("high", { ...lowOnly, supportedThinkingLevels: [...lowOnly.supportedThinkingLevels] })).toEqual({
      requestedThinkingLevel: "high",
      submittedThinkingLevel: "low",
      fallbackApplied: true,
      reason: "clamped_down",
    })

    const noReasoning = {
      reasoning: false,
      supportedThinkingLevels: ["off"] as const,
      defaultThinkingLevel: "off" as const,
    }
    expect(
      resolveThinkingLevelFallback("high", {
        ...noReasoning,
        supportedThinkingLevels: [...noReasoning.supportedThinkingLevels],
      }),
    ).toEqual({
      requestedThinkingLevel: "high",
      submittedThinkingLevel: "off",
      fallbackApplied: true,
      reason: "reasoning_disabled",
    })

    const minMedium = {
      reasoning: true,
      supportedThinkingLevels: ["medium", "high"] as const,
      defaultThinkingLevel: "medium" as const,
    }
    expect(
      resolveThinkingLevelFallback("low", {
        ...minMedium,
        supportedThinkingLevels: [...minMedium.supportedThinkingLevels],
      }),
    ).toEqual({
      requestedThinkingLevel: "low",
      submittedThinkingLevel: "medium",
      fallbackApplied: true,
      reason: "model_default",
    })
  })

  it("enforces destination egress policy and fails closed on unauthorized cloud text/images or unsupported capabilities", () => {
    const cloudVisionModel: ModelCatalogEntry = {
      providerId: "cloud",
      modelId: "frontier-vl",
      displayName: "Cloud VL",
      sourceKind: "user_config",
      api: "anthropic-messages",
      destinationClass: "external_cloud",
      endpointHost: "api.example.invalid",
      contextWindow: 200_000,
      maxOutputTokens: 8_192,
      supportsImages: true,
      supportsTools: true,
      reasoning: true,
      supportedThinkingLevels: ["off", "low", "medium", "high"],
      defaultThinkingLevel: "medium",
      supportsAdaptiveThinking: true,
      authReady: true,
    }

    // Cloud text allowed, cloud images denied -> text passes, image fails closed!
    const textOnlyCloudPolicy = {
      allowedDestinations: ["local_loopback", "external_cloud"] as const,
      allowCloudText: true,
      allowCloudImages: false,
      requireExplicitMockOptIn: true,
    }
    expect(
      evaluateEgressPolicy({
        model: cloudVisionModel,
        policy: {
          ...textOnlyCloudPolicy,
          allowedDestinations: [...textOnlyCloudPolicy.allowedDestinations],
        },
        hasImagePayload: false,
        hasTools: true,
      }).allowed,
    ).toBe(true)

    expect(() =>
      evaluateEgressPolicy({
        model: cloudVisionModel,
        policy: {
          ...textOnlyCloudPolicy,
          allowedDestinations: [...textOnlyCloudPolicy.allowedDestinations],
        },
        hasImagePayload: true,
        hasTools: true,
      }),
    ).toThrowError(/External cloud image egress is denied/)

    // Non-tool model fails closed when requireTools=true, warns when optional
    const noToolsModel: ModelCatalogEntry = {
      ...cloudVisionModel,
      destinationClass: "local_loopback",
      supportsImages: false,
      supportsTools: false,
    }
    const optionalResult = evaluateEgressPolicy({
      model: noToolsModel,
      policy: {
        allowedDestinations: ["local_loopback"],
        allowCloudText: false,
        allowCloudImages: false,
        requireExplicitMockOptIn: true,
      },
      hasImagePayload: false,
      hasTools: true,
      requireTools: false,
    })
    expect(optionalResult.warnings.length).toBe(1)

    expect(() =>
      evaluateEgressPolicy({
        model: noToolsModel,
        policy: {
          allowedDestinations: ["local_loopback"],
          allowCloudText: false,
          allowCloudImages: false,
          requireExplicitMockOptIn: true,
        },
        hasImagePayload: false,
        hasTools: true,
        requireTools: true,
      }),
    ).toThrowError(/does not support tool calling/)
  })
})
