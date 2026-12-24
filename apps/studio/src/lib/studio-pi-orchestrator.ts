import {
  AgentRuntimeError,
  AgentSessionRuntime,
  MockModelDriver,
  ModelCatalogService,
  evaluateEgressPolicy,
  type AgentSessionEvent,
  type ContextCompactionSnapshot,
  type DurableSessionRecord,
  type EgressAuthorizationPolicy,
  type HostIdentityPort,
  type HostRebindGrant,
  type HostScopeStatus,
  type HostStoragePort,
  type ListEventsSinceResult,
  type ModelInferenceDriverPort,
  type ThinkingLevel,
  type ToolExecutionReceipt,
  type TurnReceipt,
} from "@medical-spatial/agent-sdk"
import type {
  ArtifactRef,
  CommentDeliveryListItem,
  CommentDeliveryRecord,
  ExecEnvironmentLock,
  ExecExpectedOutputs,
  ExecInputScopeInput,
  ExecResourceBudget,
  LocalBinaryPatchSpec,
  MaskBboxXYZHalfOpen,
  ObservationBundleOutput,
  PatchEncoding,
  ReviewRequestRecord,
  VerificationEvidenceBundle,
} from "@medical-spatial/contracts"
import type { MedicalSpatialClient } from "@medical-spatial/sdk"
import {
  StudioLiveUiBridge,
  StudioUiBridgeError,
  createStudioPiToolRegistry,
  type StudioCoreReceiptPrecheckRecord,
  type StudioLiveUiSessionAdapter,
  type StudioPiToolRegistryHandle,
  type StudioPiToolRegistryMetrics,
  type StudioTaskAuthorizationScope,
  type StudioTaskIntent,
} from "@/ui-bridge"

export interface HandledDeliverySummary {
  readonly deliveryId: string
  readonly commentId: string
  readonly intent: "ask" | "edit"
  readonly runId: string
  readonly status: "completed" | "awaiting_compute_authorization" | "stopped"
  readonly draftId: string | null
  readonly candidateRef: ArtifactRef | null
  readonly reviewId: string | null
  readonly replyId: string | null
  readonly authorizationId: string | null
  readonly observationIds: readonly string[]
  readonly completedAt: string
}

export interface StudioAgentSessionStoreSnapshot {
  readonly schemaVersion: 1
  readonly storageIsolation: "separate_from_core_sqlite"
  readonly sessions: Record<string, DurableSessionRecord>
  readonly events: Record<string, AgentSessionEvent[]>
  readonly compactions: Record<string, ContextCompactionSnapshot[]>
  readonly receipts: Record<string, ToolExecutionReceipt[]>
  readonly handledDeliveries: Record<string, HandledDeliverySummary>
}

/**
 * Dedicated Studio Pi durable session storage implementing `HostStoragePort`.
 *
 * Strictly isolated from Core's SQLite database (`v10`): persists Pi session
 * state, events, compaction snapshots, tool receipts, and delivery dedup records
 * in a separate Studio-owned store (optional browser `localStorage` namespace or
 * serialized snapshot for deterministic crash/restart recovery).
 */
export class StudioAgentSessionStorage implements HostStoragePort {
  readonly storageIsolation = "separate_from_core_sqlite" as const
  private readonly sessions = new Map<string, DurableSessionRecord>()
  private readonly events = new Map<string, AgentSessionEvent[]>()
  private readonly compactions = new Map<string, ContextCompactionSnapshot[]>()
  private readonly receipts = new Map<string, ToolExecutionReceipt[]>()
  private readonly receiptByKey = new Map<string, ToolExecutionReceipt>()
  private readonly handledDeliveries = new Map<string, HandledDeliverySummary>()
  private readonly browserStorageKey: string | null

  constructor(options: { readonly browserStorageKey?: string | null } = {}) {
    this.browserStorageKey = options.browserStorageKey ?? null
    if (this.browserStorageKey) {
      this.hydrateFromBrowserStorage()
    }
  }

  static fromSnapshot(
    snapshot: StudioAgentSessionStoreSnapshot,
    options: { readonly browserStorageKey?: string | null } = {},
  ): StudioAgentSessionStorage {
    const store = new StudioAgentSessionStorage({ browserStorageKey: null })
    for (const [id, session] of Object.entries(snapshot.sessions)) {
      store.sessions.set(id, structuredClone(session))
    }
    for (const [id, list] of Object.entries(snapshot.events)) {
      store.events.set(id, structuredClone(list))
    }
    for (const [id, list] of Object.entries(snapshot.compactions)) {
      store.compactions.set(id, structuredClone(list))
    }
    for (const [id, list] of Object.entries(snapshot.receipts)) {
      const cloned = structuredClone(list)
      store.receipts.set(id, cloned)
      for (const receipt of cloned) {
        store.receiptByKey.set(`${id}::${receipt.idempotencyKey}`, receipt)
      }
    }
    for (const [id, summary] of Object.entries(snapshot.handledDeliveries)) {
      store.handledDeliveries.set(id, structuredClone(summary))
    }
    if (options.browserStorageKey) {
      ;(store as unknown as { browserStorageKey: string | null }).browserStorageKey =
        options.browserStorageKey
      store.persistToBrowserStorage()
    }
    return store
  }

  exportSnapshot(): StudioAgentSessionStoreSnapshot {
    return {
      schemaVersion: 1,
      storageIsolation: "separate_from_core_sqlite",
      sessions: Object.fromEntries(
        Array.from(this.sessions.entries()).map(([k, v]) => [k, structuredClone(v)]),
      ),
      events: Object.fromEntries(
        Array.from(this.events.entries()).map(([k, v]) => [k, structuredClone(v)]),
      ),
      compactions: Object.fromEntries(
        Array.from(this.compactions.entries()).map(([k, v]) => [
          k,
          structuredClone(v),
        ]),
      ),
      receipts: Object.fromEntries(
        Array.from(this.receipts.entries()).map(([k, v]) => [k, structuredClone(v)]),
      ),
      handledDeliveries: Object.fromEntries(
        Array.from(this.handledDeliveries.entries()).map(([k, v]) => [
          k,
          structuredClone(v),
        ]),
      ),
    }
  }

  private hydrateFromBrowserStorage(): void {
    if (!this.browserStorageKey || typeof window === "undefined") return
    try {
      const raw = window.localStorage?.getItem(this.browserStorageKey)
      if (!raw) return
      const parsed = JSON.parse(raw) as StudioAgentSessionStoreSnapshot
      if (parsed.schemaVersion !== 1) return
      const hydrated = StudioAgentSessionStorage.fromSnapshot(parsed)
      for (const [k, v] of hydrated.sessions.entries()) this.sessions.set(k, v)
      for (const [k, v] of hydrated.events.entries()) this.events.set(k, v)
      for (const [k, v] of hydrated.compactions.entries())
        this.compactions.set(k, v)
      for (const [k, v] of hydrated.receipts.entries()) {
        this.receipts.set(k, v)
        for (const r of v) this.receiptByKey.set(`${k}::${r.idempotencyKey}`, r)
      }
      for (const [k, v] of hydrated.handledDeliveries.entries()) {
        this.handledDeliveries.set(k, v)
      }
    } catch {
      // Ignore corrupt browser localStorage state
    }
  }

  private persistToBrowserStorage(): void {
    if (!this.browserStorageKey || typeof window === "undefined") return
    try {
      window.localStorage?.setItem(
        this.browserStorageKey,
        JSON.stringify(this.exportSnapshot()),
      )
    } catch {
      // Ignore storage quota errors in restricted environments
    }
  }

  getHandledDelivery(deliveryId: string): HandledDeliverySummary | null {
    const found = this.handledDeliveries.get(deliveryId)
    return found ? structuredClone(found) : null
  }

  recordHandledDelivery(summary: HandledDeliverySummary): void {
    this.handledDeliveries.set(summary.deliveryId, structuredClone(summary))
    this.persistToBrowserStorage()
  }

  async saveSession(session: DurableSessionRecord): Promise<void> {
    this.sessions.set(session.sessionId, structuredClone(session))
    this.persistToBrowserStorage()
  }

  async loadSession(sessionId: string): Promise<DurableSessionRecord | null> {
    const found = this.sessions.get(sessionId)
    return found ? structuredClone(found) : null
  }

  async appendEvent(
    sessionId: string,
    event: AgentSessionEvent,
  ): Promise<void> {
    const list = this.events.get(sessionId) ?? []
    list.push(structuredClone(event))
    this.events.set(sessionId, list)
    this.persistToBrowserStorage()
  }

  async listEventsSince(
    sessionId: string,
    afterSequence: number,
  ): Promise<ListEventsSinceResult> {
    const list = this.events.get(sessionId) ?? []
    const oldestRetainedSequence = list.length > 0 ? list[0]!.sequence : null
    const events = list
      .filter((ev) => ev.sequence > afterSequence)
      .map((ev) => structuredClone(ev))
    return { events, oldestRetainedSequence }
  }

  async saveCompactionSnapshot(
    snapshot: ContextCompactionSnapshot,
  ): Promise<void> {
    const list = this.compactions.get(snapshot.sessionId) ?? []
    list.push(structuredClone(snapshot))
    this.compactions.set(snapshot.sessionId, list)
    this.persistToBrowserStorage()
  }

  async listCompactionSnapshots(
    sessionId: string,
  ): Promise<ContextCompactionSnapshot[]> {
    const list = this.compactions.get(sessionId) ?? []
    return list.map((item) => structuredClone(item))
  }

  async saveToolReceipt(receipt: ToolExecutionReceipt): Promise<void> {
    const list = this.receipts.get(receipt.sessionId) ?? []
    list.push(structuredClone(receipt))
    this.receipts.set(receipt.sessionId, list)
    this.receiptByKey.set(
      `${receipt.sessionId}::${receipt.idempotencyKey}`,
      structuredClone(receipt),
    )
    this.persistToBrowserStorage()
  }

  async findToolReceiptByIdempotencyKey(
    sessionId: string,
    idempotencyKey: string,
  ): Promise<ToolExecutionReceipt | null> {
    const found = this.receiptByKey.get(`${sessionId}::${idempotencyKey}`)
    return found ? structuredClone(found) : null
  }

  async listToolReceipts(sessionId: string): Promise<ToolExecutionReceipt[]> {
    const list = this.receipts.get(sessionId) ?? []
    return list.map((item) => structuredClone(item))
  }
}

export class SimulatedPiProcessCrashError extends Error {
  readonly code = "SIMULATED_PI_PROCESS_CRASH" as const
  readonly crashedAfterTool: string
  readonly idempotencyKey: string
  readonly committedCoreExternalReceiptId: string | null
  readonly committedCoreOutput: unknown

