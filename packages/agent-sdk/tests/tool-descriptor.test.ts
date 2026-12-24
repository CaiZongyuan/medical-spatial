import { describe, expect, it } from "vitest"
import {
  AgentSessionRuntime,
  MockModelDriver,
  ModelCatalogService,
  type HostToolDefinition,
  type HostToolRegistryPort,
  type ModelInferenceDriverPort,
  type ModelTurnStreamEvent,
  type ToolParameterSchema,
} from "../src/index.js"
import { createStudioMedicalHostFixture } from "./hosts/studio-medical-host.js"

describe("AgentSessionRuntime optional ToolDescriptor metadata & backward compatibility", () => {
  it("forwards parameters, hostBoundFields, units, coreOperationId, and actionKind cleanly through submitTurn() while staying backward compatible with legacy tools", async () => {
    const harness = createStudioMedicalHostFixture().createHarness()
    const catalog = new ModelCatalogService({
      ...harness.catalogInputs,
      allowExplicitMock: true,
    })

    const sliceParams: ToolParameterSchema = {
      type: "object",
      properties: {
        plane: { type: "string", enum: ["axial", "coronal", "sagittal"] },
        sliceIndex: { type: "integer", minimum: 0 },
        windowWidth: { type: "number", exclusiveMinimum: 0 },
        windowLevel: { type: "number" },
      },
      required: ["sliceIndex"],
      additionalProperties: false,
    }

    const modernTool: HostToolDefinition = {
      name: "image.slice",
      description: "Read a single 2D slice.",
      sideEffectKind: "read",
      requiresHumanApproval: false,
      idempotent: true,
      parameters: sliceParams,
      hostBoundFields: ["volume", "runId"],
      units: {
        sliceIndex: "0-based voxel index",
        windowWidth: "HU",
        windowLevel: "HU",
      },
      coreOperationId: "image.slice",
      actionKind: "read",
      execute: async () => ({ output: { ok: true } }),
    }

    // Legacy host tool omitting all new optional fields
    const legacyTool: HostToolDefinition = {
      name: "legacy.lookup",
      description: "Legacy host tool without JSON schema.",
      sideEffectKind: "read",
      requiresHumanApproval: false,
      idempotent: true,
      execute: async () => ({ output: { ok: true } }),
    }

    const mixedRegistry: HostToolRegistryPort = {
      listTools: async () => [modernTool, legacyTool],
      getTool: async (name) =>
        name === "image.slice"
          ? modernTool
          : name === "legacy.lookup"
            ? legacyTool
            : null,
    }

    const driver = new MockModelDriver()
    const runtime = new AgentSessionRuntime({
      identity: harness.identity,
      storage: harness.storage,
      tools: mixedRegistry,
      modelCatalog: catalog,
      driver,
      egressPolicy: harness.egressPolicy,
    })

    const session = await runtime.createSession({
      ...harness.createInitialSessionRequest(),
      model: harness.models.highVisionToolModel,
      requestedThinkingLevel: "high",
    })

    await runtime.submitTurn(session.sessionId, {
      message: "Inspect axial slice 10",
    })

    expect(driver.callCount).toBe(1)
    const sentTools = driver.calls[0]!.request.tools
    expect(sentTools).toHaveLength(2)

    const sentModern = sentTools.find((t) => t.name === "image.slice")!
    expect(sentModern.parameters).toEqual(sliceParams)
    expect(sentModern.hostBoundFields).toEqual(["volume", "runId"])
    expect(sentModern.units).toEqual({
      sliceIndex: "0-based voxel index",
      windowWidth: "HU",
      windowLevel: "HU",
    })
    expect(sentModern.coreOperationId).toBe("image.slice")
    expect(sentModern.actionKind).toBe("read")

    // Legacy tool stays clean with zero undefined optional properties
    const sentLegacy = sentTools.find((t) => t.name === "legacy.lookup")!
    expect(sentLegacy).toEqual({
      name: "legacy.lookup",
      description: "Legacy host tool without JSON schema.",
      sideEffectKind: "read",
      requiresHumanApproval: false,
      idempotent: true,
    })
    expect("parameters" in sentLegacy).toBe(false)
    expect("hostBoundFields" in sentLegacy).toBe(false)
    expect("units" in sentLegacy).toBe(false)
  })

  it("supports optional streamTurn on ModelInferenceDriverPort while keeping invokeTurn-only drivers compatible", async () => {
    const events: ModelTurnStreamEvent[] = []
    const streamingDriver: ModelInferenceDriverPort = {
      async invokeTurn() {
        return { assistantText: "fallback" }
      },
      async streamTurn(request, onEvent) {
        onEvent({
          type: "start",
          providerId: request.model.providerId,
          modelId: request.model.modelId,
        })
        onEvent({ type: "text_delta", delta: "hello " })
        onEvent({ type: "text_delta", delta: "world" })
        const response = { assistantText: "hello world" }
        onEvent({ type: "done", response })
        return response
      },
    }

    const harness = createStudioMedicalHostFixture().createHarness()
    const catalog = new ModelCatalogService({
      ...harness.catalogInputs,
      allowExplicitMock: true,
    })
    const model = catalog.resolveModel(harness.models.highVisionToolModel)
    const scope = await harness.identity.resolveInitialScope(
      harness.createInitialSessionRequest(),
    )

    const res = await streamingDriver.streamTurn!(
      {
        sessionId: "s1",
        turnId: "t1",
        model,
        selection: {
          providerId: model.providerId,
          modelId: model.modelId,
          sourceKind: model.sourceKind,
          destinationClass: model.destinationClass,
          requestedThinkingLevel: "medium",
          submittedThinkingLevel: "medium",
          fallbackApplied: false,
          fallbackReason: "supported",
          thinkingMode: "auto",
          supportsImages: model.supportsImages,
          supportsTools: model.supportsTools,
        },
        submittedThinkingLevel: "medium",
        thinkingMode: "auto",
        scope,
        compactionSummary: null,
        history: [],
        parts: [{ type: "text", text: "hi" }],
        tools: [],
      },
      (evt) => events.push(evt),
    )

    expect(res.assistantText).toBe("hello world")
    expect(events.map((e) => e.type)).toEqual([
      "start",
      "text_delta",
      "text_delta",
      "done",
    ])
  })
})
