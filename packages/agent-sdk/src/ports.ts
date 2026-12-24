import type {
  AgentSessionEvent,
  ContextCompactionSnapshot,
  DurableSessionRecord,
  HostScopeRefreshResult,
  HostSessionScope,
  ModelCatalogEntry,
  ModelSelectionState,
  SessionTurnMessage,
  ThinkingLevel,
  ThinkingMode,
  ToolExecutionReceipt,
  ToolSideEffectKind,
  TurnContentPart,
  TurnUsage,
} from "./contracts.js"

export interface CreateSessionRequest {
  sessionId?: string
  title?: string
  workspaceId: string
  principalId?: string
  model?: {
    providerId: string
    modelId: string
  }
  requestedThinkingLevel?: ThinkingLevel
  thinkingMode?: ThinkingMode
  scopeHints?: Record<string, string | number | boolean | null>
}

export interface HostRebindGrant {
  grantToken: string
  actorId?: string
  principalId?: string
  authorizationEpoch?: string
  pinnedRevisions?: Record<string, string>
  domainAttributes?: Record<string, string | number | boolean | null>
}

export type SessionAccessAction =
  | "read"
  | "select_model"
  | "submit_turn"
  | "resolve_tool_approval"
  | "compact"
  | "resume_events"
  | "rebind_scope"
  | "stop"

export interface HostSessionAccessCheck {
  session: DurableSessionRecord
  actorId: string
  action: SessionAccessAction
}

export interface HostSessionAccessDecision {
  allowed: boolean
  reason?: string
}

/**
 * Pure dependency-inverted identity & scope port implemented by each host
 * (Studio injects project/study/revision/commentGrant scope; ClinMesh injects
 * HIS patient/encounter/role/epoch scope).
 */
export interface HostIdentityPort {
  resolveInitialScope(request: CreateSessionRequest): Promise<HostSessionScope>
  refreshScope(session: DurableSessionRecord): Promise<HostScopeRefreshResult>
  validateRebindScope(
    session: DurableSessionRecord,
    freshGrant: HostRebindGrant,
  ): Promise<HostScopeRefreshResult>
  /**
   * Optional explicit delegation/authorization hook. When omitted, ONLY
   * `session.scope.principalId` may access or mutate the session.
   */
  authorizeSessionAccess?(
    check: HostSessionAccessCheck,
  ): Promise<HostSessionAccessDecision>
}

export interface ListEventsSinceResult {
  events: AgentSessionEvent[]
  oldestRetainedSequence: number | null
}

/**
 * Pure dependency-inverted durable session store implemented by each host
 * (each host owns its own SQLite/DB schema; Core SQLite stays untouched).
 */
export interface HostStoragePort {
  saveSession(session: DurableSessionRecord): Promise<void>
  loadSession(sessionId: string): Promise<DurableSessionRecord | null>
  appendEvent(sessionId: string, event: AgentSessionEvent): Promise<void>
  listEventsSince(
    sessionId: string,
    afterSequence: number,
  ): Promise<ListEventsSinceResult>
  saveCompactionSnapshot(snapshot: ContextCompactionSnapshot): Promise<void>
  listCompactionSnapshots(
    sessionId: string,
  ): Promise<ContextCompactionSnapshot[]>
  saveToolReceipt(receipt: ToolExecutionReceipt): Promise<void>
  findToolReceiptByIdempotencyKey(
    sessionId: string,
    idempotencyKey: string,
  ): Promise<ToolExecutionReceipt | null>
  listToolReceipts(sessionId: string): Promise<ToolExecutionReceipt[]>
}

export interface HostToolExecutionContext {
  sessionId: string
  turnId: string
  toolCallId: string
  idempotencyKey: string
  scope: HostSessionScope
  approvalId?: string
}

export interface HostToolExecutionResult {
  output: unknown
  externalReceiptId?: string
  observationSummary?: string
}

export type ToolActionKind = "read" | "write" | "draft" | "compute" | "ui"

export interface ToolParameterSchema {
  type: "object"
  properties: Record<string, unknown>
  required?: readonly string[]
  additionalProperties?: boolean
}