  constructor(params: {
    readonly crashedAfterTool: string
    readonly idempotencyKey: string
    readonly committedCoreExternalReceiptId: string | null
    readonly committedCoreOutput: unknown
  }) {
    super(
      `Simulated Pi process crash immediately after Core write "${params.crashedAfterTool}" committed (idempotencyKey=${params.idempotencyKey}).`,
    )
    this.name = "SimulatedPiProcessCrashError"
    this.crashedAfterTool = params.crashedAfterTool
    this.idempotencyKey = params.idempotencyKey
    this.committedCoreExternalReceiptId = params.committedCoreExternalReceiptId
    this.committedCoreOutput = params.committedCoreOutput
  }
}

export interface StudioPiOrchestratorOptions {
  readonly client: MedicalSpatialClient
  readonly workspaceId: string
  readonly projectId: string
  readonly studyName: string
  readonly pinnedVolumeRef: ArtifactRef
  readonly pinnedSegmentationRef: ArtifactRef | null
  readonly principalId?: string
  readonly operatorId?: string
  readonly authorizationEpoch?: string
  readonly taskIntent?: StudioTaskIntent
  readonly liveUiSessionId?: string | null
  readonly allowLiveUiActions?: boolean
  readonly liveUiAdapter?: StudioLiveUiSessionAdapter | null
  readonly storage?: StudioAgentSessionStorage
  readonly driver?: ModelInferenceDriverPort
  readonly existingSessionId?: string
  readonly allowExplicitMock?: boolean
  readonly egressPolicy?: EgressAuthorizationPolicy
  readonly onEpochChanged?: (newEpoch: string) => void
}

export interface SpatialCommentPatchInstruction {
  readonly segmentId: string
  readonly bboxIjk?: [number, number, number, number, number, number]
  readonly expectedBeforeDigestSha256?: string
  readonly expectedBeforeBitsBase64?: string
  readonly patchEncoding?: PatchEncoding
  readonly payloadBase64?: string
  readonly xorBitsBase64?: string
  readonly segmentPatches?: readonly LocalBinaryPatchSpec[]
  readonly roiIjk?: [number, number, number, number, number, number]
  readonly allowedSegmentIds?: readonly string[]
}

export interface SpatialCommentComputeRequest {
  readonly runId?: string
  readonly purpose: string
  readonly codeSource: string
  readonly expectedOutputs: ExecExpectedOutputs
  readonly environmentLock: ExecEnvironmentLock
  readonly inputScope: ExecInputScopeInput
  readonly resourceBudget?: Partial<ExecResourceBudget>
}

export interface SpatialCommentTaskInput {
  readonly commentId: string
  readonly deliveryId: string
  readonly commentGrantId?: string | null
  readonly intent: "ask" | "edit"
  readonly title?: string
  readonly question?: string
  readonly observeSliceIndices?: readonly number[]
  readonly targetSegmentId?: string
  readonly roiBoundsIjk?: MaskBboxXYZHalfOpen | null
  readonly patchInstruction?: SpatialCommentPatchInstruction
  readonly computeRequest?: SpatialCommentComputeRequest
  readonly replyMessage?: string
  readonly noChangeNeeded?: boolean
  /**
   * Optional test hook: throws `SimulatedPiProcessCrashError` immediately AFTER
   * the named Core write commits and BEFORE Pi persists its local tool receipt.
   */
  readonly simulateCrashAfterTool?:
    | "draft.create"
    | "draft.applyPatch"
    | "draft.submitReview"
    | "comment.reply"
    | "exec.requestAuthorization"
}

export type SpatialCommentNonExecutingStatus =
  | "already_replied"
  | "claimed_by_other_session"
  | "reassigned_to_other_session"
  | "delivery_cancelled"

export interface SpatialCommentTaskOutcome {
  readonly status:
    | "completed"
    | "deduplicated"
    | SpatialCommentNonExecutingStatus
    | "awaiting_compute_authorization"
    | "stopped"
  readonly deliveryId: string
  readonly commentId: string
  readonly runId: string
  readonly intent: "ask" | "edit"
  readonly claimedBySessionId?: string | null
  readonly targetSessionId?: string | null
  readonly existingReplyId?: string | null
  readonly observedSlices: readonly number[]
  readonly observationIds: readonly string[]
  readonly observationPixelsTotal: number
  readonly draftId: string | null
  readonly candidateRef: ArtifactRef | null
  readonly reviewId: string | null
  readonly review: ReviewRequestRecord | null
  readonly replyId: string | null
  readonly authorizationId: string | null
  readonly verificationEvidence: VerificationEvidenceBundle | null
  readonly coreReceiptPrechecks: readonly StudioCoreReceiptPrecheckRecord[]
  readonly replayedFromCoreReceiptCount: number
  readonly duplicateCoreWrites: number
  readonly metrics: StudioPiToolRegistryMetrics
}

export interface ScopeReverificationReport {
  readonly trigger:
    | "project_switch"
    | "epoch_rotation"
    | "model_switch"
    | "compaction"
    | "reconnect"
  readonly ok: boolean
  readonly scopeStatus: HostScopeStatus
  readonly workspaceId: string
  readonly projectId: string
  readonly authorizationEpoch: string
  readonly invalidatedObservationCount: number
  readonly egressAllowed: boolean
  readonly egressReason: string | null
  readonly liveUiAvailable: boolean
  readonly liveUiReason: string | null
}

function buildStudioDefaultCatalog(allowExplicitMock: boolean): ModelCatalogService {
  return new ModelCatalogService({
    serverConfigModels: [
      {
        providerId: "studio-local-vllm",
        modelId: "qwen-vl-local-high",
        displayName: "Studio 本地多模态模型 (High)",
        api: "openai-completions",
        destinationClass: "local_loopback",
        endpointUrl: "http://127.0.0.1:8080/v1",
        supportsImages: true,
        supportsTools: true,
        reasoning: true,
        supportedThinkingLevels: ["off", "low", "medium", "high"],
        defaultThinkingLevel: "high",
        isDefault: true,
      },
      {
        providerId: "studio-vpc-gateway",
        modelId: "hospital-vpc-low-reasoner",
        displayName: "院内私有网模型 (Low 档上限)",
        api: "openai-responses",
        destinationClass: "private_lan",
        endpointUrl: "http://10.20.4.18:8080/v1",
        supportsImages: true,
        supportsTools: true,
        reasoning: true,
        supportedThinkingLevels: ["off", "minimal", "low"],
        defaultThinkingLevel: "low",
      },
      {
        providerId: "studio-local-vllm",
        modelId: "fast-text-only",
        displayName: "本地纯文本快速模型 (不支持视觉与工具)",
        api: "openai-completions",
        destinationClass: "local_loopback",
        endpointUrl: "http://127.0.0.1:8080/v1",
        supportsImages: false,
        supportsTools: false,
        reasoning: false,
        supportedThinkingLevels: ["off"],
        defaultThinkingLevel: "off",
      },
    ],
    userConfigModels: [
      {
        providerId: "studio-byok-cloud",
        modelId: "external-cloud-vision",
        displayName: "外部云端视觉模型 (需显式外发授权)",
        api: "openai-responses",
        destinationClass: "external_cloud",
        endpointUrl: "https://api.example.invalid/v1",
        supportsImages: true,
        supportsTools: true,
        reasoning: true,
        supportedThinkingLevels: ["off", "low", "medium", "high"],
        defaultThinkingLevel: "medium",
      },
    ],
    approvedLocalCliModels: [
      {
        providerId: "approved-local-pi",
        modelId: "local-cli-low-reasoner",
        displayName: "已批准本地 CLI (Low Effort)",
        api: "local-cli",
        destinationClass: "local_loopback",
        endpointUrl: "http://127.0.0.1:11434/v1",
        supportsImages: true,
        supportsTools: true,
        reasoning: true,
        supportedThinkingLevels: ["off", "minimal", "low"],
        defaultThinkingLevel: "low",
      },
    ],
    allowExplicitMock,
    explicitMockModels: [
      {
        providerId: "studio-faux-provider",
        modelId: "faux-multimodal-pi",
        displayName: "Faux Provider (确定性多模态工具测试)",
        api: "mock",
        destinationClass: "local_loopback",
        endpointUrl: "http://127.0.0.1:0",
        supportsImages: true,
        supportsTools: true,
        reasoning: true,
        supportedThinkingLevels: ["off", "low", "medium", "high"],
        defaultThinkingLevel: "high",
      },
    ],
  })
}

function extractVerificationEvidence(
  bundleOut: ObservationBundleOutput,
): VerificationEvidenceBundle | null {
  return bundleOut.verificationEvidence ?? null
}

interface ParsedCoreErrorInfo {
  readonly httpStatus: number | null
  readonly code: string | null
  readonly reason: string | null
  readonly retryable: boolean
  readonly details: Record<string, unknown>
  readonly name: string | null
  readonly message: string
  readonly cause: unknown
}

const TRANSIENT_ERROR_CODES = new Set([
  "SERVICE_UNREACHABLE",
  "SERVICE_UNAVAILABLE",
  "UPSTREAM_UNAVAILABLE",
  "WORKER_UNAVAILABLE",
  "WORKER_CRASHED",
  "TIMEOUT",
  "NETWORK_ERROR",
  "RATE_LIMITED",
])

const NON_TRANSIENT_ERROR_CODES = new Set([
  "INVALID_ARGUMENT",
  "SPATIAL_MISMATCH",
  "UNSUPPORTED_FORMAT",
  "CORRUPT_ASSET",
  "UNSUPPORTED_OPERATION",
  "UNSUPPORTED_SCHEMA_VERSION",
  "RESOURCE_NOT_FOUND",
  "REVISION_CONFLICT",
  "STALE_OBSERVATION",
  "VERIFICATION_EVIDENCE_INCOMPLETE",
  "VERIFICATION_EVIDENCE_STALE",
  "UNAUTHORIZED",
  "PERMISSION_DENIED",
  "VIEW_SHARE_EXPIRED_OR_CONSUMED",
  "MODEL_PIXEL_ACCESS_DENIED",
  "LIMIT_EXCEEDED",
  "MISSING_EXPORT_DEPENDENCY",
  "INSUFFICIENT_EXPORT_CAPACITY",
  "DUPLICATE_IMPORT_SOURCE",
  "TARGET_WORKSPACE_NOT_EMPTY",
  "SOURCE_WORKSPACE_NOT_QUIESCED",
  "IDEMPOTENCY_CONFLICT",
  "SERVICE_PROTOCOL_INCOMPATIBLE",
  "SERVICE_LOCK_CONFLICT",
  "WORKER_PROTOCOL_MISMATCH",
  "UI_SESSION_UNAVAILABLE",
  "CANCELLED",
  "DELIVERY_CLAIM_CONFLICT",
])

