import {
  AgentRuntimeError,
  type AgentSessionEvent,
  type ContextCompactionSnapshot,
  type DurableSessionRecord,
  type EgressAuthorizationPolicy,
  type ModelSourceKind,
  type ThinkingLevel,
  type ToolExecutionReceipt,
  type TurnContentPart,
} from "./contracts.js"
import { MockModelDriver } from "./mock-driver.js"
import {
  ModelCatalogService,
  type ModelRegistrationInput,
} from "./model-catalog.js"
import type {
  CreateSessionRequest,
  HostIdentityPort,
  HostRebindGrant,
  HostStoragePort,
  HostToolRegistryPort,
  ListEventsSinceResult,
} from "./ports.js"
import { AgentSessionRuntime } from "./session-runtime.js"

export interface InMemoryHostStorageOptions {
  /**
   * Optional event ring-buffer cap to simulate event retention pruning
   * and deterministically test SSE gap resync (`resyncRequired: true`).
   */
  maxRetainedEvents?: number
}

/**
 * Reference in-memory `HostStoragePort` for contract testing and simulated
 * process-restart recovery (a second `AgentSessionRuntime` attached to the
 * same storage instance recovers full durable state).
 */
export class InMemoryHostStorage implements HostStoragePort {
  readonly #sessions = new Map<string, DurableSessionRecord>()
  readonly #events = new Map<string, AgentSessionEvent[]>()
  readonly #compactions = new Map<string, ContextCompactionSnapshot[]>()
  readonly #receipts = new Map<string, ToolExecutionReceipt[]>()
  readonly #receiptByIdempotencyKey = new Map<string, ToolExecutionReceipt>()
  #maxRetainedEvents: number | null

  constructor(options: InMemoryHostStorageOptions = {}) {
    this.#maxRetainedEvents = options.maxRetainedEvents ?? null
  }

  setMaxRetainedEvents(limit: number | null): void {
    this.#maxRetainedEvents = limit
    if (limit !== null) {
      for (const [sessionId, list] of this.#events.entries()) {
        if (list.length > limit) {
          this.#events.set(sessionId, list.slice(list.length - limit))
        }
      }
    }
  }

  pruneEventsBefore(sessionId: string, minRetainedSequence: number): void {
    const list = this.#events.get(sessionId) ?? []
    this.#events.set(
      sessionId,
      list.filter((ev) => ev.sequence >= minRetainedSequence),
    )
  }

  async saveSession(session: DurableSessionRecord): Promise<void> {
    this.#sessions.set(session.sessionId, JSON.parse(JSON.stringify(session)))
  }

  async loadSession(sessionId: string): Promise<DurableSessionRecord | null> {
    const found = this.#sessions.get(sessionId)
    return found ? JSON.parse(JSON.stringify(found)) : null
  }

  async appendEvent(
    sessionId: string,
    event: AgentSessionEvent,
  ): Promise<void> {
    const list = this.#events.get(sessionId) ?? []
    list.push(JSON.parse(JSON.stringify(event)))
    if (
      this.#maxRetainedEvents !== null &&
      list.length > this.#maxRetainedEvents
    ) {
      this.#events.set(
        sessionId,
        list.slice(list.length - this.#maxRetainedEvents),
      )
    } else {
      this.#events.set(sessionId, list)
    }
  }

  async listEventsSince(
    sessionId: string,
    afterSequence: number,
  ): Promise<ListEventsSinceResult> {
    const list = this.#events.get(sessionId) ?? []
    const oldestRetainedSequence =
      list.length > 0 ? list[0]!.sequence : null
    const events = list
      .filter((ev) => ev.sequence > afterSequence)
      .map((ev) => JSON.parse(JSON.stringify(ev)) as AgentSessionEvent)
    return { events, oldestRetainedSequence }
  }

  async saveCompactionSnapshot(
    snapshot: ContextCompactionSnapshot,
  ): Promise<void> {
    const list = this.#compactions.get(snapshot.sessionId) ?? []
    list.push(JSON.parse(JSON.stringify(snapshot)))
    this.#compactions.set(snapshot.sessionId, list)
  }

  async listCompactionSnapshots(
    sessionId: string,
  ): Promise<ContextCompactionSnapshot[]> {
    const list = this.#compactions.get(sessionId) ?? []
    return list.map(
      (item) => JSON.parse(JSON.stringify(item)) as ContextCompactionSnapshot,
    )
  }

  async saveToolReceipt(receipt: ToolExecutionReceipt): Promise<void> {
    const list = this.#receipts.get(receipt.sessionId) ?? []
    list.push(JSON.parse(JSON.stringify(receipt)))
    this.#receipts.set(receipt.sessionId, list)
    this.#receiptByIdempotencyKey.set(
      `${receipt.sessionId}::${receipt.idempotencyKey}`,
      JSON.parse(JSON.stringify(receipt)),
    )
  }

  async findToolReceiptByIdempotencyKey(
    sessionId: string,
    idempotencyKey: string,
  ): Promise<ToolExecutionReceipt | null> {
    const found = this.#receiptByIdempotencyKey.get(
      `${sessionId}::${idempotencyKey}`,
    )
    return found ? JSON.parse(JSON.stringify(found)) : null
  }

  async listToolReceipts(sessionId: string): Promise<ToolExecutionReceipt[]> {
    const list = this.#receipts.get(sessionId) ?? []
    return list.map(
      (item) => JSON.parse(JSON.stringify(item)) as ToolExecutionReceipt,
    )
  }
}

