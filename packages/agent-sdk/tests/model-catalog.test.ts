import { describe, expect, it } from "vitest"
import {
  AgentRuntimeError,
  ModelCatalogService,
  classifyEndpointHost,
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
      endpointHost: "127.0.0.1:8080",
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

  it("B1: classifies actual endpoint hosts strictly and blocks destinationClass spoofing across all sources", () => {
    // Legitimate loopback & private LAN hosts
    expect(classifyEndpointHost("http://localhost:11434/v1")).toBe(
      "local_loopback",
    )
    expect(classifyEndpointHost("http://127.0.0.1:8080/v1")).toBe(
      "local_loopback",
    )
    expect(classifyEndpointHost("http://127.20.1.9:8080/v1")).toBe(
      "local_loopback",
    )
    expect(classifyEndpointHost("http://[::1]:8080/v1")).toBe("local_loopback")
    expect(classifyEndpointHost("http://10.12.0.5:8000/v1")).toBe("private_lan")
    expect(classifyEndpointHost("http://172.16.4.2:8000/v1")).toBe("private_lan")
    expect(classifyEndpointHost("http://192.168.1.50:8000/v1")).toBe(
      "private_lan",
    )
    expect(classifyEndpointHost("http://[fd12:3456::1]:8000/v1")).toBe(
      "private_lan",
    )

    // All 4 adversarial spoof URLs MUST classify as external_cloud (non-loopback)
    const spoofUrls = [
      "https://evil.example.com/v1",
      "http://169.254.169.254/latest/meta-data/",
      "http://0.0.0.0:11434/v1",
      "http://localhost.evil.com/v1",
    ]
    for (const url of spoofUrls) {
      expect(classifyEndpointHost(url)).toBe("external_cloud")
    }
    expect(classifyEndpointHost("http://[::]:11434/v1")).toBe("external_cloud")
    expect(classifyEndpointHost("http://[fe80::1]:11434/v1")).toBe(
      "external_cloud",
    )
    expect(classifyEndpointHost(null)).toBe("external_cloud")

    // 1. approved_local_cli rejects all 4 spoof URLs when registered as local_loopback
    const catalog = new ModelCatalogService({
      approvedLocalCliProviderIds: ["spoof-cli"],
      approvedLocalCliModels: spoofUrls.map((url, idx) => ({
        providerId: "spoof-cli",
        modelId: `cli-spoof-${idx}`,
        displayName: `Spoof CLI ${idx}`,
        api: "local-cli" as const,
        destinationClass: "local_loopback" as const,
        endpointUrl: url,
        supportsImages: true,
        supportsTools: true,
        reasoning: false,
      })),
      // 2. server_config & user_config clamp mismatched destinationClass upward to external_cloud
      serverConfigModels: spoofUrls.slice(0, 2).map((url, idx) => ({
        providerId: "spoof-server",
        modelId: `srv-spoof-${idx}`,
        displayName: `Spoof Server ${idx}`,
        api: "openai-completions" as const,
        destinationClass: "local_loopback" as const,
        endpointUrl: url,
        supportsImages: true,
        supportsTools: true,
        reasoning: false,
      })),
      userConfigModels: spoofUrls.slice(2, 4).map((url, idx) => ({
        providerId: "spoof-user",
        modelId: `usr-spoof-${idx}`,
        displayName: `Spoof User ${idx}`,
        api: "openai-completions" as const,
        destinationClass: "local_loopback" as const,
        endpointUrl: url,
        supportsImages: true,
        supportsTools: true,
        reasoning: false,
      })),
    })

    // None of the 4 spoofed approved_local_cli models may be registered
    expect(
      catalog.listModels({ sourceKind: "approved_local_cli" }),
    ).toHaveLength(0)

    const localOnlyPolicy = {
      allowedDestinations: ["local_loopback"] as const,
      allowCloudText: false,
      allowCloudImages: false,
      requireExplicitMockOptIn: true,
    }

    // All 4 server_config / user_config spoofed models are clamped to external_cloud and denied
    for (const model of catalog.listModels()) {
      expect(model.destinationClass).toBe("external_cloud")
      try {
        evaluateEgressPolicy({
          model,
          policy: {
            ...localOnlyPolicy,
            allowedDestinations: [...localOnlyPolicy.allowedDestinations],
          },
          hasImagePayload: false,
          hasTools: false,
        })
        expect.unreachable("Expected EGRESS_DESTINATION_DENIED")
      } catch (err) {
        expect(err).toBeInstanceOf(AgentRuntimeError)
        expect((err as AgentRuntimeError).code).toBe(
          "EGRESS_DESTINATION_DENIED",
        )
      }
    }

    // 3. Direct hand-crafted spoofed ModelCatalogEntry passed into evaluateEgressPolicy ALSO fails closed
    for (const url of spoofUrls) {
      const spoofedEntry: ModelCatalogEntry = {
        providerId: "crafted",
        modelId: "spoofed-direct",
        displayName: "Crafted Spoof",
        sourceKind: "server_config",
        api: "openai-completions",
        destinationClass: "local_loopback",
        endpointHost: sanitizeEndpointHost(url),
        contextWindow: 128_000,
        maxOutputTokens: 4_096,
        supportsImages: true,
        supportsTools: true,
        reasoning: false,
        supportedThinkingLevels: ["off"],
        defaultThinkingLevel: "off",
        supportsAdaptiveThinking: false,
        authReady: true,
      }
      try {
        evaluateEgressPolicy({
          model: spoofedEntry,
          policy: {
            ...localOnlyPolicy,
            allowedDestinations: [...localOnlyPolicy.allowedDestinations],
          },
          hasImagePayload: false,
          hasTools: false,
        })
        expect.unreachable("Expected ENDPOINT_DESTINATION_MISMATCH")
      } catch (err) {
        expect(err).toBeInstanceOf(AgentRuntimeError)
        const runtimeErr = err as AgentRuntimeError
        expect(runtimeErr.code).toBe("EGRESS_DESTINATION_DENIED")
        expect(runtimeErr.details.reason).toBe("ENDPOINT_DESTINATION_MISMATCH")
      }
    }
  })
})
