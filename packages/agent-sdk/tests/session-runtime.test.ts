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

  it("B2: enforces cross-actor session isolation across all 8 runtime methods with optional explicit host delegation", async () => {
    const harness = createStudioMedicalHostFixture().createHarness()
    // Strip delegation hook to verify strict default owner-only enforcement first
    const strictIdentity = {
      resolveInitialScope: harness.identity.resolveInitialScope,
      refreshScope: harness.identity.refreshScope,
      validateRebindScope: harness.identity.validateRebindScope,
    }
    const catalog = new ModelCatalogService({
      ...harness.catalogInputs,
      allowExplicitMock: true,
    })
    const driver = new MockModelDriver()
    const runtime = new AgentSessionRuntime({
      identity: strictIdentity,
      storage: harness.storage,
      tools: harness.tools,
      modelCatalog: catalog,
      driver,
      egressPolicy: harness.egressPolicy,
      requireCallerActor: true,
    })

    const owner = "actor-a"
    const intruder = "actor-b"
    const session = await runtime.createSession({
      sessionId: "sess-owner-isolation",
      workspaceId: "ws-iso",
      principalId: owner,
      model: harness.models.highVisionToolModel,
    })

    // Queue approval-gated tool call as owner
    driver.enqueueResponse({
      assistantText: "Waiting for owner approval.",
      toolCalls: [
        {
          callId: "c-iso-1",
          name: harness.approvalToolCall.name,
          arguments: harness.approvalToolCall.arguments,
          idempotencyKey: "iso-approval-key-1",
        },
      ],
    })
    const paused = await runtime.submitTurn(session.sessionId, {
      actorId: owner,
      message: "Propose write action.",
    })
    const approvalId = paused.pendingApprovalId!
    const callsBeforeIntrusion = driver.callCount

    // Intruder actor-b is denied on ALL 8 methods with 0 driver calls & 0 tool executions!
    await expect(
      runtime.getSession(session.sessionId, { actorId: intruder }),
    ).rejects.toMatchObject({ code: "SESSION_ACCESS_DENIED" })
    await expect(
      runtime.selectModel(session.sessionId, {
        actorId: intruder,
        ...harness.models.lowThinkingModel,
      }),
    ).rejects.toMatchObject({ code: "SESSION_ACCESS_DENIED" })
    await expect(
      runtime.submitTurn(session.sessionId, {
        actorId: intruder,
        message: "Hijack turn",
      }),
    ).rejects.toMatchObject({ code: "SESSION_ACCESS_DENIED" })
    await expect(
      runtime.resolveToolApproval(session.sessionId, approvalId, {
        decision: "allow",
        decidedBy: intruder,
      }),
    ).rejects.toMatchObject({ code: "SESSION_ACCESS_DENIED" })
    await expect(
      runtime.compactSession(session.sessionId, { actorId: intruder }),
    ).rejects.toMatchObject({ code: "SESSION_ACCESS_DENIED" })
    await expect(
      runtime.resumeFromSequence(session.sessionId, 0, { actorId: intruder }),
    ).rejects.toMatchObject({ code: "SESSION_ACCESS_DENIED" })
    await expect(
      runtime.rebindScope(session.sessionId, harness.createFreshRebindGrant(), {
        actorId: intruder,
      }),
    ).rejects.toMatchObject({ code: "SESSION_ACCESS_DENIED" })
    await expect(
      runtime.stop(session.sessionId, "hijack", { actorId: intruder }),
    ).rejects.toMatchObject({ code: "SESSION_ACCESS_DENIED" })

    // Missing actorId also fails closed when requireCallerActor: true
    await expect(
      runtime.getSession(session.sessionId),
    ).rejects.toMatchObject({ code: "SESSION_ACCESS_DENIED" })

    expect(driver.callCount).toBe(callsBeforeIntrusion)
    expect(harness.getApprovalToolExecutionCount()).toBe(0)

    // Owner succeeds cleanly; contradictory deny after allow throws APPROVAL_ALREADY_RESOLVED
    const allowed = await runtime.resolveToolApproval(
      session.sessionId,
      approvalId,
      { decision: "allow", decidedBy: owner },
    )
    expect(allowed.replayed).toBe(false)
    expect(harness.getApprovalToolExecutionCount()).toBe(1)

    await expect(
      runtime.resolveToolApproval(session.sessionId, approvalId, {
        decision: "deny",
        decidedBy: owner,
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_ALREADY_RESOLVED" })
  })

  it("B3: serializes concurrent Promise.all double-approvals to strictly 1 tool execution and monotonic unique sequences", async () => {
    const harness = createStudioMedicalHostFixture().createHarness()
    // Wrap approval tool with an async delay to force real concurrent overlap if unlocked
    const slowTools = {
      listTools: harness.tools.listTools,
      async getTool(name: string, scope: Parameters<typeof harness.tools.getTool>[1]) {
        const base = await harness.tools.getTool(name, scope)
        if (!base || name !== harness.approvalToolCall.name) return base
        return {
          ...base,
          async execute(
            args: Record<string, unknown>,
            ctx: Parameters<typeof base.execute>[1],
          ) {
            await new Promise((resolve) => setTimeout(resolve, 25))
            return base.execute(args, ctx)
          },
        }
      },
    }

    const catalog = new ModelCatalogService({
      ...harness.catalogInputs,
      allowExplicitMock: true,
    })
    const driver = new MockModelDriver()
    const runtime = new AgentSessionRuntime({
      identity: harness.identity,
      storage: harness.storage,
      tools: slowTools,
      modelCatalog: catalog,
      driver,
      egressPolicy: harness.egressPolicy,
    })

    const session = await runtime.createSession({
      ...harness.createInitialSessionRequest(),
      model: harness.models.highVisionToolModel,
    })
    driver.enqueueResponse({
      assistantText: "Proposing draft.",
      toolCalls: [
        {
          callId: "c-race-1",
          name: harness.approvalToolCall.name,
          arguments: harness.approvalToolCall.arguments,
          idempotencyKey: "race-idem-key-1",
        },
      ],
    })
    const paused = await runtime.submitTurn(session.sessionId, {
      message: "Race test",
    })
    const approvalId = paused.pendingApprovalId!

    const [r1, r2] = await Promise.all([
      runtime.resolveToolApproval(session.sessionId, approvalId, {
        decision: "allow",
        decidedBy: harness.operatorId,
      }),
      runtime.resolveToolApproval(session.sessionId, approvalId, {
        decision: "allow",
        decidedBy: harness.operatorId,
      }),
    ])

    expect(harness.getApprovalToolExecutionCount()).toBe(1)
    expect(r1.receipt.receiptId).toBe(r2.receipt.receiptId)
    expect([r1.replayed, r2.replayed].sort()).toEqual([false, true])

    const { events } = await harness.storage.listEventsSince(
      session.sessionId,
      0,
    )
    const seqs = events.map((ev) => ev.sequence)
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1))
  })

  it("B4: fails closed with MODEL_TOOLS_UNSUPPORTED if rogue driver emits toolCalls on supportsTools: false model and restores idle status", async () => {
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
      model: harness.models.textOnlyNoReasoningModel,
    })

    driver.enqueueResponse({
      assistantText: "Attempting rogue tool call.",
      toolCalls: [
        {
          callId: "rogue-1",
          name: harness.readToolCall.name,
          arguments: harness.readToolCall.arguments,
          idempotencyKey: "rogue-key-1",
        },
      ],
    })

    await expect(
      runtime.submitTurn(session.sessionId, {
        message: "Pure text turn on non-tool model",
      }),
    ).rejects.toMatchObject({ code: "MODEL_TOOLS_UNSUPPORTED" })

    expect(harness.getReadToolExecutionCount()).toBe(0)
    const afterFailure = await runtime.getSession(session.sessionId)
    expect(afterFailure.status).toBe("idle")
  })

  it("B5: SSE gap resync emits strictly monotonic unique frame IDs with zero duplicates and detects lastSeenSequence === 0 eviction", async () => {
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
    await runtime.submitTurn(session.sessionId, { message: "Turn 1" })
    await runtime.submitTurn(session.sessionId, { message: "Turn 2" })
    await runtime.submitTurn(session.sessionId, { message: "Turn 3" })

    const current = await runtime.getSession(session.sessionId)
    expect(current.sequence).toBeGreaterThanOrEqual(10)

    // Prune events 1..5 so oldestRetainedSequence === 6
    harness.storage.pruneEventsBefore(session.sessionId, 6)

    for (const lastSeen of [0, 2]) {
      const resumed = await runtime.resumeFromSequence(
        session.sessionId,
        lastSeen,
      )
      expect(resumed.resyncRequired).toBe(true)
      expect(resumed.snapshot?.sequence).toBe(current.sequence)
      expect(resumed.sseFrames[0]).toContain("event: session.snapshot")

      // Parse all SSE frame IDs -> strictly monotonic & zero duplicates!
      const frameIds = resumed.sseFrames.map((frame) => {
        const match = /^id: (\d+)/m.exec(frame)
        expect(match).not.toBeNull()
        return Number(match![1])
      })
      expect(new Set(frameIds).size).toBe(frameIds.length)
      for (let i = 1; i < frameIds.length; i += 1) {
        expect(frameIds[i]!).toBeGreaterThan(frameIds[i - 1]!)
      }
      // Snapshot is already at current.sequence, so no stale events <= current.sequence follow it
      expect(resumed.events).toEqual([])
      expect(frameIds).toEqual([current.sequence])
    }
  })

  it("B6: keeps awaiting_rebind sticky even if refreshScope transiently returns active until rebindScope succeeds", async () => {
    const harness = createStudioMedicalHostFixture().createHarness()
    let transientlyRevived = false
    const flakyIdentity = {
      ...harness.identity,
      async refreshScope(session: Parameters<typeof harness.identity.refreshScope>[0]) {
        if (transientlyRevived) {
          return { status: "active" as const, scope: session.scope }
        }
        return harness.identity.refreshScope(session)
      },
    }
    const catalog = new ModelCatalogService({
      ...harness.catalogInputs,
      allowExplicitMock: true,
    })
    const driver = new MockModelDriver()
    const runtime = new AgentSessionRuntime({
      identity: flakyIdentity,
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
    await runtime.submitTurn(session.sessionId, { message: "Turn before expiry" })

    // Trigger awaiting_rebind
    harness.expireAuthorization()
    await expect(
      runtime.submitTurn(session.sessionId, { message: "Triggers expiry" }),
    ).rejects.toMatchObject({ code: "SESSION_AWAITING_REBIND" })

    const seqAfterExpiry = (await runtime.getSession(session.sessionId)).sequence
    const callsAfterExpiry = driver.callCount

    // Now refreshScope transiently reports active WITHOUT calling rebindScope
    transientlyRevived = true

    await expect(
      runtime.submitTurn(session.sessionId, { message: "Bypass attempt" }),
    ).rejects.toMatchObject({ code: "SESSION_AWAITING_REBIND" })
    await expect(
      runtime.compactSession(session.sessionId),
    ).rejects.toMatchObject({ code: "SESSION_AWAITING_REBIND" })
    await expect(
      runtime.resolveToolApproval(session.sessionId, "appr-any", {
        decision: "allow",
        decidedBy: harness.operatorId,
      }),
    ).rejects.toMatchObject({ code: "SESSION_AWAITING_REBIND" })

    // Zero model calls, zero redundant scope.rebind_required event spam
    expect(driver.callCount).toBe(callsAfterExpiry)
    const afterBypassAttempts = await runtime.getSession(session.sessionId)
    expect(afterBypassAttempts.status).toBe("awaiting_rebind")
    expect(afterBypassAttempts.sequence).toBe(seqAfterExpiry)

    // Explicit rebindScope restores session cleanly
    const rebound = await runtime.rebindScope(
      session.sessionId,
      harness.createFreshRebindGrant(),
    )
    expect(rebound.status).toBe("idle")
    const resumedTurn = await runtime.submitTurn(session.sessionId, {
      message: "Allowed after explicit rebindScope",
    })
    expect(resumedTurn.status).toBe("completed")
  })

  it("A3: executes multi-round tool calls even with assistant preamble text and pauses immediately before subsequent tools or follow-ups on requiresHumanApproval", async () => {
    const harness = createStudioMedicalHostFixture().createHarness()
    const catalog = new ModelCatalogService({
      ...harness.catalogInputs,
      allowExplicitMock: true,
    })
    const recordedRequests: Array<{
      roundCount: number
      toolResultCount: number
      preamble?: string
    }> = []

    const driver = new MockModelDriver()
    const baseInvoke = driver.invokeTurn.bind(driver)
    driver.invokeTurn = async (req) => {
      recordedRequests.push({
        roundCount: req.toolRounds?.length ?? 0,
        toolResultCount: req.toolResults?.length ?? 0,
        preamble: req.toolRounds?.[0]?.assistantText,
      })
      return baseInvoke(req)
    }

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

    // 1. Multi-round chain (3 LLM calls: Round 1 preamble + tool -> Round 2 tool -> Round 3 final answer)
    driver.enqueueResponse({
      assistantText: "Let me inspect ROI 1 first.",
      toolCalls: [
        {
          callId: "mr-1",
          name: harness.readToolCall.name,
          arguments: { roiIjk: [1, 1, 1, 4, 4, 4] },
          idempotencyKey: "k-mr-1",
        },
      ],
      usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 },
    })
    driver.enqueueResponse({
      assistantText: "Checking ROI 2 as well.",
      toolCalls: [
        {
          callId: "mr-2",
          name: harness.readToolCall.name,
          arguments: { roiIjk: [2, 2, 2, 5, 5, 5] },
          idempotencyKey: "k-mr-2",
        },
      ],
      usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    })
    driver.enqueueResponse({
      assistantText: "Final clinical summary across both ROIs.",
      usage: { inputTokens: 110, outputTokens: 25, totalTokens: 135 },
    })

    const multiReceipt = await runtime.submitTurn(session.sessionId, {
      message: "Inspect both ROIs",
      maxToolRounds: 4,
    })

    expect(multiReceipt.status).toBe("completed")
    expect(multiReceipt.assistantText).toBe("Final clinical summary across both ROIs.")
    expect(multiReceipt.toolReceiptIds).toHaveLength(2)
    expect(multiReceipt.usage.totalTokens).toBe(300)
    expect(recordedRequests).toEqual([
      { roundCount: 0, toolResultCount: 0, preamble: undefined },
      { roundCount: 1, toolResultCount: 1, preamble: "Let me inspect ROI 1 first." },
      { roundCount: 2, toolResultCount: 1, preamble: "Let me inspect ROI 1 first." },
    ])

    // 2. Batch with [approvalTool, readTool]: MUST pause on approvalTool, skip readTool, and fire ZERO follow-up LLM calls!
    const callsBeforeApproval = driver.callCount
    let secondToolExecuted = false
    const origGetTool = harness.tools.getTool.bind(harness.tools)
    harness.tools.getTool = async (name, scope) => {
      const tool = await origGetTool(name, scope)
      if (tool && name === harness.readToolCall.name) {
        return {
          ...tool,
          execute: async (args, ctx) => {
            secondToolExecuted = true
            return tool.execute(args, ctx)
          },
        }
      }
      return tool
    }

    driver.enqueueResponse({
      assistantText: "Requesting approval before reading.",
      toolCalls: [
        {
          callId: "ap-1",
          name: harness.approvalToolCall.name,
          arguments: harness.approvalToolCall.arguments,
          idempotencyKey: "k-ap-1",
        },
        {
          callId: "ap-2",
          name: harness.readToolCall.name,
          arguments: { roiIjk: [0, 0, 0, 2, 2, 2] },
          idempotencyKey: "k-ap-2",
        },
      ],
    })

    const paused = await runtime.submitTurn(session.sessionId, {
      message: "Apply edit then read",
      maxToolRounds: 4,
    })
    expect(paused.status).toBe("awaiting_tool_approval")
    expect(paused.pendingApprovalId).toBeTruthy()
    expect(secondToolExecuted).toBe(false)
    expect(driver.callCount).toBe(callsBeforeApproval + 1)
  })

  it("A3 R2: caps tool execution rounds strictly at maxToolRounds and aborts multi-tool batch immediately when signal aborts during Tool 1", async () => {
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

    // Strict maxToolRounds=2: even if the 3rd LLM response still proposes tools, MUST execute at most 2 tool rounds + 1 synthesis call (3 total LLM calls).
    for (let i = 1; i <= 3; i += 1) {
      driver.enqueueResponse({
        assistantText: `Round ${i} text`,
        toolCalls: [
          {
            callId: `cap-${i}`,
            name: harness.readToolCall.name,
            arguments: { roiIjk: [i, 0, 0, i + 2, 2, 2] },
            idempotencyKey: `k-cap-${i}`,
          },
        ],
      })
    }
    const callsBeforeCap = driver.callCount
    const capReceipt = await runtime.submitTurn(session.sessionId, {
      message: "Run capped rounds",
      maxToolRounds: 2,
    })
    expect(capReceipt.status).toBe("completed")
    expect(capReceipt.toolReceiptIds).toHaveLength(2)
    expect(driver.callCount).toBe(callsBeforeCap + 3)

    // Aborting signal during Tool 1 of a 2-tool batch MUST halt BEFORE Tool 2 executes!
    const ac = new AbortController()
    let executedCalls: string[] = []
    const origGetTool = harness.tools.getTool.bind(harness.tools)
    harness.tools.getTool = async (name, scope) => {
      const tool = await origGetTool(name, scope)
      if (!tool) return null
      return {
        ...tool,
        execute: async (args, ctx) => {
          executedCalls.push(ctx.toolCallId)
          if (ctx.toolCallId === "abort-t1") {
            ac.abort(new Error("User cancelled"))
          }
          return tool.execute(args, ctx)
        },
      }
    }

    driver.enqueueResponse({
      assistantText: "",
      toolCalls: [
        {
          callId: "abort-t1",
          name: harness.readToolCall.name,
          arguments: { roiIjk: [0, 0, 0, 1, 1, 1] },
          idempotencyKey: "k-abort-1",
        },
        {
          callId: "abort-t2",
          name: harness.readToolCall.name,
          arguments: { roiIjk: [1, 1, 1, 2, 2, 2] },
          idempotencyKey: "k-abort-2",
        },
      ],
    })
    const callsBeforeAbort = driver.callCount
    await expect(
      runtime.submitTurn(session.sessionId, {
        message: "Abort mid-batch",
        maxToolRounds: 4,
        signal: ac.signal,
      }),
    ).rejects.toThrow(/User cancelled|aborted/i)
    expect(executedCalls).toEqual(["abort-t1"])
    expect(driver.callCount).toBe(callsBeforeAbort + 1)
  })
})
