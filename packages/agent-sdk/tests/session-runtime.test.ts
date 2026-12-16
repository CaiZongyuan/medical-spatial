import { describe, expect, it } from "vitest"
import {
  AgentRuntimeError,
  AgentSessionRuntime,
  MockModelDriver,
  ModelCatalogService,
  StructuredProviderDriver,
  createAgentRuntimeAdapter,
  type AgentSessionEvent,
} from "../src/index.js"
import { createStudioMedicalHostFixture } from "./hosts/studio-medical-host.js"

describe("AgentSessionRuntime edge cases, auto-compaction, adapter facade & security invariants", () => {
  it("triggers automatic in-flight compaction when active token budget is exceeded and redacts secrets", async () => {
    const harness = createStudioMedicalHostFixture().createHarness()
    const catalog = new ModelCatalogService({
      ...harness.catalogInputs,
      allowExplicitMock: true,
    })
    const driver = new MockModelDriver()
    const runtime = new AgentSessionRuntime({
      identity: harness.identity,
      storage: harness.storage,
      tools: harness.tools,
      modelCatalog: catalog,
      driver,
      egressPolicy: harness.egressPolicy,
      compactionBudgetTokens: 25,
    })

    const session = await runtime.createSession({
      ...harness.createInitialSessionRequest(),
      model: harness.models.highVisionToolModel,
      requestedThinkingLevel: "high",
    })

    const liveEvents: AgentSessionEvent[] = []
    const unsubscribe = runtime.subscribe(session.sessionId, (ev) =>
      liveEvents.push(ev),
    )

    // Turn 1 includes a leaked bearer token & sk- key; runtime must redact before persisting!
    await runtime.submitTurn(session.sessionId, {
      message:
        "Inspect liver lesion with Authorization: Bearer supersecrettoken12345 and sk-livekey9999999999 for calibration.",
    })
    // Turn 2 crosses the 25-token auto-compaction budget before calling the model.
    await runtime.submitTurn(session.sessionId, {
      message:
        "Confirm ROI boundaries on axial slice z=8 and prepare candidate summary.",
    })
    unsubscribe()

    const latest = await runtime.getSession(session.sessionId)
    expect(latest.compactionCount).toBeGreaterThanOrEqual(1)
    expect(latest.latestCompactionSnapshotId).toBeTruthy()
    expect(
      liveEvents.some((ev) => ev.type === "context.compacted"),
    ).toBe(true)

    const serialized = JSON.stringify(latest)
    expect(serialized).not.toContain("supersecrettoken12345")
    expect(serialized).not.toContain("sk-livekey9999999999")
    expect(serialized).toContain("[REDACTED]")
  })

  it("rejects idempotency key reuse with modified arguments (IDEMPOTENCY_CONFLICT) and supports approval denial & stop()", async () => {
    const harness = createStudioMedicalHostFixture().createHarness()
    const catalog = new ModelCatalogService({
      ...harness.catalogInputs,
      allowExplicitMock: true,
    })
    const driver = new MockModelDriver()
    const runtime = new AgentSessionRuntime({
      identity: harness.identity,
      storage: harness.storage,
      tools: harness.tools,
      modelCatalog: catalog,
      driver,
      egressPolicy: harness.egressPolicy,
    })

    const adapter = createAgentRuntimeAdapter(runtime)
    const sessionId = await adapter.createSession({
      ...harness.createInitialSessionRequest(),
      model: harness.models.highVisionToolModel,
    })

    // First read tool execution succeeds and persists receipt under key "k-1".
    driver.enqueueResponse({
      assistantText: "Done reading.",
      toolCalls: [
        {
          callId: "c1",
          name: harness.readToolCall.name,
          arguments: { roiIjk: [1, 2, 3, 4, 5, 6] },
          idempotencyKey: "k-1",
        },
      ],
    })
    await adapter.submit(sessionId, "Read ROI 1")

    // Reusing key "k-1" with DIFFERENT arguments fails closed with IDEMPOTENCY_CONFLICT.
    driver.enqueueResponse({
      assistantText: "Conflict attempt.",
      toolCalls: [
        {
          callId: "c2",
          name: harness.readToolCall.name,
          arguments: { roiIjk: [9, 9, 9, 9, 9, 9] },
          idempotencyKey: "k-1",
        },
      ],
    })
    await expect(
      runtime.submitTurn(sessionId, { message: "Conflicting replay" }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })

    // Approval denial path leaves tool execution count at 0 and returns session to idle.
    driver.enqueueResponse({
      assistantText: "Proposing draft.",
      toolCalls: [
        {
          callId: "c3",
          name: harness.approvalToolCall.name,
          arguments: harness.approvalToolCall.arguments,
          idempotencyKey: "k-deny-1",
        },
      ],
    })
    const paused = await runtime.submitTurn(sessionId, {
      message: "Propose stroke",
    })
    expect(paused.status).toBe("awaiting_tool_approval")
    await adapter.resolveToolPermission(
      sessionId,
      paused.pendingApprovalId!,
      "deny",
      harness.operatorId,
      "Out of scope",
    )
    expect(harness.getApprovalToolExecutionCount()).toBe(0)
    expect((await runtime.getSession(sessionId)).status).toBe("idle")

    // Stop transitions session cleanly and rejects subsequent turns.
    await adapter.stop(sessionId)
    await expect(
      runtime.submitTurn(sessionId, { message: "After stop" }),
    ).rejects.toMatchObject({ code: "SESSION_STOPPED" })
  })

  it("rejects stale pending tool approval if pinned revisions drift before approval resolution", async () => {
    const harness = createStudioMedicalHostFixture().createHarness()
    const catalog = new ModelCatalogService({
      ...harness.catalogInputs,
      allowExplicitMock: true,
    })
    const driver = new StructuredProviderDriver({
      transport: async () => ({
        assistantText: "Waiting for tool approval.",
        toolCalls: [
          {
            callId: "c-stale",
            name: harness.approvalToolCall.name,
            arguments: harness.approvalToolCall.arguments,
            idempotencyKey: "k-stale-1",
          },
        ],
      }),
    })
    const runtime = new AgentSessionRuntime({
      identity: harness.identity,
      storage: harness.storage,
      tools: harness.tools,
      modelCatalog: catalog,
      driver,
      egressPolicy: harness.egressPolicy,
    })

    const session = await runtime.createSession({
      ...harness.createInitialSessionRequest(),
      model: harness.models.highVisionToolModel,
    })
    const paused = await runtime.submitTurn(session.sessionId, {
      message: "Propose edit",
    })
    const approvalId = paused.pendingApprovalId!

    // Rebind scope to a newer epoch & revision -> pre-rebind pending approval must expire!
    await runtime.rebindScope(session.sessionId, harness.createFreshRebindGrant())

    try {
      await runtime.resolveToolApproval(session.sessionId, approvalId, {
        decision: "allow",
        decidedBy: harness.operatorId,
      })
      expect.unreachable("Expected APPROVAL_SCOPE_STALE")
    } catch (error) {
      expect(error).toBeInstanceOf(AgentRuntimeError)
      expect((error as AgentRuntimeError).code).toBe("APPROVAL_SCOPE_STALE")
    }
    expect(harness.getApprovalToolExecutionCount()).toBe(0)
  })

  it("preserves pending tool approvals during in-flight compaction and delivers scope.rebind_required on SSE reconnect after expiry", async () => {
    const harness = createStudioMedicalHostFixture().createHarness()
    const catalog = new ModelCatalogService({
      ...harness.catalogInputs,
      allowExplicitMock: true,
    })
    const driver = new MockModelDriver()
    const runtime = new AgentSessionRuntime({
      identity: harness.identity,
      storage: harness.storage,
      tools: harness.tools,
      modelCatalog: catalog,
      driver,
      egressPolicy: harness.egressPolicy,
    })

    const session = await runtime.createSession({
      ...harness.createInitialSessionRequest(),
      model: harness.models.highVisionToolModel,
    })

    // Turn 1 builds context, Turn 2 pauses in awaiting_tool_approval
    await runtime.submitTurn(session.sessionId, {
      message: "Initial observation request.",
    })
    driver.enqueueResponse({
      assistantText: "Need operator tool approval.",
      toolCalls: [
        {
          callId: "c-hold",
          name: harness.approvalToolCall.name,
          arguments: harness.approvalToolCall.arguments,
          idempotencyKey: "k-hold-1",
        },
      ],
    })
    const paused = await runtime.submitTurn(session.sessionId, {
      message: "Apply bounded draft stroke.",
    })
    const approvalId = paused.pendingApprovalId!

    // Compact while approval is still pending
    const snapshot = await runtime.compactSession(session.sessionId, {
      trigger: "manual",
      keepRecentMessages: 1,
    })
    expect(snapshot.preservedPendingApprovalIds).toContain(approvalId)
    const afterCompact = await runtime.getSession(session.sessionId)
    expect(afterCompact.status).toBe("awaiting_tool_approval")

    // Client disconnects at afterCompact.sequence; authorization expires while offline
    const seqBeforeDisconnect = afterCompact.sequence
    harness.expireAuthorization()

    // On SSE reconnect, runtime refreshes scope and immediately streams scope.rebind_required
    const resumed = await runtime.resumeFromSequence(
      session.sessionId,
      seqBeforeDisconnect,
    )
    expect(resumed.events.some((ev) => ev.type === "scope.rebind_required")).toBe(
      true,
    )
    expect(
      resumed.sseFrames.some((frame) =>
        frame.includes("event: scope.rebind_required"),
      ),
    ).toBe(true)
    expect((await runtime.getSession(session.sessionId)).status).toBe(
      "awaiting_rebind",
    )
  })
})
