import { describe, expect, it } from "vitest"
import {
  AgentRuntimeError,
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

  it("invokes optional streamTurn end-to-end inside AgentSessionRuntime.submitTurn() and emits streamed turn.text_delta events without duplication", async () => {
    const streamedCallbacks: ModelTurnStreamEvent[] = []
    let invokeTurnCalls = 0
    let streamTurnCalls = 0
    const streamingDriver: ModelInferenceDriverPort = {
      async invokeTurn() {
        invokeTurnCalls += 1
        return { assistantText: "fallback" }
      },
      async streamTurn(request, onEvent, signal) {
        streamTurnCalls += 1
        expect(signal?.aborted).toBe(false)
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
    const runtime = new AgentSessionRuntime({
      identity: harness.identity,
      storage: harness.storage,
      tools: harness.tools,
      modelCatalog: catalog,
      driver: streamingDriver,
      egressPolicy: harness.egressPolicy,
    })
    const session = await runtime.createSession({
      ...harness.createInitialSessionRequest(),
      model: harness.models.highVisionToolModel,
      requestedThinkingLevel: "medium",
    })

    const sessionEvents: Array<{ type: string; payload: Record<string, unknown> }> = []
    const unsub = runtime.subscribe(session.sessionId, (ev) => {
      sessionEvents.push({ type: ev.type, payload: ev.payload })
    })
    const controller = new AbortController()
    const receipt = await runtime.submitTurn(session.sessionId, {
      message: "Stream test",
      signal: controller.signal,
      onStreamEvent: (evt) => streamedCallbacks.push(evt),
    })
    unsub()

    expect(streamTurnCalls).toBe(1)
    expect(invokeTurnCalls).toBe(0)
    expect(receipt.assistantText).toBe("hello world")
    expect(streamedCallbacks.map((e) => e.type)).toEqual([
      "start",
      "text_delta",
      "text_delta",
      "done",
    ])
    // Exactly the 2 streamed text_delta events emitted on session event stream (not duplicated)
    const textDeltas = sessionEvents
      .filter((e) => e.type === "turn.text_delta")
      .map((e) => e.payload.text)
    expect(textDeltas).toEqual(["hello ", "world"])
  })

  it("flushes streamed turn.text_delta strictly before turn.failed when streamTurn throws mid-stream", async () => {
    const harness = createStudioMedicalHostFixture().createHarness()
    const origAppendEvent = harness.storage.appendEvent.bind(harness.storage)
    harness.storage.appendEvent = async (sessionId, event) => {
      // Introduce async delay on turn.text_delta to expose any unawaited eventChain race
      if (event.type === "turn.text_delta") {
        await new Promise((r) => setTimeout(r, 20))
      }
      return origAppendEvent(sessionId, event)
    }

    const catalog = new ModelCatalogService({
      ...harness.catalogInputs,
      allowExplicitMock: true,
    })
    const failingStreamDriver: ModelInferenceDriverPort = {
      async invokeTurn() {
        throw new Error("Should call streamTurn")
      },
      async streamTurn(request, onEvent) {
        onEvent({
          type: "start",
          providerId: request.model.providerId,
          modelId: request.model.modelId,
        })
        onEvent({ type: "text_delta", delta: "partial answer " })
        throw new AgentRuntimeError(
          "MODEL_INVOCATION_FAILED",
          "upstream stream disconnected",
        )
      },
    }
    const runtime = new AgentSessionRuntime({
      identity: harness.identity,
      storage: harness.storage,
      tools: harness.tools,
      modelCatalog: catalog,
      driver: failingStreamDriver,
      egressPolicy: harness.egressPolicy,
    })
    const session = await runtime.createSession({
      ...harness.createInitialSessionRequest(),
      model: harness.models.highVisionToolModel,
      requestedThinkingLevel: "medium",
    })

    const observedOrder: Array<{ sequence: number; type: string }> = []
    const unsub = runtime.subscribe(session.sessionId, (ev) => {
      observedOrder.push({ sequence: ev.sequence, type: ev.type })
    })

    await expect(
      runtime.submitTurn(session.sessionId, { message: "Fail mid-stream" }),
    ).rejects.toThrow(/upstream stream disconnected/)
    unsub()

    const deltaEvent = observedOrder.find((e) => e.type === "turn.text_delta")
    const failedEvent = observedOrder.find((e) => e.type === "turn.failed")
    expect(deltaEvent).toBeDefined()
    expect(failedEvent).toBeDefined()
    expect(deltaEvent!.sequence).toBeLessThan(failedEvent!.sequence)
    // Persisted storage events MUST also be strictly monotonic with delta before failed
    const persisted = (
      await harness.storage.listEventsSince(session.sessionId, 0)
    ).events
    const persistedDeltaIdx = persisted.findIndex(
      (e) => e.type === "turn.text_delta",
    )
    const persistedFailedIdx = persisted.findIndex(
      (e) => e.type === "turn.failed",
    )
    expect(persistedDeltaIdx).toBeGreaterThanOrEqual(0)
    expect(persistedFailedIdx).toBeGreaterThan(persistedDeltaIdx)
    for (let i = 1; i < persisted.length; i += 1) {
      expect(persisted[i]!.sequence).toBeGreaterThan(
        persisted[i - 1]!.sequence,
      )
    }
  })
})
