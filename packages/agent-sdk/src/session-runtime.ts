import {
  AgentRuntimeError,
  durableSessionRecordSchema,
  type AgentSessionEvent,
  type AgentSessionEventType,
  type ContextCompactionSnapshot,
  type DurableSessionRecord,
  type EgressAuthorizationPolicy,
  type HostScopeRefreshResult,
  type ModelSelectionState,
  type SessionObservationRecord,
  type SessionStatus,
  type ThinkingLevel,
  type ThinkingMode,
  type ToolApprovalRecord,
  type ToolExecutionReceipt,
  type TurnContentPart,
  type TurnReceipt,
} from "./contracts.js"
import {
  canonicalJson,
  digestCanonicalJson,
  estimateTextTokens,
  redactSecrets,
} from "./digest.js"
import {
  evaluateEgressPolicy,
  resolveThinkingLevelFallback,
  type ModelCatalogService,
} from "./model-catalog.js"
import type {
  AgentRuntimeAdapter,
  CreateSessionRequest,
  HostIdentityPort,
  HostRebindGrant,
  HostStoragePort,
  HostToolRegistryPort,
  ModelInferenceDriverPort,
  ModelToolCallProposal,
  ModelToolRound,
  ModelTurnRequest,
  ModelTurnResponse,
  ModelTurnStreamEvent,
  SessionAccessAction,
  ToolDescriptor,
} from "./ports.js"

export interface AgentSessionRuntimeOptions {
  identity: HostIdentityPort
  storage: HostStoragePort
  tools: HostToolRegistryPort
  modelCatalog: ModelCatalogService
  driver: ModelInferenceDriverPort
  egressPolicy: EgressAuthorizationPolicy
  /**
   * Optional auto-compaction budget in estimated active-message tokens.
   * When active context meets or exceeds this threshold before a turn,
   * the runtime performs in-flight compaction automatically.
   */
  compactionBudgetTokens?: number
  /**
   * When true, all session methods fail closed with `SESSION_ACCESS_DENIED`
   * if caller `actorId` / `principalId` is omitted. Even when false, any
   * provided `actorId`/`principalId` (and `decidedBy` on approvals) is strictly
   * authorized against `session.scope.principalId` or `identity.authorizeSessionAccess`.
   */
  requireCallerActor?: boolean
  now?: () => Date
  idGenerator?: (prefix: string) => string
}

export interface SessionActorOptions {
  actorId?: string
  principalId?: string
}

export interface SubmitTurnInput extends SessionActorOptions {
  message?: string
  parts?: readonly TurnContentPart[]
  requireTools?: boolean
  turnId?: string
  maxToolRounds?: number
  signal?: AbortSignal
  onStreamEvent?: (event: ModelTurnStreamEvent) => void
}

export interface SelectModelInput extends SessionActorOptions {
  providerId: string
  modelId: string
  requestedThinkingLevel?: ThinkingLevel
  thinkingMode?: ThinkingMode
}

export interface CompactSessionOptions extends SessionActorOptions {
  trigger?: "manual" | "auto_budget"
  keepRecentMessages?: number
  instructions?: string
}

export interface ResolveToolApprovalInput extends SessionActorOptions {
  decision: "allow" | "deny"
  decidedBy: string
  reason?: string
}

export interface ResolveToolApprovalResult {
  approval: ToolApprovalRecord
  receipt: ToolExecutionReceipt
  replayed: boolean
}

export interface SseResumeResult {
  sessionId: string
  lastSeenSequence: number
  currentSequence: number
  resyncRequired: boolean
  snapshot?: DurableSessionRecord
  events: AgentSessionEvent[]
  sseFrames: string[]
}