export interface DualHostContractHarness {
  hostName: string
  hostKind: "studio-medical" | "clinmesh-clinical" | string
  storage: InMemoryHostStorage
  identity: HostIdentityPort
  tools: HostToolRegistryPort
  egressPolicy: EgressAuthorizationPolicy
  catalogInputs: {
    serverConfigModels: readonly ModelRegistrationInput[]
    userConfigModels: readonly ModelRegistrationInput[]
    approvedLocalCliModels: readonly ModelRegistrationInput[]
    approvedLocalCliProviderIds: readonly string[]
    explicitMockModels: readonly ModelRegistrationInput[]
  }
  models: {
    highVisionToolModel: { providerId: string; modelId: string }
    lowThinkingModel: { providerId: string; modelId: string }
    textOnlyNoReasoningModel: { providerId: string; modelId: string }
    externalCloudModel: { providerId: string; modelId: string }
    explicitMockModel: { providerId: string; modelId: string }
  }
  createInitialSessionRequest: () => CreateSessionRequest
  sampleImagePart: TurnContentPart & { type: "image" }
  readToolCall: {
    name: string
    arguments: Record<string, unknown>
    idempotencyKey: string
  }
  approvalToolCall: {
    name: string
    arguments: Record<string, unknown>
    idempotencyKey: string
  }
  operatorId: string
  expireAuthorization: () => void
  createFreshRebindGrant: () => HostRebindGrant
  getApprovalToolExecutionCount: () => number
  getReadToolExecutionCount: () => number
}

export interface DualHostContractFixture {
  hostName: string
  createHarness: () => DualHostContractHarness
}

export interface DualHostContractReport {
  hostName: string
  hostKind: string
  sessionId: string
  catalog: {
    discoveredSources: ModelSourceKind[]
    totalModelsWithExplicitMock: number
    mockBlockedWithoutOptIn: boolean
  }
  egress: {
    cloudBlockedErrorCode: string
    driverCallsDuringCloudBlock: number
  }
  modelSwitchingAndFallback: {
    initialSubmittedThinking: ThinkingLevel
    afterLowSwitchRequested: ThinkingLevel
    afterLowSwitchSubmitted: ThinkingLevel
    afterLowSwitchFallbackApplied: boolean
    afterOffSwitchSubmitted: ThinkingLevel
    afterOffSwitchFallbackApplied: boolean
    imageBlockedOnTextOnlyErrorCode: string
    textOnlyTurnSupportsImages: boolean
    textOnlyTurnSupportsTools: boolean
  }
  compaction: {
    snapshotId: string
    compactedTurnCount: number
    reclaimedTokens: number
    pinnedRevisionsPreserved: Record<string, string>
    preservedToolReceiptCount: number
  }
  sseResume: {
    normalResumeEventCount: number
    normalResumeStrictlyMonotonic: boolean
    normalResumeZeroDuplicates: boolean
    gapResyncRequired: boolean
    gapSnapshotIncluded: boolean
    gapFirstFrameIsSnapshot: boolean
  }
  toolRecoveryAndRestart: {
    approvalRecordKind: string
    preRestartExecutionCount: number
    postRestartExecutionCount: number
    duplicateApprovalReplayed: boolean
    duplicateTurnReplayed: boolean
    finalExecutionCount: number
    externalReceiptId: string | null
  }
  scopeRebind: {
    expiredErrorCode: string
    sessionStatusWhileExpired: string
    preExpiryObservationsInvalidated: number
    statusAfterRebind: string
    epochBeforeRebind: string
    epochAfterRebind: string
    postRebindTurnSucceeded: boolean
  }
}