export interface HostToolDefinition {
  name: string
  description: string
  sideEffectKind: ToolSideEffectKind
  requiresHumanApproval: boolean
  idempotent: boolean
  parameters?: ToolParameterSchema
  hostBoundFields?: readonly string[]
  units?: Readonly<Record<string, string>>
  coreOperationId?: string
  actionKind?: ToolActionKind
  execute(
    args: Record<string, unknown>,
    context: HostToolExecutionContext,
  ): Promise<HostToolExecutionResult>
}

export interface ToolDescriptor {
  name: string
  description: string
  sideEffectKind: ToolSideEffectKind
  requiresHumanApproval: boolean
  idempotent: boolean
  parameters?: ToolParameterSchema
  hostBoundFields?: readonly string[]
  units?: Readonly<Record<string, string>>
  coreOperationId?: string
  actionKind?: ToolActionKind
}

/**
 * Pure dependency-inverted domain tool registry implemented by each host
 * (Studio injects Medical SDK observation/draft/verification tools; ClinMesh
 * injects HIS clinical lookup/order tools).
 */
export interface HostToolRegistryPort {
  listTools(scope: HostSessionScope): Promise<readonly HostToolDefinition[]>
  getTool(
    name: string,
    scope: HostSessionScope,
  ): Promise<HostToolDefinition | null>
}

export interface ModelToolCallProposal {
  callId: string
  name: string
  arguments: Record<string, unknown>
  idempotencyKey?: string
}

export interface ModelToolRound {
  assistantText?: string
  toolCalls: readonly ModelToolCallProposal[]
  toolResults: readonly ToolExecutionReceipt[]
}

export interface ModelTurnRequest {
  sessionId: string
  turnId: string
  model: ModelCatalogEntry
  selection: ModelSelectionState
  submittedThinkingLevel: ThinkingLevel
  thinkingMode: ThinkingMode
  scope: HostSessionScope
  compactionSummary: string | null
  history: readonly SessionTurnMessage[]
  parts: readonly TurnContentPart[]
  tools: readonly ToolDescriptor[]
  assistantToolCalls?: readonly ModelToolCallProposal[]
  toolResults?: readonly ToolExecutionReceipt[]
  toolRounds?: readonly ModelToolRound[]
}

export interface ModelTurnResponse {
  assistantText: string
  toolCalls?: readonly ModelToolCallProposal[]
  usage?: TurnUsage
}

export interface CompactionSummaryRequest {
  sessionId: string
  scope: HostSessionScope
  messages: readonly SessionTurnMessage[]
  preservedToolReceipts: readonly ToolExecutionReceipt[]
  instructions?: string
}

export type ModelTurnStreamEvent =
  | {
      type: "start"
      providerId?: string
      modelId?: string
    }
  | {
      type: "thinking_delta"
      delta: string
    }
  | {
      type: "text_delta"
      delta: string
    }
  | {
      type: "tool_call"
      toolCall: ModelToolCallProposal
    }
  | {
      type: "done"
      response: ModelTurnResponse
    }
  | {
      type: "error"
      code?: string
      message: string
    }

/**
 * Pluggable inference backend supporting the Pi Durable 1.7.0 turn/tool-wait/
 * resume protocol (backed by explicit MockModelDriver or host provider adapters).
 */
export interface ModelInferenceDriverPort {
  invokeTurn(request: ModelTurnRequest): Promise<ModelTurnResponse>
  streamTurn?(
    request: ModelTurnRequest,
    onEvent: (event: ModelTurnStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<ModelTurnResponse>
  summarizeForCompaction?(request: CompactionSummaryRequest): Promise<string>
}

/**
 * Compact host adapter facade matching `docs/plan.md` §12.1.
 */
export interface AgentRuntimeAdapter {
  createSession(request: CreateSessionRequest): Promise<string>
  submit(
    sessionId: string,
    message: string,
    options?: {
      parts?: readonly TurnContentPart[]
      requireTools?: boolean
    },
  ): Promise<string>
  subscribe(
    sessionId: string,
    listener: (event: AgentSessionEvent) => void,
  ): () => void
  stop(sessionId: string): Promise<void>
  resolveToolPermission(
    sessionId: string,
    requestId: string,
    decision: "allow" | "deny",
    decidedBy: string,
    reason?: string,
  ): Promise<void>
}