const TRANSIENT_TRANSPORT_CODE_RE =
  /^(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|UND_ERR_)/i

const TRANSIENT_FETCH_MESSAGE_RE =
  /^(?:fetch failed|failed to fetch|load failed|networkerror\b|the network connection was lost|socket hang up|temporarily unavailable)/i

function readNullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null
}

function inspectCoreError(err: unknown): ParsedCoreErrorInfo {
  if (!err || typeof err !== "object") {
    return {
      httpStatus: null,
      code: null,
      reason: null,
      retryable: false,
      details: {},
      name: null,
      message: String(err),
      cause: undefined,
    }
  }
  const rec = err as {
    httpStatus?: unknown
    status?: unknown
    code?: unknown
    retryable?: unknown
    details?: unknown
    name?: unknown
    message?: unknown
    cause?: unknown
  }
  const httpStatus =
    typeof rec.httpStatus === "number"
      ? rec.httpStatus
      : typeof rec.status === "number"
        ? rec.status
        : null
  const code = typeof rec.code === "string" ? rec.code : null
  const details =
    rec.details && typeof rec.details === "object"
      ? (rec.details as Record<string, unknown>)
      : {}
  return {
    httpStatus,
    code,
    reason: readNullableString(details.reason),
    retryable: Boolean(rec.retryable),
    details,
    name: typeof rec.name === "string" ? rec.name : null,
    message: typeof rec.message === "string" ? rec.message : String(err),
    cause: rec.cause,
  }
}

function hasTransientTransportCause(cause: unknown): boolean {
  let cur: unknown = cause
  const seen = new Set<unknown>()
  for (let depth = 0; depth < 3 && cur && typeof cur === "object"; depth += 1) {
    if (seen.has(cur)) break
    seen.add(cur)
    const rec = cur as {
      code?: unknown
      name?: unknown
      message?: unknown
      cause?: unknown
    }
    if (
      typeof rec.code === "string" &&
      (TRANSIENT_TRANSPORT_CODE_RE.test(rec.code) ||
        TRANSIENT_ERROR_CODES.has(rec.code))
    ) {
      return true
    }
    if (rec.name === "TimeoutError") {
      return true
    }
    if (
      typeof rec.message === "string" &&
      TRANSIENT_FETCH_MESSAGE_RE.test(rec.message.trim())
    ) {
      return true
    }
    cur = rec.cause
  }
  return false
}

function isTransientDeliveryError(
  err: unknown,
  options?: { readonly signal?: AbortSignal },
): boolean {
  // Caller-initiated abort is intentional cancellation, never a retryable transport outage
  if (options?.signal?.aborted) {
    return false
  }
  const info = inspectCoreError(err)
  if (info.httpStatus !== null) {
    if (
      info.httpStatus >= 500 ||
      info.httpStatus === 408 ||
      info.httpStatus === 429
    ) {
      return true
    }
    // Explicit 4xx client/conflict/auth responses are never transient transport outages
    if (info.httpStatus >= 400 && info.httpStatus < 500) {
      return false
    }
  }
  if (info.code) {
    if (
      TRANSIENT_ERROR_CODES.has(info.code) ||
      TRANSIENT_TRANSPORT_CODE_RE.test(info.code)
    ) {
      return true
    }
    if (NON_TRANSIENT_ERROR_CODES.has(info.code)) {
      return false
    }
  }
  if (info.retryable) {
    return true
  }
  if (hasTransientTransportCause(info.cause)) {
    return true
  }
  if (info.name === "AbortError" || info.name === "TimeoutError") {
    return true
  }
  if (
    info.httpStatus === null &&
    info.code === null &&
    (TRANSIENT_FETCH_MESSAGE_RE.test(info.message.trim()) ||
      TRANSIENT_TRANSPORT_CODE_RE.test(info.message.trim()))
  ) {
    return true
  }
  return false
}

function makeDeliveryClaimUnavailableError(
  stage:
    | "inspectDelivery"
    | "claimDelivery"
    | "runs.list"
    | "runs.inspect"
    | "listRecoverableDeliveries",
  subjectId: string,
  err: unknown,
): StudioUiBridgeError {
  const info = inspectCoreError(err)
  return new StudioUiBridgeError(
    "DELIVERY_CLAIM_UNAVAILABLE",
    `Delivery preflight (${stage}) temporarily unavailable for "${subjectId}"; refusing to proceed fail-open.`,
    {
      retryable: true,
      stage,
      subjectId,
      causeCode: info.code ?? "TRANSIENT_ERROR",
      causeHttpStatus: info.httpStatus,
      causeMessage: info.message,
    },
  )
}

async function callDeliveryPreflight<T>(
  stage:
    | "inspectDelivery"
    | "claimDelivery"
    | "runs.list"
    | "runs.inspect"
    | "listRecoverableDeliveries",
  subjectId: string,
  fn: () => Promise<T>,
  options?: { readonly signal?: AbortSignal },
): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (isTransientDeliveryError(err, options)) {
      throw makeDeliveryClaimUnavailableError(stage, subjectId, err)
    }
    throw err
  }
}

const CLAIM_CONFLICT_REASONS = new Set([
  "DELIVERY_ALREADY_CLAIMED",
  "DELIVERY_SESSION_MISMATCH",
  "DELIVERY_ALREADY_REPLIED",
  "DELIVERY_CANCELLED",
] as const)

type ClaimConflictReason =
  | "DELIVERY_ALREADY_CLAIMED"
  | "DELIVERY_SESSION_MISMATCH"
  | "DELIVERY_ALREADY_REPLIED"
  | "DELIVERY_CANCELLED"

function isClaimConflictReason(
  reason: string | null,
): reason is ClaimConflictReason {
  return (
    reason !== null &&
    CLAIM_CONFLICT_REASONS.has(reason as ClaimConflictReason)
  )
}

/**
 * Built-in Studio Pi Agent Orchestrator (`MS-68` / `PI-01`).
 *
 * Bridges `@medical-spatial/agent-sdk` (`AgentSessionRuntime`), `apps/studio/src/ui-bridge/`
 * (task-scoped tool registry & `StudioLiveUiBridge`), isolated `StudioAgentSessionStorage`,
 * and real Core HTTP SDK (`MedicalSpatialClient`).
 */
export class StudioPiAgentOrchestrator {
  readonly client: MedicalSpatialClient
  readonly storage: StudioAgentSessionStorage
  readonly catalog: ModelCatalogService
  readonly driver: ModelInferenceDriverPort
  readonly mockDriver: MockModelDriver | null
  readonly runtime: AgentSessionRuntime
  readonly liveUiBridge: StudioLiveUiBridge
  readonly toolRegistry: StudioPiToolRegistryHandle
  readonly egressPolicy: EgressAuthorizationPolicy
  readonly principalId: string
  readonly operatorId: string
  readonly sessionId: string

  private taskScope: StudioTaskAuthorizationScope
  private scopeStatus: HostScopeStatus = "active"
  private staleObservationReason: string | undefined
  private replayOrRestoreMode = false
  private activeCrashHook:
    | ((event: {
        readonly toolName: string
        readonly idempotencyKey: string
        readonly externalReceiptId: string | null
        readonly output: unknown
      }) => void)
    | null = null
  private precheckLog: StudioCoreReceiptPrecheckRecord[] = []
  private stoppedMidRun = false
  private activeRunCompleted = false
  private executionLock: Promise<void> = Promise.resolve()
  private readonly onEpochChanged?: (newEpoch: string) => void

  private constructor(params: {
    readonly client: MedicalSpatialClient
    readonly storage: StudioAgentSessionStorage
    readonly catalog: ModelCatalogService
    readonly driver: ModelInferenceDriverPort
    readonly mockDriver: MockModelDriver | null
    readonly runtime: AgentSessionRuntime
    readonly liveUiBridge: StudioLiveUiBridge
    readonly toolRegistry: StudioPiToolRegistryHandle
    readonly egressPolicy: EgressAuthorizationPolicy
    readonly principalId: string
    readonly operatorId: string
    readonly sessionId: string
    readonly taskScope: StudioTaskAuthorizationScope
    readonly onEpochChanged?: (newEpoch: string) => void
  }) {
    this.client = params.client
    this.storage = params.storage
    this.catalog = params.catalog
    this.driver = params.driver
    this.mockDriver = params.mockDriver
    this.runtime = params.runtime
    this.liveUiBridge = params.liveUiBridge
    this.toolRegistry = params.toolRegistry
    this.egressPolicy = params.egressPolicy
    this.principalId = params.principalId
    this.operatorId = params.operatorId
    this.sessionId = params.sessionId
    this.taskScope = params.taskScope
    this.onEpochChanged = params.onEpochChanged
  }