async function expectRuntimeErrorCode(
  fn: () => Promise<unknown>,
  expectedCode: string,
): Promise<AgentRuntimeError> {
  try {
    await fn()
  } catch (error) {
    if (error instanceof AgentRuntimeError && error.code === expectedCode) {
      return error
    }
    throw new Error(
      `Expected AgentRuntimeError(${expectedCode}), got ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
    )
  }
  throw new Error(`Expected AgentRuntimeError(${expectedCode}), but succeeded.`)
}

/**
 * Executes the complete MS-66 dual-host contract scenario against any host
 * fixture implementing `HostIdentityPort`, `HostStoragePort`, `HostToolRegistryPort`,
 * and host model/egress configuration.
 */
export async function executeDualHostContractScenario(
  fixture: DualHostContractFixture,
  sharedPrompt = "Review current authorized context, run read inspection, compact history, and propose one approval-gated action.",
): Promise<DualHostContractReport> {
  const harness = fixture.createHarness()

  // 1. Verify all 4 model sources & explicit mock opt-in enforcement
  const strictCatalog = new ModelCatalogService({
    serverConfigModels: harness.catalogInputs.serverConfigModels,
    userConfigModels: harness.catalogInputs.userConfigModels,
    approvedLocalCliModels: harness.catalogInputs.approvedLocalCliModels,
    approvedLocalCliProviderIds:
      harness.catalogInputs.approvedLocalCliProviderIds,
    allowExplicitMock: false,
    explicitMockModels: harness.catalogInputs.explicitMockModels,
  })
  let mockBlockedWithoutOptIn = false
  try {
    strictCatalog.resolveModel(harness.models.explicitMockModel)
  } catch (error) {
    if (
      error instanceof AgentRuntimeError &&
      error.code === "MOCK_NOT_EXPLICITLY_ENABLED"
    ) {
      mockBlockedWithoutOptIn = true
    } else {
      throw error
    }
  }
  if (!mockBlockedWithoutOptIn) {
    throw new Error(
      `${harness.hostName}: explicit_mock must fail closed when allowExplicitMock=false`,
    )
  }

  const catalog = new ModelCatalogService({
    serverConfigModels: harness.catalogInputs.serverConfigModels,
    userConfigModels: harness.catalogInputs.userConfigModels,
    approvedLocalCliModels: harness.catalogInputs.approvedLocalCliModels,
    approvedLocalCliProviderIds:
      harness.catalogInputs.approvedLocalCliProviderIds,
    allowExplicitMock: true,
    explicitMockModels: harness.catalogInputs.explicitMockModels,
  })
  const allModels = catalog.listModels()
  const discoveredSources = Array.from(
    new Set(allModels.map((entry) => entry.sourceKind)),
  ).sort() as ModelSourceKind[]

  const driver = new MockModelDriver()
  let clockMs = Date.parse("2026-12-16T12:00:00.000Z")
  const now = () => {
    clockMs += 1_000
    return new Date(clockMs)
  }

  const createRuntime = () =>
    new AgentSessionRuntime({
      identity: harness.identity,
      storage: harness.storage,
      tools: harness.tools,
      modelCatalog: catalog,
      driver,
      egressPolicy: harness.egressPolicy,
      now,
    })

  const runtime = createRuntime()
  const initialRequest = harness.createInitialSessionRequest()
  const session = await runtime.createSession({
    ...initialRequest,
    model: harness.models.highVisionToolModel,
    requestedThinkingLevel: "high",
  })
  const sessionId = session.sessionId

  // 2. Egress destination enforcement (external_cloud blocked before driver receives a single byte)
  await runtime.selectModel(sessionId, harness.models.externalCloudModel)
  const callsBeforeCloudBlock = driver.callCount
  const cloudErr = await expectRuntimeErrorCode(
    () =>
      runtime.submitTurn(sessionId, {
        message: sharedPrompt,
        parts: [harness.sampleImagePart],
      }),
    "EGRESS_DESTINATION_DENIED",
  )
  const driverCallsDuringCloudBlock = driver.callCount - callsBeforeCloudBlock

  // 3. Model switching, deterministic thinking-level fallback & capability recording
  await runtime.selectModel(sessionId, {
    ...harness.models.highVisionToolModel,
    requestedThinkingLevel: "high",
  })
  const turnHigh = await runtime.submitTurn(sessionId, {
    message: `${sharedPrompt} [step:high-vision]`,
    parts: [harness.sampleImagePart],
  })

  // Switch high -> low-max model
  await runtime.selectModel(sessionId, harness.models.lowThinkingModel)
  const turnLow = await runtime.submitTurn(sessionId, {
    message: `${sharedPrompt} [step:low-fallback]`,
  })

  // Switch high -> text-only, reasoning-disabled, tools-disabled model
  await runtime.selectModel(sessionId, harness.models.textOnlyNoReasoningModel)
  const callsBeforeImageBlock = driver.callCount
  const imageErr = await expectRuntimeErrorCode(
    () =>
      runtime.submitTurn(sessionId, {
        message: "Inspect attached image slice.",
        parts: [harness.sampleImagePart],
      }),
    "MODEL_IMAGE_UNSUPPORTED",
  )
  if (driver.callCount !== callsBeforeImageBlock) {
    throw new Error(
      `${harness.hostName}: driver must not be called when MODEL_IMAGE_UNSUPPORTED`,
    )
  }

  const turnTextOnly = await runtime.submitTurn(sessionId, {
    message: "Summarize prior text context without images or tools.",
  })

  // 4. Read/observation tool execution + in-flight context compaction
  await runtime.selectModel(sessionId, {
    ...harness.models.highVisionToolModel,
    requestedThinkingLevel: "high",
  })
  driver.enqueueResponse({
    assistantText: "",
    toolCalls: [
      {
        callId: "call-read-1",
        name: harness.readToolCall.name,
        arguments: harness.readToolCall.arguments,
        idempotencyKey: harness.readToolCall.idempotencyKey,
      },
    ],
  })
  driver.enqueueResponse({
    assistantText: "Read observation recorded against pinned revisions.",
  })
  await runtime.submitTurn(sessionId, {
    message: "Collect grounded observation from host tools.",
  })

  const stateBeforeDisconnect = await runtime.getSession(sessionId)
  const lastSeenSeqBeforeCompact = stateBeforeDisconnect.sequence

  const compaction = await runtime.compactSession(sessionId, {
    trigger: "manual",
    keepRecentMessages: 2,
    instructions: "Preserve pinned revisions and tool receipts.",
  })

  // 5. SSE disconnect & monotonic resume + gap snapshot resync
  const normalResume = await runtime.resumeFromSequence(
    sessionId,
    lastSeenSeqBeforeCompact,
  )
  const seqs = normalResume.events.map((ev) => ev.sequence)
  const normalResumeStrictlyMonotonic = seqs.every(
    (seq, idx) =>
      seq > lastSeenSeqBeforeCompact && (idx === 0 || seq > seqs[idx - 1]!),
  )
  const normalResumeZeroDuplicates = new Set(seqs).size === seqs.length

  // 6. Tool approval wait + simulated host process restart + idempotent replay
  driver.enqueueResponse({
    assistantText: "Proposing approval-gated host tool execution.",
    toolCalls: [
      {
        callId: "call-approval-1",
        name: harness.approvalToolCall.name,
        arguments: harness.approvalToolCall.arguments,
        idempotencyKey: harness.approvalToolCall.idempotencyKey,
      },
    ],
  })
  const pausedTurn = await runtime.submitTurn(sessionId, {
    message: "Execute approval-gated domain action.",
  })
  if (
    pausedTurn.status !== "awaiting_tool_approval" ||
    !pausedTurn.pendingApprovalId
  ) {
    throw new Error(
      `${harness.hostName}: expected awaiting_tool_approval with pendingApprovalId`,
    )
  }
  const approvalId = pausedTurn.pendingApprovalId
  const preRestartSession = await runtime.getSession(sessionId)
  const pendingApproval = preRestartSession.pendingApprovals.find(
    (item) => item.approvalId === approvalId,
  )
  if (!pendingApproval) {
    throw new Error(`${harness.hostName}: pending approval missing from storage`)
  }
  const preRestartExecutionCount = harness.getApprovalToolExecutionCount()

  // Simulate full host process restart by creating a brand-new runtime on the same HostStoragePort!
  const restartedRuntime = createRuntime()
  const resolvedFirst = await restartedRuntime.resolveToolApproval(
    sessionId,
    approvalId,
    {
      decision: "allow",
      decidedBy: harness.operatorId,
      reason: "Operator approved single tool execution.",
    },
  )
  const postRestartExecutionCount = harness.getApprovalToolExecutionCount()

  // Duplicate delivery 1: re-submitting approval decision must replay without re-executing tool
  const resolvedDuplicate = await restartedRuntime.resolveToolApproval(
    sessionId,
    approvalId,
    {
      decision: "allow",
      decidedBy: harness.operatorId,
      reason: "Duplicate approval delivery after network retry.",
    },
  )

  // Duplicate delivery 2: re-proposing the exact same tool call + idempotencyKey must replay receipt
  driver.enqueueResponse({
    assistantText: "Replayed tool call safely.",
    toolCalls: [
      {
        callId: "call-approval-1-retry",
        name: harness.approvalToolCall.name,
        arguments: harness.approvalToolCall.arguments,
        idempotencyKey: harness.approvalToolCall.idempotencyKey,
      },
    ],
  })
  const replayTurn = await restartedRuntime.submitTurn(sessionId, {
    message: "Retry previous tool action after client timeout.",
  })
  const finalExecutionCount = harness.getApprovalToolExecutionCount()

  // Test SSE gap resync by pruning earlier events from retention buffer
  const latestBeforeGap = await restartedRuntime.getSession(sessionId)
  harness.storage.pruneEventsBefore(
    sessionId,
    Math.max(2, latestBeforeGap.sequence - 2),
  )
  const gapResume = await restartedRuntime.resumeFromSequence(sessionId, 1)

  // 7. Expired authorization -> awaiting_rebind -> stale observation invalidation -> fresh rebind recovery
  const epochBeforeRebind = (await restartedRuntime.getSession(sessionId))
    .scope.authorizationEpoch
  harness.expireAuthorization()
  const expiredErr = await expectRuntimeErrorCode(
    () =>
      restartedRuntime.submitTurn(sessionId, {
        message: "Attempt turn after authorization expired.",
      }),
    "SESSION_AWAITING_REBIND",
  )
  const expiredSession = await restartedRuntime.getSession(sessionId)
  const preExpiryObservationsInvalidated = expiredSession.observations.filter(
    (obs) => !obs.valid,
  ).length

  const reboundSession = await restartedRuntime.rebindScope(
    sessionId,
    harness.createFreshRebindGrant(),
  )
  const postRebindTurn = await restartedRuntime.submitTurn(sessionId, {
    message: "Continue workflow after fresh scope rebind.",
  })

  return {
    hostName: harness.hostName,
    hostKind: harness.hostKind,
    sessionId,
    catalog: {
      discoveredSources,
      totalModelsWithExplicitMock: allModels.length,
      mockBlockedWithoutOptIn,
    },
    egress: {
      cloudBlockedErrorCode: cloudErr.code,
      driverCallsDuringCloudBlock,
    },
    modelSwitchingAndFallback: {
      initialSubmittedThinking: turnHigh.submittedThinkingLevel,
      afterLowSwitchRequested: turnLow.requestedThinkingLevel,
      afterLowSwitchSubmitted: turnLow.submittedThinkingLevel,
      afterLowSwitchFallbackApplied: turnLow.fallbackApplied,
      afterOffSwitchSubmitted: turnTextOnly.submittedThinkingLevel,
      afterOffSwitchFallbackApplied: turnTextOnly.fallbackApplied,
      imageBlockedOnTextOnlyErrorCode: imageErr.code,
      textOnlyTurnSupportsImages: turnTextOnly.supportsImages,
      textOnlyTurnSupportsTools: turnTextOnly.supportsTools,
    },
    compaction: {
      snapshotId: compaction.snapshotId,
      compactedTurnCount: compaction.compactedTurnCount,
      reclaimedTokens: compaction.reclaimedTokens,
      pinnedRevisionsPreserved: compaction.pinnedRevisions,
      preservedToolReceiptCount: compaction.preservedToolReceiptIds.length,
    },
    sseResume: {
      normalResumeEventCount: normalResume.events.length,
      normalResumeStrictlyMonotonic,
      normalResumeZeroDuplicates,
      gapResyncRequired: gapResume.resyncRequired,
      gapSnapshotIncluded: gapResume.snapshot !== undefined,
      gapFirstFrameIsSnapshot:
        gapResume.sseFrames[0]?.includes("event: session.snapshot") ?? false,
    },
    toolRecoveryAndRestart: {
      approvalRecordKind: pendingApproval.approvalRecordKind,
      preRestartExecutionCount,
      postRestartExecutionCount,
      duplicateApprovalReplayed: resolvedDuplicate.replayed,
      duplicateTurnReplayed:
        replayTurn.toolReceiptIds.includes(resolvedFirst.receipt.receiptId) &&
        finalExecutionCount === 1,
      finalExecutionCount,
      externalReceiptId: resolvedFirst.receipt.externalReceiptId ?? null,
    },
    scopeRebind: {
      expiredErrorCode: expiredErr.code,
      sessionStatusWhileExpired: expiredSession.status,
      preExpiryObservationsInvalidated,
      statusAfterRebind: reboundSession.status,
      epochBeforeRebind,
      epochAfterRebind: reboundSession.scope.authorizationEpoch,
      postRebindTurnSucceeded: postRebindTurn.status === "completed",
    },
  }
}