export function formatSseFrame(event: AgentSessionEvent): string {
  return `id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

function defaultIdGenerator(): (prefix: string) => string {
  let counter = 0
  return (prefix: string) => {
    counter += 1
    const randomPart =
      typeof globalThis.crypto?.randomUUID === "function"
        ? globalThis.crypto.randomUUID().slice(0, 8)
        : String(Date.now().toString(36))
    return `${prefix}-${randomPart}-${counter}`
  }
}

function cloneSession(session: DurableSessionRecord): DurableSessionRecord {
  return durableSessionRecordSchema.parse(JSON.parse(JSON.stringify(session)))
}

function extractCallerActor(
  options?: SessionActorOptions,
): string | undefined {
  if (!options) return undefined
  if (options.actorId !== undefined) return options.actorId
  if (options.principalId !== undefined) return options.principalId
  return undefined
}

export class AgentSessionRuntime {
  readonly #identity: HostIdentityPort
  readonly #storage: HostStoragePort
  readonly #tools: HostToolRegistryPort
  readonly #modelCatalog: ModelCatalogService
  readonly #driver: ModelInferenceDriverPort
  readonly #egressPolicy: EgressAuthorizationPolicy
  readonly #compactionBudgetTokens: number
  readonly #requireCallerActor: boolean
  readonly #now: () => Date
  readonly #nextId: (prefix: string) => string
  readonly #listeners = new Map<
    string,
    Set<(event: AgentSessionEvent) => void>
  >()
  readonly #sessionLocks = new Map<string, Promise<void>>()

  constructor(options: AgentSessionRuntimeOptions) {
    this.#identity = options.identity
    this.#storage = options.storage
    this.#tools = options.tools
    this.#modelCatalog = options.modelCatalog
    this.#driver = options.driver
    this.#egressPolicy = options.egressPolicy
    this.#compactionBudgetTokens = options.compactionBudgetTokens ?? 64_000
    this.#requireCallerActor = options.requireCallerActor ?? false
    this.#now = options.now ?? (() => new Date())
    this.#nextId = options.idGenerator ?? defaultIdGenerator()
  }

  #nowIso(): string {
    return this.#now().toISOString()
  }

  /**
   * Serializes mutating operations per sessionId so concurrent approvals,
   * turns, compactions, rebinds, and reconnects cannot double-execute tools
   * or interleave duplicate event sequence numbers.
   */
  async #withSessionLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.#sessionLocks.get(sessionId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.#sessionLocks.set(sessionId, tail)
    await previous
    try {
      return await fn()
    } finally {
      release()
      if (this.#sessionLocks.get(sessionId) === tail) {
        this.#sessionLocks.delete(sessionId)
      }
    }
  }

  async #requireSession(sessionId: string): Promise<DurableSessionRecord> {
    const loaded = await this.#storage.loadSession(sessionId)
    if (!loaded) {
      throw new AgentRuntimeError(
        "SESSION_NOT_FOUND",
        `Durable agent session "${sessionId}" was not found.`,
        { sessionId },
      )
    }
    return cloneSession(loaded)
  }

  async #authorizeSessionAccess(
    session: DurableSessionRecord,
    action: SessionAccessAction,
    callerActorId: string | undefined,
  ): Promise<void> {
    if (callerActorId === undefined) {
      if (this.#requireCallerActor) {
        throw new AgentRuntimeError(
          "SESSION_ACCESS_DENIED",
          `Caller actorId is required to perform "${action}" on session "${session.sessionId}".`,
          { sessionId: session.sessionId, action },
        )
      }
      return
    }

    const normalizedActor = callerActorId.trim()
    if (normalizedActor.length === 0) {
      throw new AgentRuntimeError(
        "SESSION_ACCESS_DENIED",
        `Empty actorId is not authorized to perform "${action}" on session "${session.sessionId}".`,
        { sessionId: session.sessionId, action },
      )
    }

    if (this.#identity.authorizeSessionAccess) {
      const decision = await this.#identity.authorizeSessionAccess({
        session: cloneSession(session),
        actorId: normalizedActor,
        action,
      })
      if (!decision.allowed) {
        throw new AgentRuntimeError(
          "SESSION_ACCESS_DENIED",
          `Actor "${normalizedActor}" is not authorized to perform "${action}" on session "${session.sessionId}".`,
          {
            sessionId: session.sessionId,
            action,
            actorId: normalizedActor,
            ownerPrincipalId: session.scope.principalId,
            reason: decision.reason ?? "host_policy_denied",
          },
        )
      }
      return
    }

    if (normalizedActor !== session.scope.principalId) {
      throw new AgentRuntimeError(
        "SESSION_ACCESS_DENIED",
        `Actor "${normalizedActor}" cannot perform "${action}" on session "${session.sessionId}" owned by "${session.scope.principalId}".`,
        {
          sessionId: session.sessionId,
          action,
          actorId: normalizedActor,
          ownerPrincipalId: session.scope.principalId,
        },
      )
    }
  }

  async #emitEvent(
    session: DurableSessionRecord,
    type: AgentSessionEventType,
    payload: Record<string, unknown>,
  ): Promise<AgentSessionEvent> {
    const nextSeq = session.sequence + 1
    const timestamp = this.#nowIso()
    const event: AgentSessionEvent = {
      sessionId: session.sessionId,
      sequence: nextSeq,
      timestamp,
      type,
      payload,
    }
    session.sequence = nextSeq
    session.updatedAt = timestamp
    await this.#storage.appendEvent(session.sessionId, event)

    const sessionListeners = this.#listeners.get(session.sessionId)
    if (sessionListeners) {
      for (const listener of sessionListeners) {
        listener(event)
      }
    }
    return event
  }

  #invalidateObservations(
    session: DurableSessionRecord,
    reason: string,
    predicate: (obs: SessionObservationRecord) => boolean,
  ): number {
    let invalidated = 0
    for (const obs of session.observations) {
      if (obs.valid && predicate(obs)) {
        obs.valid = false
        obs.invalidatedReason = reason
        invalidated += 1
      }
    }
    return invalidated
  }

  async #refreshAndCheckScope(
    session: DurableSessionRecord,
    trigger: string,
  ): Promise<
    | { ok: true; refresh: HostScopeRefreshResult }
    | { ok: false; refresh: HostScopeRefreshResult }
  > {
    const refresh = await this.#identity.refreshScope(session)
    if (refresh.status === "expired" || refresh.status === "revoked") {
      const reason =
        refresh.staleObservationReason ?? `authorization_${refresh.status}`
      const invalidatedCount = this.#invalidateObservations(
        session,
        reason,
        () => true,
      )
      session.staleObservationsInvalidatedBeforeEpoch =
        session.scope.authorizationEpoch
      session.scopeStatus = refresh.status
      session.status = "awaiting_rebind"
      await this.#emitEvent(session, "scope.rebind_required", {
        trigger,
        scopeStatus: refresh.status,
        previousEpoch: session.scope.authorizationEpoch,
        reason,
        invalidatedObservationCount: invalidatedCount,
      })
      await this.#storage.saveSession(session)
      return { ok: false, refresh }
    }

    const epochChanged =
      refresh.scope.authorizationEpoch !== session.scope.authorizationEpoch
    const revisionsChanged =
      digestCanonicalJson(refresh.scope.pinnedRevisions) !==
      digestCanonicalJson(session.scope.pinnedRevisions)

    if (epochChanged || revisionsChanged || session.scopeStatus !== "active") {
      const reason =
        refresh.staleObservationReason ??
        (revisionsChanged
          ? "pinned_revisions_changed"
          : "authorization_epoch_changed")
      const invalidatedCount = this.#invalidateObservations(
        session,
        reason,
        (obs) =>
          obs.authorizationEpoch !== refresh.scope.authorizationEpoch ||
          digestCanonicalJson(obs.pinnedRevisions) !==
            digestCanonicalJson(refresh.scope.pinnedRevisions),
      )
      if (epochChanged) {
        session.staleObservationsInvalidatedBeforeEpoch =
          refresh.scope.authorizationEpoch
      }
      session.scope = refresh.scope
      session.scopeStatus = "active"
      await this.#emitEvent(session, "scope.refreshed", {
        trigger,
        authorizationEpoch: refresh.scope.authorizationEpoch,
        pinnedRevisions: refresh.scope.pinnedRevisions,
        epochChanged,
        revisionsChanged,
        invalidatedObservationCount: invalidatedCount,
      })
      await this.#storage.saveSession(session)
    }

    return { ok: true, refresh }
  }

  async createSession(
    request: CreateSessionRequest,
  ): Promise<DurableSessionRecord> {
    const scope = await this.#identity.resolveInitialScope(request)
    const model = request.model
      ? this.#modelCatalog.resolveModel(request.model)
      : this.#modelCatalog.resolveDefaultModel()

    const requestedThinkingLevel =
      request.requestedThinkingLevel ?? model.defaultThinkingLevel
    const fallback = resolveThinkingLevelFallback(requestedThinkingLevel, model)
    const thinkingMode: ThinkingMode = request.thinkingMode ?? "auto"
    const now = this.#nowIso()
    const sessionId = request.sessionId ?? this.#nextId("sess")

    const modelSelection: ModelSelectionState = {
      providerId: model.providerId,
      modelId: model.modelId,
      sourceKind: model.sourceKind,
      destinationClass: model.destinationClass,
      requestedThinkingLevel: fallback.requestedThinkingLevel,
      submittedThinkingLevel: fallback.submittedThinkingLevel,
      fallbackApplied: fallback.fallbackApplied,
      fallbackReason: fallback.reason,
      thinkingMode,
      supportsImages: model.supportsImages,
      supportsTools: model.supportsTools,
    }

    const session: DurableSessionRecord = {
      sessionId,
      title: request.title ?? "Agent Session",
      status: "idle",
      sequence: 0,
      createdAt: now,
      updatedAt: now,
      scope,
      scopeStatus: "active",
      modelSelection,
      activeMessages: [],
      latestCompactionSnapshotId: null,
      latestCompactionSummary: null,
      compactionCount: 0,
      turnReceipts: [],
      pendingApprovals: [],
      observations: [],
      staleObservationsInvalidatedBeforeEpoch: null,
    }

    await this.#storage.saveSession(session)
    await this.#emitEvent(session, "session.created", {
      workspaceId: scope.workspaceId,
      principalId: scope.principalId,
      authorizationEpoch: scope.authorizationEpoch,
      pinnedRevisions: scope.pinnedRevisions,
      modelSelection,
    })
    await this.#storage.saveSession(session)
    return cloneSession(session)
  }

  async getSession(
    sessionId: string,
    options?: SessionActorOptions,
  ): Promise<DurableSessionRecord> {
    const session = await this.#requireSession(sessionId)
    await this.#authorizeSessionAccess(
      session,
      "read",
      extractCallerActor(options),
    )
    return session
  }

  async selectModel(
    sessionId: string,
    input: SelectModelInput,
  ): Promise<ModelSelectionState> {
    return this.#withSessionLock(sessionId, async () => {
      const session = await this.#requireSession(sessionId)
      await this.#authorizeSessionAccess(
        session,
        "select_model",
        extractCallerActor(input),
      )

      const model = this.#modelCatalog.resolveModel({
        providerId: input.providerId,
        modelId: input.modelId,
      })

      const requestedThinkingLevel =
        input.requestedThinkingLevel ??
        session.modelSelection.requestedThinkingLevel
      const fallback = resolveThinkingLevelFallback(
        requestedThinkingLevel,
        model,
      )
      const thinkingMode =
        input.thinkingMode ?? session.modelSelection.thinkingMode

      const nextSelection: ModelSelectionState = {
        providerId: model.providerId,
        modelId: model.modelId,
        sourceKind: model.sourceKind,
        destinationClass: model.destinationClass,
        requestedThinkingLevel: fallback.requestedThinkingLevel,
        submittedThinkingLevel: fallback.submittedThinkingLevel,
        fallbackApplied: fallback.fallbackApplied,
        fallbackReason: fallback.reason,
        thinkingMode,
        supportsImages: model.supportsImages,
        supportsTools: model.supportsTools,
      }

      session.modelSelection = nextSelection
      await this.#emitEvent(session, "model.selected", {
        modelSelection: nextSelection,
      })
      await this.#storage.saveSession(session)
      return { ...nextSelection }
    })
  }

  async #compactSessionUnlocked(
    sessionId: string,
    options: CompactSessionOptions = {},
    skipActorCheck = false,
  ): Promise<ContextCompactionSnapshot> {
    const session = await this.#requireSession(sessionId)
    if (!skipActorCheck) {
      await this.#authorizeSessionAccess(
        session,
        "compact",
        extractCallerActor(options),
      )
    }

    if (session.status === "awaiting_rebind") {
      throw new AgentRuntimeError(
        "SESSION_AWAITING_REBIND",
        `Session "${sessionId}" is awaiting explicit scope rebind before compaction.`,
        {
          sessionId,
          scopeStatus: session.scopeStatus,
          authorizationEpoch: session.scope.authorizationEpoch,
        },
      )
    }

    const scopeCheck = await this.#refreshAndCheckScope(session, "compaction")
    if (!scopeCheck.ok) {
      throw new AgentRuntimeError(
        "SESSION_AWAITING_REBIND",
        `Session "${sessionId}" requires scope rebind before compaction.`,
        {
          sessionId,
          scopeStatus: scopeCheck.refresh.status,
        },
      )
    }

    const priorStatus: SessionStatus = session.status
    session.status = "compacting"

    const keepRecent = Math.min(
      options.keepRecentMessages ?? 2,
      Math.max(0, session.activeMessages.length - 1),
    )
    const toCompact =
      keepRecent === 0
        ? [...session.activeMessages]
        : session.activeMessages.slice(
            0,
            session.activeMessages.length - keepRecent,
          )
    const kept =
      keepRecent === 0
        ? []
        : session.activeMessages.slice(
            session.activeMessages.length - keepRecent,
          )

    const receipts = await this.#storage.listToolReceipts(sessionId)
    const pendingApprovalIds = session.pendingApprovals
      .filter((item) => item.status === "pending")
      .map((item) => item.approvalId)

    const rawSummary = this.#driver.summarizeForCompaction
      ? await this.#driver.summarizeForCompaction({
          sessionId,
          scope: session.scope,
          messages: toCompact,
          preservedToolReceipts: receipts,
          instructions: options.instructions,
        })
      : `Compacted ${toCompact.length} messages in workspace ${session.scope.workspaceId} (epoch ${session.scope.authorizationEpoch}).`

    const summaryText = redactSecrets(rawSummary)
    const beforeTokens = toCompact.reduce(
      (sum, msg) => sum + msg.estimatedTokens,
      0,
    )
    const summaryTokens = estimateTextTokens(summaryText)
    const reclaimedTokens = Math.max(0, beforeTokens - summaryTokens)

    const snapshotId = this.#nextId("cmp")
    session.activeMessages = kept
    session.latestCompactionSnapshotId = snapshotId
    session.latestCompactionSummary = summaryText
    session.compactionCount += 1
    session.status = priorStatus === "compacting" ? "idle" : priorStatus

    const event = await this.#emitEvent(session, "context.compacted", {
      snapshotId,
      trigger: options.trigger ?? "manual",
      compactedTurnCount: toCompact.length,
      reclaimedTokens,
      summaryTokens,
      pinnedRevisions: { ...session.scope.pinnedRevisions },
      preservedToolReceiptIds: receipts.map((r) => r.receiptId),
      preservedPendingApprovalIds: pendingApprovalIds,
    })

    const snapshot: ContextCompactionSnapshot = {
      snapshotId,
      sessionId,
      sequence: event.sequence,
      trigger: options.trigger ?? "manual",
      createdAt: event.timestamp,
      compactedTurnCount: toCompact.length,
      reclaimedTokens,
      summaryTokens,
      summaryText,
      pinnedScope: { ...session.scope },
      pinnedRevisions: { ...session.scope.pinnedRevisions },
      preservedToolReceiptIds: receipts.map((r) => r.receiptId),
      preservedPendingApprovalIds: pendingApprovalIds,
    }

    await this.#storage.saveCompactionSnapshot(snapshot)
    await this.#storage.saveSession(session)
    return snapshot
  }

  async compactSession(
    sessionId: string,
    options: CompactSessionOptions = {},
  ): Promise<ContextCompactionSnapshot> {
    return this.#withSessionLock(sessionId, () =>
      this.#compactSessionUnlocked(sessionId, options),
    )
  }

  async submitTurn(
    sessionId: string,
    input: SubmitTurnInput,
  ): Promise<TurnReceipt> {
    return this.#withSessionLock(sessionId, async () => {
      let session = await this.#requireSession(sessionId)
      await this.#authorizeSessionAccess(
        session,
        "submit_turn",
        extractCallerActor(input),
      )

      if (session.status === "stopped") {
        throw new AgentRuntimeError(
          "SESSION_STOPPED",
          `Session "${sessionId}" is stopped and cannot accept new turns.`,
          { sessionId },
        )
      }

      if (session.status === "awaiting_rebind") {
        throw new AgentRuntimeError(
          "SESSION_AWAITING_REBIND",
          `Session "${sessionId}" is awaiting explicit scope rebind before executing turns.`,
          {
            sessionId,
            scopeStatus: session.scopeStatus,
            authorizationEpoch: session.scope.authorizationEpoch,
          },
        )
      }

      const scopeCheck = await this.#refreshAndCheckScope(
        session,
        "turn_submit",
      )
      if (!scopeCheck.ok) {
        throw new AgentRuntimeError(
          "SESSION_AWAITING_REBIND",
          `Session "${sessionId}" authorization is ${scopeCheck.refresh.status}; rebind required before executing turns.`,
          {
            sessionId,
            scopeStatus: scopeCheck.refresh.status,
          },
        )
      }

      const hasPendingApproval = session.pendingApprovals.some(
        (item) => item.status === "pending",
      )
      if (session.status === "awaiting_tool_approval" || hasPendingApproval) {
        throw new AgentRuntimeError(
          "SESSION_AWAITING_TOOL_APPROVAL",
          `Session "${sessionId}" is waiting for human tool execution approval.`,
          {
            sessionId,
            pendingApprovalIds: session.pendingApprovals
              .filter((item) => item.status === "pending")
              .map((item) => item.approvalId),
          },
        )
      }

      const activeTokens = session.activeMessages.reduce(
        (sum, msg) => sum + msg.estimatedTokens,
        0,
      )
      if (
        activeTokens >= this.#compactionBudgetTokens &&
        session.activeMessages.length > 1
      ) {
        await this.#compactSessionUnlocked(
          sessionId,
          { trigger: "auto_budget" },
          true,
        )
        session = await this.#requireSession(sessionId)
      }

      const model = this.#modelCatalog.resolveModel({
        providerId: session.modelSelection.providerId,
        modelId: session.modelSelection.modelId,
      })
      const fallback = resolveThinkingLevelFallback(
        session.modelSelection.requestedThinkingLevel,
        model,
      )
      session.modelSelection = {
        ...session.modelSelection,
        submittedThinkingLevel: fallback.submittedThinkingLevel,
        fallbackApplied: fallback.fallbackApplied,
        fallbackReason: fallback.reason,
        supportsImages: model.supportsImages,
        supportsTools: model.supportsTools,
        destinationClass: model.destinationClass,
        sourceKind: model.sourceKind,
      }

      const parts: TurnContentPart[] = []
      if (input.message !== undefined && input.message.length > 0) {
        parts.push({ type: "text", text: redactSecrets(input.message) })
      }
      if (input.parts !== undefined) {
        for (const part of input.parts) {
          if (part.type === "text") {
            parts.push({ type: "text", text: redactSecrets(part.text) })
          } else {
            parts.push({ ...part })
          }
        }
      }

      const hasImagePayload = parts.some((part) => part.type === "image")
      const hostTools = await this.#tools.listTools(session.scope)
      const toolDescriptors: ToolDescriptor[] = hostTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        sideEffectKind: tool.sideEffectKind,
        requiresHumanApproval: tool.requiresHumanApproval,
        idempotent: tool.idempotent,
        ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
        ...(tool.hostBoundFields !== undefined
          ? { hostBoundFields: [...tool.hostBoundFields] }
          : {}),
        ...(tool.units !== undefined ? { units: { ...tool.units } } : {}),
        ...(tool.coreOperationId !== undefined
          ? { coreOperationId: tool.coreOperationId }
          : {}),
        ...(tool.actionKind !== undefined
          ? { actionKind: tool.actionKind }
          : {}),
      }))

      const turnId = input.turnId ?? this.#nextId("turn")

      const recordTurnFailure = async (error: AgentRuntimeError) => {
        const hasOtherPending = session.pendingApprovals.some(
          (item) => item.status === "pending",
        )
        session.status = hasOtherPending ? "awaiting_tool_approval" : "idle"
        const failedEvent = await this.#emitEvent(session, "turn.failed", {
          turnId,
          errorCode: error.code,
          message: error.message,
          providerId: model.providerId,
          modelId: model.modelId,
          destinationClass: model.destinationClass,
          hadImagePayload: hasImagePayload,
        })
        const failedReceipt: TurnReceipt = {
          turnId,
          sessionId,
          sequence: failedEvent.sequence,
          providerId: model.providerId,
          modelId: model.modelId,
          sourceKind: model.sourceKind,
          destinationClass: model.destinationClass,
          requestedThinkingLevel: fallback.requestedThinkingLevel,
          submittedThinkingLevel: fallback.submittedThinkingLevel,
          fallbackApplied: fallback.fallbackApplied,
          fallbackReason: fallback.reason,
          thinkingMode: session.modelSelection.thinkingMode,
          supportsImages: model.supportsImages,
          supportsTools: model.supportsTools,
          hadImagePayload: hasImagePayload,
          status: "error",
          assistantText: "",
          toolReceiptIds: [],
          errorCode: error.code,
          warnings: [],
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          completedAt: failedEvent.timestamp,
        }
        session.turnReceipts.push(failedReceipt)
        await this.#storage.saveSession(session)
      }

      let warnings: string[] = []
      try {
        const evaluation = evaluateEgressPolicy({
          model,
          policy: this.#egressPolicy,
          hasImagePayload,
          hasTools: toolDescriptors.length > 0,
          requireTools: input.requireTools ?? false,
          explicitMockEnabled: this.#modelCatalog.explicitMockEnabled,
        })
        warnings = evaluation.warnings
      } catch (error) {
        if (error instanceof AgentRuntimeError) {
          await recordTurnFailure(error)
        }
        throw error
      }

      const userText = parts
        .map((part) =>
          part.type === "text"
            ? part.text
            : `[image:${part.mimeType}:${part.byteLength}B:${part.digest}]`,
        )
        .join("\n")

      session.status = "running"
      session.activeMessages.push({
        turnId,
        role: "user",
        contentText: userText,
        estimatedTokens: estimateTextTokens(userText),
        authorizationEpoch: session.scope.authorizationEpoch,
        createdAt: this.#nowIso(),
      })

      await this.#emitEvent(session, "turn.started", {
        turnId,
        providerId: model.providerId,
        modelId: model.modelId,
        sourceKind: model.sourceKind,
        destinationClass: model.destinationClass,
        requestedThinkingLevel: fallback.requestedThinkingLevel,
        submittedThinkingLevel: fallback.submittedThinkingLevel,
        fallbackApplied: fallback.fallbackApplied,
        supportsImages: model.supportsImages,
        supportsTools: model.supportsTools,
        hadImagePayload: hasImagePayload,
      })
      await this.#storage.saveSession(session)

      try {
        const effectiveTools = model.supportsTools ? toolDescriptors : []
        const callDriverTurn = async (
          turnRequest: ModelTurnRequest,
        ): Promise<{
          readonly response: ModelTurnResponse
          readonly streamedTextDelta: boolean
        }> => {
          if (typeof this.#driver.streamTurn === "function") {
            let streamedTextDelta = false
            let eventChain = Promise.resolve()
            let response: ModelTurnResponse
            try {
              response = await this.#driver.streamTurn(
                turnRequest,
                (evt) => {
                  input.onStreamEvent?.(evt)
                  if (evt.type === "text_delta" && evt.delta.length > 0) {
                    streamedTextDelta = true
                    const safeDelta = redactSecrets(evt.delta)
                    eventChain = eventChain.then(async () => {
                      await this.#emitEvent(session, "turn.text_delta", {
                        turnId,
                        text: safeDelta,
                      })
                    })
                  }
                },
                input.signal,
              )
            } finally {
              await eventChain.catch(() => {})
            }
            await eventChain
            return { response, streamedTextDelta }
          }
          const response = await this.#driver.invokeTurn(turnRequest)
          return { response, streamedTextDelta: false }
        }

        const initialCall = await callDriverTurn({
          sessionId,
          turnId,
          model,
          selection: { ...session.modelSelection },
          submittedThinkingLevel: fallback.submittedThinkingLevel,
          thinkingMode: session.modelSelection.thinkingMode,
          scope: { ...session.scope },
          compactionSummary: session.latestCompactionSummary,
          history: session.activeMessages,
          parts,
          tools: effectiveTools,
        })
        let currentResponse = initialCall.response
        let emittedFinalTextDelta = initialCall.streamedTextDelta

        const toolReceipts: ToolExecutionReceipt[] = []
        const completedRounds: ModelToolRound[] = []
        const multiRoundEnabled = input.maxToolRounds !== undefined
        const maxToolRounds = multiRoundEnabled
          ? Math.max(1, Math.floor(input.maxToolRounds!))
          : 1

        let finalUsage = currentResponse.usage ?? {
          inputTokens: estimateTextTokens(userText),
          outputTokens: estimateTextTokens(
            redactSecrets(currentResponse.assistantText),
          ),
          totalTokens:
            estimateTextTokens(userText) +
            estimateTextTokens(redactSecrets(currentResponse.assistantText)),
        }
        let lastNonEmptyText = redactSecrets(currentResponse.assistantText)

        const throwIfAborted = () => {
          if (!input.signal?.aborted) return
          const reason = input.signal.reason
          if (reason instanceof Error) throw reason
          const err = new Error("Turn aborted by signal.")
          err.name = "AbortError"
          throw err
        }

        const executeToolCallsForRound = async (
          roundCalls: readonly ModelToolCallProposal[],
          roundAssistantText: string,
        ): Promise<
          | { readonly pausedReceipt: TurnReceipt }
          | { readonly pausedReceipt: null; readonly roundReceipts: ToolExecutionReceipt[] }
        > => {
          const roundReceipts: ToolExecutionReceipt[] = []
          for (const call of roundCalls) {
            throwIfAborted()
            const argumentsJson = canonicalJson(call.arguments)
            const argumentsDigest = digestCanonicalJson(call.arguments)
            const idempotencyKey =
              call.idempotencyKey ?? `${sessionId}:${turnId}:${call.callId}`

            const existingReceipt =
              await this.#storage.findToolReceiptByIdempotencyKey(
                sessionId,
                idempotencyKey,
              )
            if (existingReceipt) {
              if (existingReceipt.argumentsDigest !== argumentsDigest) {
                throw new AgentRuntimeError(
                  "IDEMPOTENCY_CONFLICT",
                  `Idempotency key "${idempotencyKey}" already exists with a different arguments digest.`,
                  {
                    idempotencyKey,
                    existingDigest: existingReceipt.argumentsDigest,
                    incomingDigest: argumentsDigest,
                  },
                )
              }
              const replayedReceipt: ToolExecutionReceipt = {
                ...existingReceipt,
                replayed: true,
              }
              toolReceipts.push(replayedReceipt)
              roundReceipts.push(replayedReceipt)
              await this.#emitEvent(session, "tool.replayed", {
                turnId,
                toolCallId: call.callId,
                toolName: call.name,
                idempotencyKey,
                receiptId: existingReceipt.receiptId,
              })
              continue
            }

            const tool = await this.#tools.getTool(call.name, session.scope)
            if (!tool) {
              throw new AgentRuntimeError(
                "TOOL_NOT_FOUND",
                `Host tool "${call.name}" is not registered or not authorized in current scope.`,
                { toolName: call.name },
              )
            }

            if (tool.requiresHumanApproval) {
              const approvalId = this.#nextId("appr")
              const approval: ToolApprovalRecord = {
                approvalId,
                sessionId,
                turnId,
                toolCallId: call.callId,
                toolName: call.name,
                idempotencyKey,
                argumentsJson,
                argumentsDigest,
                approvalRecordKind: "tool_execution_approval",
                boundAuthorizationEpoch: session.scope.authorizationEpoch,
                boundPinnedRevisions: { ...session.scope.pinnedRevisions },
                status: "pending",
                createdAt: this.#nowIso(),
              }
              session.pendingApprovals.push(approval)
              session.status = "awaiting_tool_approval"

              const approvalEvent = await this.#emitEvent(
                session,
                "tool.approval_requested",
                {
                  turnId,
                  approvalId,
                  toolCallId: call.callId,
                  toolName: call.name,
                  idempotencyKey,
                  argumentsDigest,
                  approvalRecordKind: approval.approvalRecordKind,
                  boundAuthorizationEpoch: approval.boundAuthorizationEpoch,
                  boundPinnedRevisions: approval.boundPinnedRevisions,
                },
              )

              const pausedReceipt: TurnReceipt = {
                turnId,
                sessionId,
                sequence: approvalEvent.sequence,
                providerId: model.providerId,
                modelId: model.modelId,
                sourceKind: model.sourceKind,
                destinationClass: model.destinationClass,
                requestedThinkingLevel: fallback.requestedThinkingLevel,
                submittedThinkingLevel: fallback.submittedThinkingLevel,
                fallbackApplied: fallback.fallbackApplied,
                fallbackReason: fallback.reason,
                thinkingMode: session.modelSelection.thinkingMode,
                supportsImages: model.supportsImages,
                supportsTools: model.supportsTools,
                hadImagePayload: hasImagePayload,
                status: "awaiting_tool_approval",
                assistantText: redactSecrets(roundAssistantText),
                toolReceiptIds: toolReceipts.map((r) => r.receiptId),
                pendingApprovalId: approvalId,
                warnings,
                usage: finalUsage,
                completedAt: approvalEvent.timestamp,
              }
              session.turnReceipts.push(pausedReceipt)
              await this.#storage.saveSession(session)
              return { pausedReceipt }
            }

            const execResult = await tool.execute(call.arguments, {
              sessionId,
              turnId,
              toolCallId: call.callId,
              idempotencyKey,
              scope: { ...session.scope },
            })
            throwIfAborted()
            const receiptId = this.#nextId("rcpt")
            const receipt: ToolExecutionReceipt = {
              receiptId,
              idempotencyKey,
              sessionId,
              turnId,
              toolCallId: call.callId,
              toolName: tool.name,
              sideEffectKind: tool.sideEffectKind,
              argumentsDigest,
              status: "completed",
              output: execResult.output,
              ...(execResult.externalReceiptId === undefined
                ? {}
                : { externalReceiptId: execResult.externalReceiptId }),
              authorizationEpoch: session.scope.authorizationEpoch,
              executedAt: this.#nowIso(),
              replayed: false,
            }
            await this.#storage.saveToolReceipt(receipt)
            toolReceipts.push(receipt)
            roundReceipts.push(receipt)

            if (tool.sideEffectKind === "read") {
              session.observations.push({
                observationId: this.#nextId("obs"),
                toolName: tool.name,
                receiptId,
                authorizationEpoch: session.scope.authorizationEpoch,
                pinnedRevisions: { ...session.scope.pinnedRevisions },
                valid: true,
                recordedAt: receipt.executedAt,
              })
            }

            const toolSummary = redactSecrets(
              execResult.observationSummary ??
                `${tool.name}: ${JSON.stringify(execResult.output)}`,
            )
            session.activeMessages.push({
              turnId,
              role: "tool",
              contentText: toolSummary,
              estimatedTokens: estimateTextTokens(toolSummary),
              authorizationEpoch: session.scope.authorizationEpoch,
              createdAt: receipt.executedAt,
            })
            await this.#emitEvent(session, "tool.executed", {
              turnId,
              receiptId,
              toolCallId: call.callId,
              toolName: tool.name,
              idempotencyKey,
              sideEffectKind: tool.sideEffectKind,
              externalReceiptId: receipt.externalReceiptId ?? null,
            })
          }
          return { pausedReceipt: null, roundReceipts }
        }

        for (let round = 0; ; round += 1) {
          if (
            currentResponse.toolCalls &&
            currentResponse.toolCalls.length > 0 &&
            !model.supportsTools
          ) {
            throw new AgentRuntimeError(
              "MODEL_TOOLS_UNSUPPORTED",
              `Model "${model.providerId}/${model.modelId}" does not support tool calling; refusing to execute ${currentResponse.toolCalls.length} driver-emitted tool call(s).`,
              {
                providerId: model.providerId,
                modelId: model.modelId,
                supportsTools: false,
                toolNames: currentResponse.toolCalls.map((call) => call.name),
              },
            )
          }

          const roundText = redactSecrets(currentResponse.assistantText)
          if (roundText.length > 0) {
            lastNonEmptyText = roundText
          }

          const roundCalls = currentResponse.toolCalls ?? []
          if (roundCalls.length === 0) {
            break
          }
          if (multiRoundEnabled && round >= maxToolRounds) {
            break
          }

          const execOutcome = await executeToolCallsForRound(
            roundCalls,
            currentResponse.assistantText,
          )
          if (execOutcome.pausedReceipt) {
            return execOutcome.pausedReceipt
          }

          completedRounds.push({
            ...(roundText.length > 0 ? { assistantText: roundText } : {}),
            toolCalls: roundCalls,
            toolResults: execOutcome.roundReceipts,
          })

          // Preserve single-shot legacy behavior when maxToolRounds is omitted and assistant already returned text.
          const shouldFollowUp = multiRoundEnabled
            ? execOutcome.roundReceipts.length > 0
            : round === 0 &&
              roundText.length === 0 &&
              execOutcome.roundReceipts.length > 0

          if (!shouldFollowUp) {
            break
          }

          throwIfAborted()

          const followUpCall = await callDriverTurn({
            sessionId,
            turnId,
            model,
            selection: { ...session.modelSelection },
            submittedThinkingLevel: fallback.submittedThinkingLevel,
            thinkingMode: session.modelSelection.thinkingMode,
            scope: { ...session.scope },
            compactionSummary: session.latestCompactionSummary,
            history: session.activeMessages,
            parts,
            tools: effectiveTools,
            assistantToolCalls: roundCalls,
            toolResults: execOutcome.roundReceipts,
            ...(multiRoundEnabled ? { toolRounds: [...completedRounds] } : {}),
          })
          currentResponse = followUpCall.response
          emittedFinalTextDelta = followUpCall.streamedTextDelta
          if (currentResponse.usage) {
            finalUsage = {
              inputTokens:
                finalUsage.inputTokens + currentResponse.usage.inputTokens,
              outputTokens:
                finalUsage.outputTokens + currentResponse.usage.outputTokens,
              totalTokens:
                finalUsage.totalTokens + currentResponse.usage.totalTokens,
            }
          }
        }

        const finalText =
          redactSecrets(currentResponse.assistantText) || lastNonEmptyText

        if (finalText.length > 0) {
          if (!emittedFinalTextDelta) {
            await this.#emitEvent(session, "turn.text_delta", {
              turnId,
              text: finalText,
            })
          }
          session.activeMessages.push({
            turnId,
            role: "assistant",
            contentText: finalText,
            estimatedTokens: estimateTextTokens(finalText),
            authorizationEpoch: session.scope.authorizationEpoch,
            createdAt: this.#nowIso(),
          })
        }

        session.status = "idle"
        const completedEvent = await this.#emitEvent(
          session,
          "turn.completed",
          {
            turnId,
            providerId: model.providerId,
            modelId: model.modelId,
            sourceKind: model.sourceKind,
            destinationClass: model.destinationClass,
            requestedThinkingLevel: fallback.requestedThinkingLevel,
            submittedThinkingLevel: fallback.submittedThinkingLevel,
            fallbackApplied: fallback.fallbackApplied,
            supportsImages: model.supportsImages,
            supportsTools: model.supportsTools,
            toolReceiptIds: toolReceipts.map((r) => r.receiptId),
            warnings,
            usage: finalUsage,
          },
        )

        const receipt: TurnReceipt = {
          turnId,
          sessionId,
          sequence: completedEvent.sequence,
          providerId: model.providerId,
          modelId: model.modelId,
          sourceKind: model.sourceKind,
          destinationClass: model.destinationClass,
          requestedThinkingLevel: fallback.requestedThinkingLevel,
          submittedThinkingLevel: fallback.submittedThinkingLevel,
          fallbackApplied: fallback.fallbackApplied,
          fallbackReason: fallback.reason,
          thinkingMode: session.modelSelection.thinkingMode,
          supportsImages: model.supportsImages,
          supportsTools: model.supportsTools,
          hadImagePayload: hasImagePayload,
          status: "completed",
          assistantText: finalText,
          toolReceiptIds: toolReceipts.map((r) => r.receiptId),
          warnings,
          usage: finalUsage,
          completedAt: completedEvent.timestamp,
        }
        session.turnReceipts.push(receipt)
        await this.#storage.saveSession(session)
        return receipt
      } catch (error) {
        if (error instanceof AgentRuntimeError) {
          await recordTurnFailure(error)
        } else {
          const hasOtherPending = session.pendingApprovals.some(
            (item) => item.status === "pending",
          )
          session.status = hasOtherPending ? "awaiting_tool_approval" : "idle"
          await this.#storage.saveSession(session)
        }
        throw error
      }
    })
  }

  async resolveToolApproval(
    sessionId: string,
    approvalId: string,
    input: ResolveToolApprovalInput,
  ): Promise<ResolveToolApprovalResult> {
    return this.#withSessionLock(sessionId, async () => {
      const session = await this.#requireSession(sessionId)
      const callerActor = extractCallerActor(input) ?? input.decidedBy
      await this.#authorizeSessionAccess(
        session,
        "resolve_tool_approval",
        callerActor,
      )
      if (input.decidedBy !== callerActor) {
        await this.#authorizeSessionAccess(
          session,
          "resolve_tool_approval",
          input.decidedBy,
        )
      }

      if (session.status === "awaiting_rebind") {
        throw new AgentRuntimeError(
          "SESSION_AWAITING_REBIND",
          `Session "${sessionId}" is awaiting explicit scope rebind before resolving tool approvals.`,
          {
            sessionId,
            approvalId,
            scopeStatus: session.scopeStatus,
            authorizationEpoch: session.scope.authorizationEpoch,
          },
        )
      }

      const approval = session.pendingApprovals.find(
        (item) => item.approvalId === approvalId,
      )
      if (!approval) {
        throw new AgentRuntimeError(
          "APPROVAL_NOT_FOUND",
          `Tool approval "${approvalId}" was not found in session "${sessionId}".`,
          { sessionId, approvalId },
        )
      }

      // Idempotent duplicate delivery check before re-executing any tool.
      if (approval.status === "allowed") {
        if (input.decision !== "allow") {
          throw new AgentRuntimeError(
            "APPROVAL_ALREADY_RESOLVED",
            `Tool approval "${approvalId}" was already allowed and cannot be changed to "${input.decision}".`,
            { sessionId, approvalId, status: approval.status },
          )
        }
        const existing = await this.#storage.findToolReceiptByIdempotencyKey(
          sessionId,
          approval.idempotencyKey,
        )
        if (existing) {
          const replayedReceipt: ToolExecutionReceipt = {
            ...existing,
            replayed: true,
          }
          await this.#emitEvent(session, "tool.replayed", {
            approvalId,
            toolCallId: approval.toolCallId,
            toolName: approval.toolName,
            idempotencyKey: approval.idempotencyKey,
            receiptId: existing.receiptId,
          })
          await this.#storage.saveSession(session)
          return {
            approval: { ...approval },
            receipt: replayedReceipt,
            replayed: true,
          }
        }
      }

      if (approval.status === "denied") {
        throw new AgentRuntimeError(
          "APPROVAL_ALREADY_RESOLVED",
          `Tool approval "${approvalId}" was already denied.`,
          { sessionId, approvalId, status: approval.status },
        )
      }
      if (approval.status === "expired") {
        throw new AgentRuntimeError(
          "APPROVAL_SCOPE_STALE",
          `Tool approval "${approvalId}" expired after scope change or rebind.`,
          { sessionId, approvalId, status: approval.status },
        )
      }

      const scopeCheck = await this.#refreshAndCheckScope(
        session,
        "tool_approval_resume",
      )
      if (!scopeCheck.ok) {
        throw new AgentRuntimeError(
          "SESSION_AWAITING_REBIND",
          `Session "${sessionId}" authorization is ${scopeCheck.refresh.status}; cannot execute pending tool before rebind.`,
          {
            sessionId,
            approvalId,
            scopeStatus: scopeCheck.refresh.status,
          },
        )
      }

      const epochMatches =
        session.scope.authorizationEpoch === approval.boundAuthorizationEpoch
      const revisionsMatch =
        digestCanonicalJson(session.scope.pinnedRevisions) ===
        digestCanonicalJson(approval.boundPinnedRevisions)

      if (!epochMatches || !revisionsMatch) {
        approval.status = "expired"
        approval.reason = "bound_scope_or_revisions_changed"
        const hasOtherPending = session.pendingApprovals.some(
          (item) => item.status === "pending",
        )
        session.status = hasOtherPending ? "awaiting_tool_approval" : "idle"
        await this.#storage.saveSession(session)
        throw new AgentRuntimeError(
          "APPROVAL_SCOPE_STALE",
          `Tool approval "${approvalId}" is stale because session scope or pinned revisions changed.`,
          {
            sessionId,
            approvalId,
            boundEpoch: approval.boundAuthorizationEpoch,
            currentEpoch: session.scope.authorizationEpoch,
          },
        )
      }

      const now = this.#nowIso()
      approval.decidedBy = input.decidedBy
      approval.decidedAt = now
      if (input.reason !== undefined) {
        approval.reason = input.reason
      }

      if (input.decision === "deny") {
        approval.status = "denied"
        const receipt: ToolExecutionReceipt = {
          receiptId: this.#nextId("rcpt"),
          idempotencyKey: approval.idempotencyKey,
          sessionId,
          turnId: approval.turnId,
          toolCallId: approval.toolCallId,
          toolName: approval.toolName,
          sideEffectKind: "write",
          argumentsDigest: approval.argumentsDigest,
          status: "denied",
          output: {
            denied: true,
            reason: input.reason ?? "denied_by_operator",
          },
          approvalId,
          authorizationEpoch: session.scope.authorizationEpoch,
          executedAt: now,
          replayed: false,
        }
        await this.#storage.saveToolReceipt(receipt)
        const hasOtherPending = session.pendingApprovals.some(
          (item) => item.status === "pending",
        )
        session.status = hasOtherPending ? "awaiting_tool_approval" : "idle"
        await this.#emitEvent(session, "tool.approval_resolved", {
          approvalId,
          decision: "deny",
          decidedBy: input.decidedBy,
          approvalRecordKind: approval.approvalRecordKind,
          receiptId: receipt.receiptId,
        })
        await this.#storage.saveSession(session)
        return { approval: { ...approval }, receipt, replayed: false }
      }

      // Check host receipt store before executing tool (crash-recovery & replay safety).
      const existing = await this.#storage.findToolReceiptByIdempotencyKey(
        sessionId,
        approval.idempotencyKey,
      )
      if (existing) {
        if (existing.argumentsDigest !== approval.argumentsDigest) {
          throw new AgentRuntimeError(
            "IDEMPOTENCY_CONFLICT",
            `Existing receipt for idempotencyKey "${approval.idempotencyKey}" has a mismatched arguments digest.`,
            {
              idempotencyKey: approval.idempotencyKey,
              existingDigest: existing.argumentsDigest,
              approvalDigest: approval.argumentsDigest,
            },
          )
        }
        approval.status = "allowed"
        const hasOtherPending = session.pendingApprovals.some(
          (item) => item.status === "pending",
        )
        session.status = hasOtherPending ? "awaiting_tool_approval" : "idle"
        const replayedReceipt: ToolExecutionReceipt = {
          ...existing,
          replayed: true,
        }
        await this.#emitEvent(session, "tool.approval_resolved", {
          approvalId,
          decision: "allow",
          decidedBy: input.decidedBy,
          approvalRecordKind: approval.approvalRecordKind,
          receiptId: existing.receiptId,
          replayed: true,
        })
        await this.#emitEvent(session, "tool.replayed", {
          approvalId,
          toolCallId: approval.toolCallId,
          toolName: approval.toolName,
          idempotencyKey: approval.idempotencyKey,
          receiptId: existing.receiptId,
        })
        await this.#storage.saveSession(session)
        return {
          approval: { ...approval },
          receipt: replayedReceipt,
          replayed: true,
        }
      }

      const tool = await this.#tools.getTool(approval.toolName, session.scope)
      if (!tool) {
        throw new AgentRuntimeError(
          "TOOL_NOT_FOUND",
          `Host tool "${approval.toolName}" is not available for approval "${approvalId}".`,
          { toolName: approval.toolName, approvalId },
        )
      }

      const parsedArgs = JSON.parse(approval.argumentsJson) as Record<
        string,
        unknown
      >
      const execResult = await tool.execute(parsedArgs, {
        sessionId,
        turnId: approval.turnId,
        toolCallId: approval.toolCallId,
        idempotencyKey: approval.idempotencyKey,
        scope: { ...session.scope },
        approvalId,
      })

      const receipt: ToolExecutionReceipt = {
        receiptId: this.#nextId("rcpt"),
        idempotencyKey: approval.idempotencyKey,
        sessionId,
        turnId: approval.turnId,
        toolCallId: approval.toolCallId,
        toolName: tool.name,
        sideEffectKind: tool.sideEffectKind,
        argumentsDigest: approval.argumentsDigest,
        status: "completed",
        output: execResult.output,
        ...(execResult.externalReceiptId === undefined
          ? {}
          : { externalReceiptId: execResult.externalReceiptId }),
        approvalId,
        authorizationEpoch: session.scope.authorizationEpoch,
        executedAt: this.#nowIso(),
        replayed: false,
      }

      await this.#storage.saveToolReceipt(receipt)
      approval.status = "allowed"

      const toolSummary = redactSecrets(
        execResult.observationSummary ??
          `${tool.name}: ${JSON.stringify(execResult.output)}`,
      )
      session.activeMessages.push({
        turnId: approval.turnId,
        role: "tool",
        contentText: toolSummary,
        estimatedTokens: estimateTextTokens(toolSummary),
        authorizationEpoch: session.scope.authorizationEpoch,
        createdAt: receipt.executedAt,
      })

      const hasOtherPending = session.pendingApprovals.some(
        (item) => item.status === "pending",
      )
      session.status = hasOtherPending ? "awaiting_tool_approval" : "idle"

      await this.#emitEvent(session, "tool.approval_resolved", {
        approvalId,
        decision: "allow",
        decidedBy: input.decidedBy,
        approvalRecordKind: approval.approvalRecordKind,
        receiptId: receipt.receiptId,
        replayed: false,
      })
      await this.#emitEvent(session, "tool.executed", {
        turnId: approval.turnId,
        approvalId,
        receiptId: receipt.receiptId,
        toolCallId: approval.toolCallId,
        toolName: tool.name,
        idempotencyKey: approval.idempotencyKey,
        sideEffectKind: tool.sideEffectKind,
        externalReceiptId: receipt.externalReceiptId ?? null,
      })
      await this.#storage.saveSession(session)

      return {
        approval: { ...approval },
        receipt,
        replayed: false,
      }
    })
  }

  async rebindScope(
    sessionId: string,
    freshGrant: HostRebindGrant,
    options?: SessionActorOptions,
  ): Promise<DurableSessionRecord> {
    return this.#withSessionLock(sessionId, async () => {
      const session = await this.#requireSession(sessionId)
      const callerActor =
        extractCallerActor(options) ?? extractCallerActor(freshGrant)
      await this.#authorizeSessionAccess(session, "rebind_scope", callerActor)

      const validated = await this.#identity.validateRebindScope(
        session,
        freshGrant,
      )
      if (validated.status !== "active") {
        throw new AgentRuntimeError(
          "INVALID_REBIND_SCOPE",
          `Fresh grant for session "${sessionId}" did not resolve to an active authorization scope (status: ${validated.status}).`,
          { sessionId, status: validated.status },
        )
      }

      const previousEpoch = session.scope.authorizationEpoch
      const invalidatedObs = this.#invalidateObservations(
        session,
        "pre_rebind_observation_invalidated",
        () => true,
      )

      let expiredApprovals = 0
      for (const approval of session.pendingApprovals) {
        if (approval.status === "pending") {
          approval.status = "expired"
          approval.reason = "authorization_rebound"
          expiredApprovals += 1
        }
      }

      session.scope = validated.scope
      session.scopeStatus = "active"
      session.staleObservationsInvalidatedBeforeEpoch =
        validated.scope.authorizationEpoch
      session.status = "idle"

      await this.#emitEvent(session, "scope.rebound", {
        previousEpoch,
        newEpoch: validated.scope.authorizationEpoch,
        pinnedRevisions: validated.scope.pinnedRevisions,
        invalidatedObservationCount: invalidatedObs,
        expiredPendingApprovalCount: expiredApprovals,
      })
      await this.#storage.saveSession(session)
      return cloneSession(session)
    })
  }

  async resumeFromSequence(
    sessionId: string,
    lastSeenSequence: number,
    options?: SessionActorOptions,
  ): Promise<SseResumeResult> {
    return this.#withSessionLock(sessionId, async () => {
      const session = await this.#requireSession(sessionId)
      await this.#authorizeSessionAccess(
        session,
        "resume_events",
        extractCallerActor(options),
      )

      // Keep awaiting_rebind sticky until explicit rebindScope() succeeds.
      if (session.status !== "awaiting_rebind") {
        await this.#refreshAndCheckScope(session, "sse_resume")
      }

      const { events: rawEvents, oldestRetainedSequence } =
        await this.#storage.listEventsSince(sessionId, lastSeenSequence)

      const seen = new Set<number>()
      const dedupedEvents: AgentSessionEvent[] = []
      for (const ev of rawEvents) {
        if (ev.sequence <= lastSeenSequence) continue
        if (seen.has(ev.sequence)) continue
        seen.add(ev.sequence)
        dedupedEvents.push(ev)
      }
      dedupedEvents.sort((a, b) => a.sequence - b.sequence)

      const gapDetected =
        (oldestRetainedSequence !== null &&
          lastSeenSequence < oldestRetainedSequence - 1) ||
        (oldestRetainedSequence === null &&
          session.sequence > lastSeenSequence) ||
        lastSeenSequence > session.sequence

      const sseFrames: string[] = []
      let snapshot: DurableSessionRecord | undefined
      let emittedEvents: AgentSessionEvent[]

      if (gapDetected) {
        snapshot = cloneSession(session)
        const snapshotSequence = Math.max(1, session.sequence)
        const snapshotEvent: AgentSessionEvent = {
          sessionId,
          sequence: snapshotSequence,
          timestamp: this.#nowIso(),
          type: "session.snapshot",
          payload: {
            resyncRequired: true,
            lastSeenSequence,
            oldestRetainedSequence,
            session: snapshot,
          },
        }
        sseFrames.push(formatSseFrame(snapshotEvent))
        // Never replay events with sequence <= snapshotSequence after the snapshot,
        // preserving strictly monotonic unique SSE frame IDs with zero duplicates.
        emittedEvents = dedupedEvents.filter(
          (ev) => ev.sequence > snapshotSequence,
        )
      } else {
        emittedEvents = dedupedEvents
      }

      for (const ev of emittedEvents) {
        sseFrames.push(formatSseFrame(ev))
      }

      return {
        sessionId,
        lastSeenSequence,
        currentSequence: session.sequence,
        resyncRequired: gapDetected,
        ...(snapshot === undefined ? {} : { snapshot }),
        events: emittedEvents,
        sseFrames,
      }
    })
  }

  subscribe(
    sessionId: string,
    listener: (event: AgentSessionEvent) => void,
  ): () => void {
    let set = this.#listeners.get(sessionId)
    if (!set) {
      set = new Set()
      this.#listeners.set(sessionId, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) {
        this.#listeners.delete(sessionId)
      }
    }
  }

  async stop(
    sessionId: string,
    reason = "operator_requested",
    options?: SessionActorOptions,
  ): Promise<void> {
    return this.#withSessionLock(sessionId, async () => {
      const session = await this.#requireSession(sessionId)
      await this.#authorizeSessionAccess(
        session,
        "stop",
        extractCallerActor(options),
      )
      if (session.status === "stopped") return
      session.status = "stopped"
      await this.#emitEvent(session, "session.stopped", { reason })
      await this.#storage.saveSession(session)
    })
  }
}

export function createAgentRuntimeAdapter(
  runtime: AgentSessionRuntime,
): AgentRuntimeAdapter {
  return {
    async createSession(request) {
      const session = await runtime.createSession(request)
      return session.sessionId
    },
    async submit(sessionId, message, options) {
      const receipt = await runtime.submitTurn(sessionId, {
        message,
        parts: options?.parts,
        requireTools: options?.requireTools,
      })
      return receipt.turnId
    },
    subscribe(sessionId, listener) {
      return runtime.subscribe(sessionId, listener)
    },
    async stop(sessionId) {
      await runtime.stop(sessionId)
    },
    async resolveToolPermission(
      sessionId,
      requestId,
      decision,
      decidedBy,
      reason,
    ) {
      await runtime.resolveToolApproval(sessionId, requestId, {
        decision,
        decidedBy,
        reason,
      })
    },
  }
}