  static async create(
    options: StudioPiOrchestratorOptions,
  ): Promise<StudioPiAgentOrchestrator> {
    const storage = options.storage ?? new StudioAgentSessionStorage()
    const principalId = options.principalId ?? "researcher-studio-01"
    const operatorId = options.operatorId ?? "clinician-reviewer-01"
    const authorizationEpoch =
      options.authorizationEpoch ?? "studio-pi-epoch-1"
    const egressPolicy: EgressAuthorizationPolicy = options.egressPolicy ?? {
      allowedDestinations: ["local_loopback", "private_lan"],
      allowCloudText: false,
      allowCloudImages: false,
      requireExplicitMockOptIn: true,
    }
    const catalog = buildStudioDefaultCatalog(options.allowExplicitMock ?? false)
    const mockDriver = options.driver ? null : new MockModelDriver()
    const driver: ModelInferenceDriverPort = options.driver ?? mockDriver!
    const liveUiBridge = new StudioLiveUiBridge(options.liveUiAdapter ?? null)

    let orchestratorRef!: StudioPiAgentOrchestrator

    const initialScope: StudioTaskAuthorizationScope = {
      workspaceId: options.workspaceId,
      projectId: options.projectId,
      authorizationEpoch,
      principalId,
      sessionId: options.existingSessionId ?? "",
      taskIntent: options.taskIntent ?? "ask",
      pinnedVolumeRef: options.pinnedVolumeRef,
      pinnedSegmentationRef: options.pinnedSegmentationRef,
      commentId: null,
      deliveryId: null,
      commentGrantId: null,
      runId: null,
      allowedSegmentIds: [],
      roiBoundsIjk: null,
      liveUiSessionId: options.liveUiSessionId ?? null,
      allowLiveUiActions: options.allowLiveUiActions ?? false,
    }

    const getTaskScope = () =>
      orchestratorRef ? orchestratorRef.getTaskScope() : initialScope

    const buildPinnedRevisions = (scope: StudioTaskAuthorizationScope) => ({
      volume: `${scope.pinnedVolumeRef.id}@${scope.pinnedVolumeRef.revision}`,
      ...(scope.pinnedSegmentationRef
        ? {
            segmentation: `${scope.pinnedSegmentationRef.id}@${scope.pinnedSegmentationRef.revision}`,
          }
        : {}),
    })

    const identity: HostIdentityPort = {
      async resolveInitialScope(request) {
        const s = getTaskScope()
        return {
          workspaceId: request.workspaceId,
          principalId: request.principalId ?? principalId,
          actorRole: "imaging-researcher",
          authorizationEpoch: s.authorizationEpoch,
          pinnedRevisions: buildPinnedRevisions(s),
          domainAttributes: {
            projectId: s.projectId,
            studyName: options.studyName,
            taskIntent: s.taskIntent,
          },
        }
      },
      async refreshScope(session) {
        const s = getTaskScope()
        const status = orchestratorRef ? orchestratorRef.scopeStatus : "active"
        return {
          status,
          ...(orchestratorRef?.staleObservationReason
            ? { staleObservationReason: orchestratorRef.staleObservationReason }
            : {}),
          scope: {
            ...session.scope,
            workspaceId: s.workspaceId,
            authorizationEpoch: s.authorizationEpoch,
            pinnedRevisions: buildPinnedRevisions(s),
            domainAttributes: {
              ...session.scope.domainAttributes,
              projectId: s.projectId,
              taskIntent: s.taskIntent,
            },
          },
        }
      },
      async validateRebindScope(session, freshGrant: HostRebindGrant) {
        const nextEpoch = freshGrant.authorizationEpoch?.trim()
        if (!nextEpoch || freshGrant.grantToken.trim().length < 4) {
          return {
            status: "revoked",
            scope: session.scope,
            staleObservationReason: "invalid_rebind_grant",
          }
        }
        if (orchestratorRef) {
          orchestratorRef.applyReboundEpoch(nextEpoch)
        }
        const updatedScope = getTaskScope()
        return {
          status: "active",
          scope: {
            ...session.scope,
            workspaceId: updatedScope.workspaceId,
            authorizationEpoch: nextEpoch,
            pinnedRevisions: {
              ...buildPinnedRevisions(updatedScope),
              ...(freshGrant.pinnedRevisions ?? {}),
            },
            domainAttributes: {
              ...session.scope.domainAttributes,
              projectId: updatedScope.projectId,
              ...(freshGrant.domainAttributes ?? {}),
            },
          },
        }
      },
      async authorizeSessionAccess({ session, actorId, action }) {
        if (actorId === session.scope.principalId) return { allowed: true }
        if (action === "resolve_tool_approval" && actorId === operatorId) {
          return { allowed: true, reason: "delegated_clinical_reviewer" }
        }
        return { allowed: false, reason: "cross_actor_access_denied" }
      },
    }

    const toolRegistry = createStudioPiToolRegistry({
      client: options.client,
      getTaskScope,
      liveUiBridge,
      isReplayOrRestoreMode: () =>
        orchestratorRef ? orchestratorRef.replayOrRestoreMode : false,
      onAfterCoreWriteBeforePiPersist: (ev) => {
        if (orchestratorRef?.activeCrashHook) {
          orchestratorRef.activeCrashHook(ev)
        }
      },
      onReceiptPrecheck: (rec) => {
        orchestratorRef?.precheckLog.push(rec)
      },
    })

    const runtime = new AgentSessionRuntime({
      identity,
      storage,
      tools: toolRegistry.port,
      modelCatalog: catalog,
      driver,
      egressPolicy,
    })

    let sessionId: string
    if (options.existingSessionId) {
      const existing = await storage.loadSession(options.existingSessionId)
      if (!existing) {
        throw new AgentRuntimeError(
          "SESSION_NOT_FOUND",
          `Cannot restart Studio Pi orchestrator: session "${options.existingSessionId}" not found in isolated Agent store.`,
          { sessionId: options.existingSessionId },
        )
      }
      sessionId = existing.sessionId
    } else {
      const defaultModel = catalog.resolveDefaultModel()
      const created = await runtime.createSession({
        title: `${options.studyName} · Studio Pi 内置助手`,
        workspaceId: options.workspaceId,
        principalId,
        model: {
          providerId: defaultModel.providerId,
          modelId: defaultModel.modelId,
        },
        requestedThinkingLevel: "high",
      })
      sessionId = created.sessionId
    }

    const boundScope: StudioTaskAuthorizationScope = {
      ...initialScope,
      sessionId,
    }

    orchestratorRef = new StudioPiAgentOrchestrator({
      client: options.client,
      storage,
      catalog,
      driver,
      mockDriver,
      runtime,
      liveUiBridge,
      toolRegistry,
      egressPolicy,
      principalId,
      operatorId,
      sessionId,
      taskScope: boundScope,
      onEpochChanged: options.onEpochChanged,
    })

    return orchestratorRef
  }

  /**
   * Simulates a cold Pi process restart using ONLY the persisted isolated Agent
   * session snapshot (separate from Core SQLite).
   */
  static async restartFromSnapshot(params: {
    readonly snapshot: StudioAgentSessionStoreSnapshot
    readonly sessionId: string
    readonly client: MedicalSpatialClient
    readonly workspaceId: string
    readonly projectId: string
    readonly studyName: string
    readonly pinnedVolumeRef: ArtifactRef
    readonly pinnedSegmentationRef: ArtifactRef | null
    readonly authorizationEpoch?: string
    readonly taskIntent?: StudioTaskIntent
    readonly liveUiSessionId?: string | null
    readonly allowLiveUiActions?: boolean
    readonly liveUiAdapter?: StudioLiveUiSessionAdapter | null
    readonly allowExplicitMock?: boolean
    readonly onEpochChanged?: (nextEpoch: string) => void
  }): Promise<StudioPiAgentOrchestrator> {
    const restoredStorage = StudioAgentSessionStorage.fromSnapshot(
      params.snapshot,
    )
    const persistedSession = await restoredStorage.loadSession(params.sessionId)
    return StudioPiAgentOrchestrator.create({
      client: params.client,
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      studyName: params.studyName,
      pinnedVolumeRef: params.pinnedVolumeRef,
      pinnedSegmentationRef: params.pinnedSegmentationRef,
      authorizationEpoch:
        params.authorizationEpoch ??
        persistedSession?.scope.authorizationEpoch ??
        "studio-pi-epoch-1",
      taskIntent: params.taskIntent ?? "edit",
      liveUiSessionId: params.liveUiSessionId ?? null,
      allowLiveUiActions: params.allowLiveUiActions ?? false,
      liveUiAdapter: params.liveUiAdapter ?? null,
      storage: restoredStorage,
      existingSessionId: params.sessionId,
      allowExplicitMock: params.allowExplicitMock ?? false,
      onEpochChanged: params.onEpochChanged,
    })
  }

  getTaskScope(): StudioTaskAuthorizationScope {
    return { ...this.taskScope }
  }

  updateTaskScope(patch: Partial<StudioTaskAuthorizationScope>): void {
    this.taskScope = {
      ...this.taskScope,
      ...patch,
      sessionId: this.sessionId,
    }
    this.toolRegistry.invalidateDiscoveryCache()
  }

  setReplayOrRestoreMode(enabled: boolean): void {
    this.replayOrRestoreMode = enabled
  }

  private applyReboundEpoch(nextEpoch: string): void {
    this.scopeStatus = "active"
    this.staleObservationReason = undefined
    this.taskScope = {
      ...this.taskScope,
      authorizationEpoch: nextEpoch,
    }
    this.onEpochChanged?.(nextEpoch)
  }

  private async withExecutionLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.executionLock
    let release!: () => void
    this.executionLock = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }

  async readState(): Promise<{
    readonly session: DurableSessionRecord
    readonly events: readonly AgentSessionEvent[]
    readonly compactions: readonly ContextCompactionSnapshot[]
    readonly receipts: readonly ToolExecutionReceipt[]
  }> {
    const session = await this.runtime.getSession(this.sessionId)
    const { events } = await this.storage.listEventsSince(this.sessionId, 0)
    const compactions = await this.storage.listCompactionSnapshots(
      this.sessionId,
    )
    const receipts = await this.storage.listToolReceipts(this.sessionId)
    return { session, events, compactions, receipts }
  }

  async listAuthorizedToolNames(): Promise<readonly string[]> {
    const session = await this.runtime.getSession(this.sessionId)
    const tools = await this.toolRegistry.listAllAuthorizedTools(session.scope)
    return tools.map((t) => t.name)
  }

  private evaluateCurrentModelEgress(
    session: DurableSessionRecord,
    requireImages = false,
  ): { readonly allowed: boolean; readonly reason: string | null } {
    try {
      const model = this.catalog.resolveModel({
        providerId: session.modelSelection.providerId,
        modelId: session.modelSelection.modelId,
      })
      evaluateEgressPolicy({
        model,
        policy: this.egressPolicy,
        hasImagePayload: requireImages,
        hasTools: true,
        requireTools: true,
        explicitMockEnabled: this.catalog.explicitMockEnabled,
      })
      return { allowed: true, reason: null }
    } catch (err) {
      return {
        allowed: false,
        reason: err instanceof Error ? err.message : String(err),
      }
    }
  }

  /**
   * Re-verifies project scope, authorization epoch, model egress/capabilities,
   * live UI session binding, and stale observation invalidation on project
   * switch, epoch rotation, model switch, compaction, or reconnect.
   */
  async reverifyScope(
    trigger:
      | "project_switch"
      | "epoch_rotation"
      | "model_switch"
      | "compaction"
      | "reconnect",
  ): Promise<ScopeReverificationReport> {
    this.toolRegistry.invalidateDiscoveryCache()
    const before = await this.runtime.getSession(this.sessionId)
    const invalidBefore = before.observations.filter((o) => !o.valid).length

    await this.runtime.resumeFromSequence(this.sessionId, before.sequence)
    const after = await this.runtime.getSession(this.sessionId)
    const invalidAfter = after.observations.filter((o) => !o.valid).length

    const egress = this.evaluateCurrentModelEgress(after, false)
    const liveUi = this.liveUiBridge.verifyBinding(this.taskScope)

    return {
      trigger,
      ok:
        after.scopeStatus === "active" &&
        after.status !== "awaiting_rebind" &&
        egress.allowed,
      scopeStatus: after.scopeStatus,
      workspaceId: after.scope.workspaceId,
      projectId: this.taskScope.projectId,
      authorizationEpoch: after.scope.authorizationEpoch,
      invalidatedObservationCount: Math.max(0, invalidAfter - invalidBefore),
      egressAllowed: egress.allowed,
      egressReason: egress.reason,
      liveUiAvailable: liveUi.ok,
      liveUiReason: liveUi.reason ?? null,
    }
  }

  async switchProject(params: {
    readonly projectId: string
    readonly pinnedVolumeRef: ArtifactRef
    readonly pinnedSegmentationRef: ArtifactRef | null
    readonly newAuthorizationEpoch: string
  }): Promise<ScopeReverificationReport> {
    this.staleObservationReason = "project_switched"
    this.taskScope = {
      ...this.taskScope,
      projectId: params.projectId,
      pinnedVolumeRef: params.pinnedVolumeRef,
      pinnedSegmentationRef: params.pinnedSegmentationRef,
      authorizationEpoch: params.newAuthorizationEpoch,
      commentId: null,
      deliveryId: null,
      commentGrantId: null,
      runId: null,
      allowedSegmentIds: [],
      roiBoundsIjk: null,
      // Explicitly drop old live UI session binding across project switch
      liveUiSessionId: null,
    }
    this.toolRegistry.invalidateDiscoveryCache()
    this.onEpochChanged?.(params.newAuthorizationEpoch)
    return this.reverifyScope("project_switch")
  }

  async expireAuthorization(
    reason = "authorization_epoch_expired",
  ): Promise<ScopeReverificationReport> {
    this.scopeStatus = "expired"
    this.staleObservationReason = reason
    this.toolRegistry.invalidateDiscoveryCache()
    return this.reverifyScope("epoch_rotation")
  }

  async rebindAuthorization(params: {
    readonly grantToken: string
    readonly authorizationEpoch: string
    readonly actorId?: string
    readonly liveUiSessionId?: string | null
  }): Promise<DurableSessionRecord> {
    const rebound = await this.runtime.rebindScope(
      this.sessionId,
      {
        grantToken: params.grantToken,
        authorizationEpoch: params.authorizationEpoch,
        ...(params.actorId ? { actorId: params.actorId } : {}),
      },
      params.actorId ? { actorId: params.actorId } : undefined,
    )
    this.toolRegistry.invalidateDiscoveryCache()
    if (params.liveUiSessionId !== undefined) {
      this.taskScope = {
        ...this.taskScope,
        liveUiSessionId: params.liveUiSessionId,
      }
    }
    return rebound
  }

  async selectModel(params: {
    readonly providerId: string
    readonly modelId: string
    readonly requestedThinkingLevel?: ThinkingLevel
  }): Promise<{
    readonly selection: DurableSessionRecord["modelSelection"]
    readonly verification: ScopeReverificationReport
  }> {
    const selection = await this.runtime.selectModel(this.sessionId, {
      providerId: params.providerId,
      modelId: params.modelId,
      ...(params.requestedThinkingLevel
        ? { requestedThinkingLevel: params.requestedThinkingLevel }
        : {}),
    })
    const verification = await this.reverifyScope("model_switch")
    return { selection, verification }
  }

  async compactAndReverify(
    keepRecentMessages = 1,
  ): Promise<{
    readonly snapshot: ContextCompactionSnapshot
    readonly verification: ScopeReverificationReport
  }> {
    const snapshot = await this.runtime.compactSession(this.sessionId, {
      trigger: "manual",
      keepRecentMessages,
      instructions:
        "Preserve pinned volume/segmentation revisions, runId, and Core operation receipts.",
    })
    const verification = await this.reverifyScope("compaction")
    return { snapshot, verification }
  }

  /**
   * Validates reconnect parameters against the authoritative Pi session and
   * active authorization epoch, rejecting mismatched sessionId, projectId,
   * stale epoch, or unauthorized actorId.
   */
  async validateReconnect(params: {
    readonly sessionId: string
    readonly projectId: string
    readonly authorizationEpoch: string
    readonly actorId?: string
  }): Promise<{ readonly ok: true; readonly session: DurableSessionRecord }> {
    if (params.sessionId !== this.sessionId) {
      throw new AgentRuntimeError(
        "SESSION_NOT_FOUND",
        `Reconnect rejected: unknown sessionId "${params.sessionId}".`,
        { sessionId: params.sessionId },
      )
    }
    const session = await this.runtime.getSession(
      this.sessionId,
      params.actorId ? { actorId: params.actorId } : undefined,
    )
    if (params.projectId !== this.taskScope.projectId) {
      throw new AgentRuntimeError(
        "INVALID_REBIND_SCOPE",
        `Reconnect rejected: projectId "${params.projectId}" does not match authorized project "${this.taskScope.projectId}".`,
        {
          requestedProjectId: params.projectId,
          authorizedProjectId: this.taskScope.projectId,
        },
      )
    }
    if (
      session.scopeStatus !== "active" ||
      session.status === "awaiting_rebind"
    ) {
      throw new AgentRuntimeError(
        "SESSION_AWAITING_REBIND",
        "Reconnect rejected: session authorization is expired or awaiting explicit rebind.",
        {
          scopeStatus: session.scopeStatus,
          authorizationEpoch: session.scope.authorizationEpoch,
        },
      )
    }
    if (params.authorizationEpoch !== session.scope.authorizationEpoch) {
      throw new AgentRuntimeError(
        "INVALID_REBIND_SCOPE",
        `Reconnect rejected: stale authorizationEpoch "${params.authorizationEpoch}" (active: "${session.scope.authorizationEpoch}").`,
        {
          staleEpoch: params.authorizationEpoch,
          activeEpoch: session.scope.authorizationEpoch,
        },
      )
    }
    return { ok: true, session }
  }

  async stop(reason = "operator_stopped_mid_run"): Promise<void> {
    this.stoppedMidRun = true
    await this.runtime.stop(this.sessionId, reason)
    if (this.taskScope.runId && !this.activeRunCompleted) {
      const pc = this.client.projects.open(this.taskScope.projectId, {
        workspaceId: this.taskScope.workspaceId,
      })
      try {
        const inspected = await pc.runs.inspect(this.taskScope.runId, {
          includeEvents: false,
        })
        if (inspected.run.status === "running") {
          await pc.runs.cancel({
            runId: this.taskScope.runId,
            reason,
            idempotencyKey: `pi-stop-${this.taskScope.runId}-${Date.now()}`,
          })
        }
      } catch {
        // Run may already be terminal or unit mock without inspect
      }
    }
  }

  async invokeLiveUiTool(
    toolName: "ui.getViewState" | "ui.viewerSnapshot" | "ui.focusAnchor",
    args: Record<string, unknown> = {},
  ): Promise<unknown> {
    const session = await this.runtime.getSession(this.sessionId)
    const tool = await this.toolRegistry.port.getTool(toolName, session.scope)
    if (!tool) {
      throw new StudioUiBridgeError(
        "UI_SESSION_UNAVAILABLE",
        `Live UI tool "${toolName}" is not registered for the current task scope.`,
      )
    }
    const res = await tool.execute(args, {
      sessionId: this.sessionId,
      turnId: `live-ui-${Date.now()}`,
      toolCallId: `live-ui-call-${Date.now()}`,
      idempotencyKey: `live-ui-${toolName}-${Date.now()}`,
      scope: session.scope,
    })
    return res.output
  }

  /**
   * Reconnect recovery helper: queries Core for deliveries belonging to this
   * session that still require execution or resumption — pending deliveries
   * targeted at this session AND already-claimed deliveries owned by this
   * session — deduplicated by `deliveryId`.
   */
  async listRecoverableDeliveries(options?: {
    readonly commentId?: string
    readonly intent?: "ask" | "edit"
    readonly signal?: AbortSignal
  }): Promise<readonly CommentDeliveryListItem[]> {
    const pc = this.client.projects.open(this.taskScope.projectId, {
      workspaceId: this.taskScope.workspaceId,
    })
    const common = {
      ...(options?.commentId ? { commentId: options.commentId } : {}),
      ...(options?.intent ? { intent: options.intent } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    }
    const [pendingRes, claimedRes] = await callDeliveryPreflight(
      "listRecoverableDeliveries",
      this.sessionId,
      () =>
        Promise.all([
          pc.comments.listDeliveries({
            ...common,
            targetSessionId: this.sessionId,
            deliveryStatus: "pending",
          }),
          pc.comments.listDeliveries({
            ...common,
            claimedBySessionId: this.sessionId,
            deliveryStatus: "claimed",
          }),
        ]),
      { signal: options?.signal },
    )
    const isRevoked = (item: CommentDeliveryListItem): boolean =>
      item.delivery.grantStatus === "revoked" || item.grant?.status === "revoked"
    const byDeliveryId = new Map<string, CommentDeliveryListItem>()
    // Prefer claimed records first if a delivery transitioned between the two queries
    for (const item of claimedRes.items) {
      if (
        !isRevoked(item) &&
        item.delivery.claimedBySessionId === this.sessionId
      ) {
        byDeliveryId.set(item.delivery.deliveryId, item)
      }
    }
    for (const item of pendingRes.items) {
      if (
        !isRevoked(item) &&
        !byDeliveryId.has(item.delivery.deliveryId) &&
        item.delivery.targetSessionId === this.sessionId
      ) {
        byDeliveryId.set(item.delivery.deliveryId, item)
      }
    }
    return Array.from(byDeliveryId.values())
  }

  private buildNonExecutingOutcome(
    input: SpatialCommentTaskInput,
    status: SpatialCommentNonExecutingStatus,
    details: {
      readonly claimedBySessionId?: string | null
      readonly targetSessionId?: string | null
      readonly existingReplyId?: string | null
      readonly replyId?: string | null
      readonly candidateRef?: ArtifactRef | null
      readonly reviewId?: string | null
    } = {},
  ): SpatialCommentTaskOutcome {
    const metrics = this.toolRegistry.getMetrics()
    return {
      status,
      deliveryId: input.deliveryId,
      commentId: input.commentId,
      runId: "",
      intent: input.intent,
      claimedBySessionId: details.claimedBySessionId ?? null,
      targetSessionId: details.targetSessionId ?? null,
      existingReplyId: details.existingReplyId ?? null,
      observedSlices: [],
      observationIds: [],
      observationPixelsTotal: metrics.observationPixelsTotal,
      draftId: null,
      candidateRef: details.candidateRef ?? null,
      reviewId: details.reviewId ?? null,
      review: null,
      replyId: details.replyId ?? details.existingReplyId ?? null,
      authorizationId: null,
      verificationEvidence: null,
      coreReceiptPrechecks: [],
      replayedFromCoreReceiptCount: 0,
      duplicateCoreWrites: 0,
      metrics,
    }
  }

  private recordAlreadyRepliedSummary(
    input: SpatialCommentTaskInput,
    details: {
      readonly replyId: string | null
      readonly candidateRef?: ArtifactRef | null
      readonly reviewId?: string | null
      readonly repliedAt?: string | null
    },
  ): void {
    this.storage.recordHandledDelivery({
      deliveryId: input.deliveryId,
      commentId: input.commentId,
      intent: input.intent,
      runId: "",
      status: "completed",
      draftId: null,
      candidateRef: details.candidateRef ?? null,
      reviewId: details.reviewId ?? null,
      replyId: details.replyId,
      authorizationId: null,
      observationIds: [],
      completedAt: details.repliedAt ?? new Date().toISOString(),
    })
  }

  private classifyDeliveryForNonExecution(
    input: SpatialCommentTaskInput,
    delivery: CommentDeliveryRecord,
    grantStatus: string | undefined,
  ): SpatialCommentTaskOutcome | null {
    const effectiveGrantStatus = grantStatus ?? delivery.grantStatus
    if (delivery.deliveryStatus === "replied") {
      const existingReplyId = delivery.replyId ?? null
      this.recordAlreadyRepliedSummary(input, {
        replyId: existingReplyId,
        candidateRef: delivery.linkedCandidate ?? null,
        reviewId: delivery.linkedReviewId ?? null,
        repliedAt: delivery.repliedAt ?? null,
      })
      return this.buildNonExecutingOutcome(input, "already_replied", {
        claimedBySessionId: delivery.claimedBySessionId ?? null,
        targetSessionId: delivery.targetSessionId ?? null,
        existingReplyId,
        replyId: existingReplyId,
        candidateRef: delivery.linkedCandidate ?? null,
        reviewId: delivery.linkedReviewId ?? null,
      })
    }
    if (
      delivery.deliveryStatus === "cancelled" ||
      effectiveGrantStatus === "revoked"
    ) {
      return this.buildNonExecutingOutcome(input, "delivery_cancelled", {
        claimedBySessionId: delivery.claimedBySessionId ?? null,
        targetSessionId: delivery.targetSessionId ?? null,
        existingReplyId: delivery.replyId ?? null,
      })
    }
    if (
      delivery.deliveryStatus === "claimed" &&
      delivery.claimedBySessionId !== this.sessionId
    ) {
      return this.buildNonExecutingOutcome(input, "claimed_by_other_session", {
        claimedBySessionId: delivery.claimedBySessionId ?? null,
        targetSessionId: delivery.targetSessionId ?? null,
        existingReplyId: delivery.replyId ?? null,
      })
    }
    if (
      delivery.deliveryStatus === "pending" &&
      delivery.targetSessionId != null &&
      delivery.targetSessionId !== this.sessionId
    ) {
      return this.buildNonExecutingOutcome(
        input,
        "reassigned_to_other_session",
        {
          claimedBySessionId: delivery.claimedBySessionId ?? null,
          targetSessionId: delivery.targetSessionId ?? null,
          existingReplyId: delivery.replyId ?? null,
        },
      )
    }
    return null
  }

  private async resolveClaimConflictOutcome(
    pc: ReturnType<MedicalSpatialClient["projects"]["open"]>,
    input: SpatialCommentTaskInput,
    reason: ClaimConflictReason,
    errorDetails: Record<string, unknown>,
  ): Promise<SpatialCommentTaskOutcome> {
    // Best-effort re-inspect to capture authoritative latest ownership/reply metadata
    if (typeof pc.comments.inspectDelivery === "function") {
      try {
        const refreshed = await pc.comments.inspectDelivery(input.deliveryId)
        const classified = this.classifyDeliveryForNonExecution(
          input,
          refreshed.delivery,
          refreshed.grant?.status,
        )
        if (classified) {
          return classified
        }
      } catch {
        // Claim was already authoritatively rejected with 409; fall back to conflict details
      }
    }

    const claimedBySessionId = readNullableString(
      errorDetails.claimedBySessionId,
    )
    const targetSessionId = readNullableString(errorDetails.expectedSessionId)
    const existingReplyId = readNullableString(errorDetails.replyId)

    if (reason === "DELIVERY_ALREADY_REPLIED") {
      this.recordAlreadyRepliedSummary(input, {
        replyId: existingReplyId,
        repliedAt: readNullableString(errorDetails.repliedAt),
      })
      return this.buildNonExecutingOutcome(input, "already_replied", {
        claimedBySessionId,
        targetSessionId,
        existingReplyId,
        replyId: existingReplyId,
      })
    }
    if (reason === "DELIVERY_CANCELLED") {
      return this.buildNonExecutingOutcome(input, "delivery_cancelled", {
        claimedBySessionId,
        targetSessionId,
        existingReplyId,
      })
    }
    if (reason === "DELIVERY_ALREADY_CLAIMED") {
      return this.buildNonExecutingOutcome(input, "claimed_by_other_session", {
        claimedBySessionId,
        targetSessionId,
        existingReplyId,
      })
    }
    return this.buildNonExecutingOutcome(input, "reassigned_to_other_session", {
      claimedBySessionId,
      targetSessionId,
      existingReplyId,
    })
  }

  /**
   * Executes an authorized spatial comment task end-to-end against real Core:
   * - Fail-closed delivery inspection, per-session atomic claim, and run dedup
   * - Independent observation (montage + segmentation.inspect) without moving user slice
   * - Optional Python compute authorization request (`exec.requestAuthorization`)
   * - Bounded candidate draft edit + 4-pillar verification + `draft.submitReview` + `comment.reply`
   * - Receipt-first Core pre-check on recovery after simulated crash (`duplicateCoreWrites === 0`)
   */
  async executeSpatialCommentTask(
    input: SpatialCommentTaskInput,
  ): Promise<SpatialCommentTaskOutcome> {
    return this.withExecutionLock(() =>
      this.executeSpatialCommentTaskUnlocked(input),
    )
  }

  private async executeSpatialCommentTaskUnlocked(
    input: SpatialCommentTaskInput,
  ): Promise<SpatialCommentTaskOutcome> {
    this.stoppedMidRun = false
    this.activeRunCompleted = false
    this.precheckLog = []
    const dupWritesBefore =
      this.toolRegistry.getMetrics().coreDuplicateWriteCalls
    const prechecksBefore =
      this.toolRegistry.getMetrics().coreReceiptPrecheckHits

    // Enforce active scope before touching Core
    const currentSession = await this.runtime.getSession(this.sessionId)
    if (currentSession.status === "stopped") {
      throw new AgentRuntimeError(
        "SESSION_STOPPED",
        `Session "${this.sessionId}" is stopped.`,
        { sessionId: this.sessionId },
      )
    }
    if (
      this.scopeStatus !== "active" ||
      currentSession.status === "awaiting_rebind"
    ) {
      await this.reverifyScope("epoch_rotation")
      throw new AgentRuntimeError(
        "SESSION_AWAITING_REBIND",
        `Session "${this.sessionId}" authorization is expired; explicit rebind is required.`,
        { sessionId: this.sessionId, scopeStatus: this.scopeStatus },
      )
    }

    const pc = this.client.projects.open(this.taskScope.projectId, {
      workspaceId: this.taskScope.workspaceId,
    })

    // Step 0: Local deduplication in isolated Agent store (0 Core calls, 0 runs.create)
    const cachedDelivery = this.storage.getHandledDelivery(input.deliveryId)
    if (cachedDelivery && cachedDelivery.status === "completed") {
      return {
        status: "deduplicated",
        deliveryId: input.deliveryId,
        commentId: input.commentId,
        runId: cachedDelivery.runId,
        intent: input.intent,
        existingReplyId: cachedDelivery.replyId,
        observedSlices: input.observeSliceIndices ?? [],
        observationIds: cachedDelivery.observationIds,
        observationPixelsTotal:
          this.toolRegistry.getMetrics().observationPixelsTotal,
        draftId: cachedDelivery.draftId,
        candidateRef: cachedDelivery.candidateRef,
        reviewId: cachedDelivery.reviewId,
        review: null,
        replyId: cachedDelivery.replyId,
        authorizationId: cachedDelivery.authorizationId,
        verificationEvidence: null,
        coreReceiptPrechecks: [],
        replayedFromCoreReceiptCount: 0,
        duplicateCoreWrites: 0,
        metrics: this.toolRegistry.getMetrics(),
      }
    }

    // Step 1: Fail-closed delivery inspection (if implemented on client)
    if (typeof pc.comments.inspectDelivery === "function") {
      const delInspected = await callDeliveryPreflight(
        "inspectDelivery",
        input.deliveryId,
        () => pc.comments.inspectDelivery(input.deliveryId),
      )
      const preflightStop = this.classifyDeliveryForNonExecution(
        input,
        delInspected.delivery,
        delInspected.grant?.status,
      )
      if (preflightStop) {
        return preflightStop
      }
    }

    // Step 2: Atomic per-session claim / self-reclaim verification (fail-closed)
    let claimedDelivery: CommentDeliveryRecord | null = null
    try {
      const claimRes = await callDeliveryPreflight(
        "claimDelivery",
        input.deliveryId,
        () =>
          pc.comments.claimDelivery({
            deliveryId: input.deliveryId,
            sessionId: this.sessionId,
            idempotencyKey: `pi-claim-${input.deliveryId}-${this.sessionId}`,
          }),
      )
      claimedDelivery = claimRes?.delivery ?? null
    } catch (err) {
      if (err instanceof StudioUiBridgeError) {
        throw err
      }
      const info = inspectCoreError(err)
      const isConflict =
        info.httpStatus === 409 ||
        info.code === "REVISION_CONFLICT" ||
        info.code === "IDEMPOTENCY_CONFLICT"
      if (isConflict) {
        if (
          info.code !== "IDEMPOTENCY_CONFLICT" &&
          isClaimConflictReason(info.reason)
        ) {
          return this.resolveClaimConflictOutcome(
            pc,
            input,
            info.reason,
            info.details,
          )
        }
        const conflictKind =
          info.code === "IDEMPOTENCY_CONFLICT"
            ? "an idempotency conflict"
            : `409 conflict (${info.reason ?? info.code ?? "CONFLICT"})`
        throw new StudioUiBridgeError(
          "DELIVERY_CLAIM_CONFLICT",
          `Claiming delivery "${input.deliveryId}" failed with ${conflictKind}; refusing to create a research run.`,
          {
            retryable: false,
            deliveryId: input.deliveryId,
            sessionId: this.sessionId,
            causeCode: info.code,
            causeHttpStatus: info.httpStatus,
            causeDetails: info.details,
          },
        )
      }
      throw err
    }

    if (
      !claimedDelivery ||
      claimedDelivery.deliveryStatus !== "claimed" ||
      claimedDelivery.claimedBySessionId !== this.sessionId
    ) {
      throw new StudioUiBridgeError(
        "DELIVERY_CLAIM_CONFLICT",
        `Claim verification failed for delivery "${input.deliveryId}": expected deliveryStatus="claimed" and claimedBySessionId="${this.sessionId}".`,
        {
          retryable: false,
          deliveryId: input.deliveryId,
          sessionId: this.sessionId,
          actualDeliveryStatus: claimedDelivery?.deliveryStatus ?? null,
          actualClaimedBySessionId:
            claimedDelivery?.claimedBySessionId ?? null,
        },
      )
    }

    // Step 3: Fail-closed Core run dedup check (never mask 503/5xx/network errors)
    const existingRuns = await callDeliveryPreflight(
      "runs.list",
      input.deliveryId,
      () => pc.runs.list({ deliveryId: input.deliveryId }),
    )
    const completedRun = existingRuns.items.find(
      (r) => r.status === "completed",
    )
    if (completedRun) {
      const inspectedRun = await callDeliveryPreflight(
        "runs.inspect",
        completedRun.runId,
        () =>
          pc.runs.inspect(completedRun.runId, {
            includeEvents: true,
          }),
      )
      const reviewEvent = inspectedRun.events.find((e) => e.reviewId)
      const summary: HandledDeliverySummary = {
        deliveryId: input.deliveryId,
        commentId: input.commentId,
        intent: input.intent,
        runId: completedRun.runId,
        status: "completed",
        draftId: null,
        candidateRef: null,
        reviewId: reviewEvent?.reviewId ?? null,
        replyId: claimedDelivery.replyId ?? null,
        authorizationId: null,
        observationIds: [],
        completedAt: completedRun.completedAt ?? new Date().toISOString(),
      }
      this.storage.recordHandledDelivery(summary)
      return {
        status: "deduplicated",
        deliveryId: input.deliveryId,
        commentId: input.commentId,
        runId: completedRun.runId,
        intent: input.intent,
        claimedBySessionId: this.sessionId,
        targetSessionId: claimedDelivery.targetSessionId ?? this.sessionId,
        existingReplyId: claimedDelivery.replyId ?? null,
        observedSlices: input.observeSliceIndices ?? [],
        observationIds: [],
        observationPixelsTotal:
          this.toolRegistry.getMetrics().observationPixelsTotal,
        draftId: null,
        candidateRef: null,
        reviewId: reviewEvent?.reviewId ?? null,
        review: null,
        replyId: claimedDelivery.replyId ?? null,
        authorizationId: null,
        verificationEvidence: null,
        coreReceiptPrechecks: [],
        replayedFromCoreReceiptCount: 1,
        duplicateCoreWrites: 0,
        metrics: this.toolRegistry.getMetrics(),
      }
    }

    // Step 4: Create/attach Core ResearchRun (reachable only after verified claim + dedup)
    const inputRevisions = [
      {
        role: "volume" as const,
        artifact: this.taskScope.pinnedVolumeRef,
      },
      ...(this.taskScope.pinnedSegmentationRef
        ? [
            {
              role: "segmentation" as const,
              artifact: this.taskScope.pinnedSegmentationRef,
            },
          ]
        : []),
    ]
    const runRes = await pc.runs.create({
      runId: `run-pi-${input.deliveryId}`,
      title:
        input.title ??
        `Studio Pi ${input.intent === "edit" ? "协作精修" : "独立观察"} (${input.commentId})`,
      ...(input.question ? { question: input.question } : {}),
      inputRevisions,
      commentId: input.commentId,
      deliveryId: input.deliveryId,
      idempotencyKey: `pi-run-${input.deliveryId}`,
    })
    const runId = runRes.run.runId

    // Bind task scope for this delivery
    this.updateTaskScope({
      taskIntent: input.intent,
      commentId: input.commentId,
      deliveryId: input.deliveryId,
      commentGrantId: input.commentGrantId ?? null,
      runId,
      allowedSegmentIds: input.targetSegmentId ? [input.targetSegmentId] : [],
      roiBoundsIjk: input.roiBoundsIjk ?? null,
    })

    // Configure simulated crash hook if requested
    this.activeCrashHook = input.simulateCrashAfterTool
      ? (ev) => {
          if (ev.toolName === input.simulateCrashAfterTool) {
            throw new SimulatedPiProcessCrashError({
              crashedAfterTool: ev.toolName,
              idempotencyKey: ev.idempotencyKey,
              committedCoreExternalReceiptId: ev.externalReceiptId,
              committedCoreOutput: ev.output,
            })
          }
        }
      : null

    const observationIds: string[] = []
    const observeSlices = input.observeSliceIndices ?? [12, 13, 14, 15, 16]
    let draftId: string | null = null
    let candidateRef: ArtifactRef | null = null
    let reviewId: string | null = null
    let reviewRecord: ReviewRequestRecord | null = null
    let replyId: string | null = null
    let authorizationId: string | null = null
    let verificationEvidence: VerificationEvidenceBundle | null = null

    const buildStoppedOutcome = (): SpatialCommentTaskOutcome => {
      const m = this.toolRegistry.getMetrics()
      return {
        status: "stopped",
        deliveryId: input.deliveryId,
        commentId: input.commentId,
        runId,
        intent: input.intent,
        observedSlices: observeSlices,
        observationIds,
        observationPixelsTotal: m.observationPixelsTotal,
        draftId,
        candidateRef,
        reviewId,
        review: reviewRecord,
        replyId,
        authorizationId,
        verificationEvidence,
        coreReceiptPrechecks: [...this.precheckLog],
        replayedFromCoreReceiptCount:
          m.coreReceiptPrecheckHits - prechecksBefore,
        duplicateCoreWrites: m.coreDuplicateWriteCalls - dupWritesBefore,
        metrics: m,
      }
    }

    try {
      // 2. Step A: Independent Observation (montage + segmentation.inspect)
      const montageKey = `${input.deliveryId}-obs-montage`
      const inspectKey = `${input.deliveryId}-obs-seg-inspect`
      if (this.mockDriver) {
        this.mockDriver.enqueueResponse({
          assistantText: `独立观察切片 ${observeSlices.join(",")} 并核对目标分割统计。`,
          toolCalls: [
            {
              callId: "call-obs-montage",
              name: "image.montage",
              arguments: {
                volume: this.taskScope.pinnedVolumeRef,
                ...(this.taskScope.pinnedSegmentationRef
                  ? { segmentation: this.taskScope.pinnedSegmentationRef }
                  : {}),
                plane: "axial",
                sliceIndices: observeSlices,
              },
              idempotencyKey: montageKey,
            },
            ...(this.taskScope.pinnedSegmentationRef
              ? [
                  {
                    callId: "call-obs-inspect",
                    name: "segmentation.inspect",
                    arguments: {
                      segmentation: this.taskScope.pinnedSegmentationRef,
                    },
                    idempotencyKey: inspectKey,
                  },
                ]
              : []),
          ],
        })
      }

      const obsTurn: TurnReceipt = await this.runtime.submitTurn(
        this.sessionId,
        {
          message: `独立观察空间评论 ${input.commentId}（切片 ${observeSlices.join(",")}），不打断用户当前阅片。`,
          requireTools: true,
        },
      )
      for (const receiptId of obsTurn.toolReceiptIds) {
        const allReceipts = await this.storage.listToolReceipts(this.sessionId)
        const rec = allReceipts.find((r) => r.receiptId === receiptId)
        if (rec?.externalReceiptId && rec.toolName === "image.montage") {
          observationIds.push(rec.externalReceiptId)
        }
      }

      if (this.stoppedMidRun) {
        return buildStoppedOutcome()
      }

      // 3. Optional Python compute authorization request (strictly independent of medical approval!)
      if (input.intent === "edit" && input.computeRequest) {
        const execAuthKey = `${input.deliveryId}-exec-auth`
        if (this.mockDriver) {
          this.mockDriver.enqueueResponse({
            assistantText: "发起单次隔离 Python 研究计算授权申请（独立于医学修订批准）。",
            toolCalls: [
              {
                callId: "call-exec-auth",
                name: "exec.requestAuthorization",
                arguments: {
                  runId: input.computeRequest.runId ?? runId,
                  purpose: input.computeRequest.purpose,
                  codeSource: input.computeRequest.codeSource,
                  expectedOutputs: input.computeRequest.expectedOutputs,
                  environmentLock: input.computeRequest.environmentLock,
                  inputScope: input.computeRequest.inputScope,
                  ...(input.computeRequest.resourceBudget
                    ? { resourceBudget: input.computeRequest.resourceBudget }
                    : {}),
                },
                idempotencyKey: execAuthKey,
              },
            ],
          })
        }
        const execAuthTurn = await this.runtime.submitTurn(this.sessionId, {
          message: `申请单次隔离计算许可：${input.computeRequest.purpose}`,
          requireTools: true,
        })
        const allReceipts = await this.storage.listToolReceipts(this.sessionId)
        const authReceipt = allReceipts.find((r) =>
          execAuthTurn.toolReceiptIds.includes(r.receiptId),
        )
        const authOut = authReceipt?.output as
          | { authorization?: { authorizationId?: string } }
          | undefined
        authorizationId =
          authOut?.authorization?.authorizationId ?? `auth-${execAuthKey}`
        if (this.stoppedMidRun) {
          return buildStoppedOutcome()
        }
      }

      // 4. Bounded candidate draft edit + 4-pillar verification + submitReview
      if (
        input.intent === "edit" &&
        !input.noChangeNeeded &&
        input.patchInstruction &&
        this.taskScope.pinnedSegmentationRef
      ) {
        const draftCreateKey = `${input.deliveryId}-draft-create`
        const stableDraftId = `draft-${draftCreateKey}`
        if (this.mockDriver) {
          this.mockDriver.enqueueResponse({
            assistantText: "基于固定修订创建候选草稿。",
            toolCalls: [
              {
                callId: "call-draft-create",
                name: "draft.create",
                arguments: {
                  base: this.taskScope.pinnedSegmentationRef,
                  draftId: stableDraftId,
                  ...(input.commentGrantId
                    ? { commentGrantId: input.commentGrantId }
                    : {}),
                },
                idempotencyKey: draftCreateKey,
              },
            ],
          })
        }
        await this.runtime.submitTurn(this.sessionId, {
          message: "从固定分割修订创建有界候选草稿。",
          requireTools: true,
        })
        draftId = stableDraftId
        if (this.stoppedMidRun) {
          return buildStoppedOutcome()
        }

        // Preserve stable original draft.base head so crash recovery BEFORE runs.recordStep
        // triggers resource-level precheck & preserves Core's exact original idempotency inputHash!
        const draftInspected = await pc.drafts.inspect(draftId)
        const expectedHead = draftInspected.draft.base

        // Apply bounded ROI patch
        const draftPatchKey = `${input.deliveryId}-draft-patch`
        if (this.mockDriver) {
          this.mockDriver.enqueueResponse({
            assistantText: "在授权 ROI 范围内应用有界候选补丁。",
            toolCalls: [
              {
                callId: "call-draft-patch",
                name: "draft.applyPatch",
                arguments: {
                  draftId,
                  expectedHead,
                  segmentId: input.patchInstruction.segmentId,
                  ...(input.patchInstruction.bboxIjk
                    ? { bboxIjk: input.patchInstruction.bboxIjk }
                    : {}),
                  ...(input.patchInstruction.expectedBeforeDigestSha256
                    ? {
                        expectedBeforeDigestSha256:
                          input.patchInstruction.expectedBeforeDigestSha256,
                      }
                    : {}),
                  ...(input.patchInstruction.expectedBeforeBitsBase64
                    ? {
                        expectedBeforeBitsBase64:
                          input.patchInstruction.expectedBeforeBitsBase64,
                      }
                    : {}),
                  ...(input.patchInstruction.patchEncoding
                    ? { patchEncoding: input.patchInstruction.patchEncoding }
                    : {}),
                  ...(input.patchInstruction.payloadBase64
                    ? { payloadBase64: input.patchInstruction.payloadBase64 }
                    : {}),
                  ...(input.patchInstruction.xorBitsBase64
                    ? { xorBitsBase64: input.patchInstruction.xorBitsBase64 }
                    : {}),
                  ...(input.patchInstruction.segmentPatches
                    ? { segmentPatches: input.patchInstruction.segmentPatches }
                    : {}),
                  ...(input.patchInstruction.roiIjk
                    ? { roiIjk: input.patchInstruction.roiIjk }
                    : input.roiBoundsIjk
                      ? { roiIjk: input.roiBoundsIjk }
                      : {}),
                  ...(input.patchInstruction.allowedSegmentIds
                    ? {
                        allowedSegmentIds:
                          input.patchInstruction.allowedSegmentIds,
                      }
                    : {}),
                  ...(input.commentGrantId
                    ? { commentGrantId: input.commentGrantId }
                    : {}),
                },
                idempotencyKey: draftPatchKey,
              },
            ],
          })
        }
        await this.runtime.submitTurn(this.sessionId, {
          message: "在授权 ROI 与目标对象内写入候选补丁。",
          requireTools: true,
        })

        // Refresh authoritative candidate head from Core
        const afterPatchDraft = await pc.drafts.inspect(draftId)
        candidateRef = afterPatchDraft.draft.head
        if (this.stoppedMidRun) {
          return buildStoppedOutcome()
        }

        // 4-Pillar Verification via observation.bundle(mode="verification") + reviews.validateCandidate
        const verifyKey = `${input.deliveryId}-verify-bundle`
        const verifySliceIndex =
          input.patchInstruction.bboxIjk?.[4] ??
          observeSlices[Math.floor(observeSlices.length / 2)] ??
          14
        if (this.mockDriver) {
          this.mockDriver.enqueueResponse({
            assistantText: "执行基线与候选的四支柱独立核验。",
            toolCalls: [
              {
                callId: "call-verify-bundle",
                name: "observation.bundle",
                arguments: {
                  mode: "verification",
                  volume: this.taskScope.pinnedVolumeRef,
                  segmentation: candidateRef,
                  baselineSegmentation: this.taskScope.pinnedSegmentationRef,
                  draftId,
                  ...(input.roiBoundsIjk ? { roiIjk: input.roiBoundsIjk } : {}),
                  items: [
                    {
                      itemId: `verify-diff-${input.deliveryId}`,
                      kind: "history.diff",
                      from: this.taskScope.pinnedSegmentationRef,
                      to: candidateRef,
                    },
                    {
                      itemId: `verify-overlay-${input.deliveryId}`,
                      kind: "segmentation.overlay",
                      plane: "axial",
                      sliceIndex: verifySliceIndex,
                      segmentIds: [input.patchInstruction.segmentId],
                    },
                  ],
                },
                idempotencyKey: verifyKey,
              },
            ],
          })
        }
        const verifyTurn = await this.runtime.submitTurn(this.sessionId, {
          message: "对候选修订执行四支柱核验（变更范围、空间映射、完整性、越界检查）。",
          requireTools: true,
        })
        const verifyReceipts = await this.storage.listToolReceipts(
          this.sessionId,
        )
        const verifyRec = verifyReceipts.find((r) =>
          verifyTurn.toolReceiptIds.includes(r.receiptId),
        )
        if (verifyRec?.output) {
          verificationEvidence = extractVerificationEvidence(
            verifyRec.output as ObservationBundleOutput,
          )
        }

        const validation = await pc.reviews.validateCandidate({
          candidate: candidateRef,
          draftId,
        })
        if (this.stoppedMidRun) {
          return buildStoppedOutcome()
        }

        // Submit review (human verdict remains strictly human-only!)
        const submitReviewKey = `${input.deliveryId}-draft-submit-review`
        if (this.mockDriver) {
          this.mockDriver.enqueueResponse({
            assistantText: "已通过四支柱校验，提交候选供人工原位审核（助手无批准权）。",
            toolCalls: [
              {
                callId: "call-submit-review",
                name: "draft.submitReview",
                arguments: {
                  draftId,
                  expectedCandidate: candidateRef,
                  validationId: validation.validationId,
                  expectedContentHash: validation.contentHash,
                  ...(verificationEvidence ? { verificationEvidence } : {}),
                  ...(input.commentGrantId
                    ? { commentGrantId: input.commentGrantId }
                    : {}),
                  note: "Studio Pi bounded candidate ready for human medical review.",
                },
                idempotencyKey: submitReviewKey,
              },
            ],
          })
        }
        await this.runtime.submitTurn(this.sessionId, {
          message: "提交有界候选进入人工审核队列。",
          requireTools: true,
        })

        // Look up authoritative review record from Core
        const reviewsList = await pc.reviews.list({ draftId })
        reviewRecord = reviewsList.items[0] ?? null
        reviewId = reviewRecord?.reviewId ?? null
        if (this.stoppedMidRun) {
          return buildStoppedOutcome()
        }
      }

      // 5. Post comment.reply linking observation, candidate, and reviewId
      const replyKey = `${input.deliveryId}-comment-reply`
      if (this.mockDriver) {
        this.mockDriver.enqueueResponse({
          assistantText: "已回复空间评论并关联观察证据与审核请求。",
          toolCalls: [
            {
              callId: "call-comment-reply",
              name: "comment.reply",
              arguments: {
                commentId: input.commentId,
                ...(input.commentGrantId
                  ? { commentGrantId: input.commentGrantId }
                  : {}),
                deliveryId: input.deliveryId,
                message:
                  input.replyMessage ??
                  (reviewId
                    ? `已完成切片 ${observeSlices.join(",")} 独立观察，生成有界候选 ${candidateRef?.id}@${candidateRef?.revision} 并提交人工审核 (${reviewId})。`
                    : `已完成切片 ${observeSlices.join(",")} 独立观察（只读回复，未修改掩膜）。`),
                observationIds,
                ...(candidateRef ? { candidate: candidateRef } : {}),
                ...(reviewId ? { reviewId } : {}),
                ...(input.noChangeNeeded ? { noChangeNeeded: true } : {}),
              },
              idempotencyKey: replyKey,
            },
          ],
        })
      }
      const replyTurn = await this.runtime.submitTurn(this.sessionId, {
        message: "回复空间评论并附上观察与审核引用。",
        requireTools: true,
      })
      const finalReceipts = await this.storage.listToolReceipts(this.sessionId)
      const replyReceipt = finalReceipts.find((r) =>
        replyTurn.toolReceiptIds.includes(r.receiptId),
      )
      const replyOut = replyReceipt?.output as
        | { reply?: { replyId?: string } }
        | undefined
      replyId = replyOut?.reply?.replyId ?? `reply-${replyKey}`

      // Complete run on Core (review verdict stays independently pending!)
      await pc.runs.complete({
        runId,
        status: "completed",
        terminalReason: reviewId
          ? `candidate_submitted_for_human_review:${reviewId}`
          : "observation_reply_completed",
        idempotencyKey: `pi-complete-${input.deliveryId}`,
      })
      this.activeRunCompleted = true

      const summary: HandledDeliverySummary = {
        deliveryId: input.deliveryId,
        commentId: input.commentId,
        intent: input.intent,
        runId,
        status: "completed",
        draftId,
        candidateRef,
        reviewId,
        replyId,
        authorizationId,
        observationIds,
        completedAt: new Date().toISOString(),
      }
      this.storage.recordHandledDelivery(summary)

      const metricsAfter = this.toolRegistry.getMetrics()
      return {
        status: "completed",
        deliveryId: input.deliveryId,
        commentId: input.commentId,
        runId,
        intent: input.intent,
        claimedBySessionId: this.sessionId,
        targetSessionId: claimedDelivery.targetSessionId ?? this.sessionId,
        existingReplyId: replyId,
        observedSlices: observeSlices,
        observationIds,
        observationPixelsTotal: metricsAfter.observationPixelsTotal,
        draftId,
        candidateRef,
        reviewId,
        review: reviewRecord,
        replyId,
        authorizationId,
        verificationEvidence,
        coreReceiptPrechecks: [...this.precheckLog],
        replayedFromCoreReceiptCount:
          metricsAfter.coreReceiptPrecheckHits - prechecksBefore,
        duplicateCoreWrites:
          metricsAfter.coreDuplicateWriteCalls - dupWritesBefore,
        metrics: metricsAfter,
      }
    } finally {
      this.activeCrashHook = null
    }
  }
}
