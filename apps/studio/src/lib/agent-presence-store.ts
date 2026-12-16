import {
  EXEC_AUTHORIZATION_EFFECT_NOTICE,
  type ArtifactRef,
  type ExecAuthorizationCard,
  type ExecDecision,
  type JobRecord,
  type ObservationPlane,
  type ResearchRunEventRecord,
  type ResearchRunLinkedJob,
  type ResearchRunRecord,
  type ResearchRunSnapshotData,
  type ResearchRunStatus,
  type ResearchRunStepStatus,
  type ReviewRequestRecord,
  type RunSseEventEnvelope,
  type RunSseResyncSnapshot,
  type Vec3,
} from "@medical-spatial/contracts"

export type AgentActivityPhase =
  | "idle"
  | "perceive"
  | "navigate"
  | "draft"
  | "compute"
  | "verify"
  | "approval"
  | "revert"

export type AgentConnectionState = "connected" | "reconnecting" | "resyncing"

export type AgentStopLifecycle = "none" | "stopping" | "stopped"

export const SLOW_ELAPSED_THRESHOLD_MS = 3_000
export const SLOW_STEP_PROMPT_THRESHOLD_MS = 15_000
export const DEFAULT_COALESCE_WINDOW_MS = 1_000
export const RECENT_STEPS_LIMIT = 6

export interface ObservedSliceThumbnail {
  readonly id: string
  readonly observationId: string
  readonly plane: ObservationPlane
  readonly sliceIndex: number
  readonly coveredSliceIndices: readonly number[]
  readonly imageAssetId: string | null
  readonly label: string
  readonly worldAnchorLPS: Vec3 | null
  readonly isCurrent: boolean
  readonly capturedAt: string
  readonly sequence: number
}

export interface PerceiveStatusSummary {
  readonly plane: ObservationPlane
  readonly sliceIndex: number
  readonly coveredSliceIndices: readonly number[]
  readonly readCount: number | null
  readonly totalCount: number | null
  readonly summaryText: string
  readonly observationId: string | null
}

export interface NavigateStatusSummary {
  readonly anchorId: string
  readonly label: string
  readonly sourceLabel: string
  readonly plane: ObservationPlane
  readonly sliceIndex: number
  readonly worldLPS: Vec3 | null
  readonly highlightedAtMs: number
}

export interface DraftActivitySummary {
  readonly targetLabel: string
  readonly scopeLabel: string
  readonly baselineRef: ArtifactRef | null
  readonly candidateRef: ArtifactRef | null
  readonly hasUnsavedWork: boolean
  readonly pendingCount: number
  readonly confirmedCount: number
}

export interface ComputeProgressSummary {
  readonly jobId: string | null
  readonly taskLabel: string
  readonly phaseLabel: string
  readonly completed: number | null
  readonly total: number | null
  readonly percent: number | null
  readonly hasReliableDenominator: boolean
}

export interface VerifyPillarStatus {
  readonly changeScope: "passed" | "failed" | "pending"
  readonly spatialMapping: "passed" | "failed" | "pending"
  readonly integrity: "passed" | "failed" | "pending"
  readonly boundaryCheck: "passed" | "failed" | "pending"
}

export interface VerifyActivitySummary {
  readonly candidateRef: ArtifactRef | null
  readonly summaryText: string
  readonly pillars: VerifyPillarStatus
  readonly volumeDeltaMl: number | null
  readonly outOfBoundsCount: number | null
  readonly failedChecks: readonly string[]
}

export interface RevertActivitySummary {
  readonly sourceRef: ArtifactRef | null
  readonly newDraftRef: ArtifactRef | null
  readonly summaryText: string
  readonly restoredAt: string
}

export interface ComputeAuthorizationPendingItem {
  readonly kind: "compute_authorization"
  readonly id: string
  readonly authorizationId: string
  readonly runId: string
  readonly title: string
  readonly purpose: string
  readonly expectedOutputKind: string
  readonly expectedOutputDescription: string
  readonly requestedBy: string
  readonly codeSha256: string
  readonly inputRevisions: readonly ArtifactRef[]
  readonly allowedSegments: readonly string[]
  readonly maxDurationMs: number
  readonly expiresAt: string
  readonly effectNotice: string
  readonly card: ExecAuthorizationCard
}

export interface MedicalReviewPendingItem {
  readonly kind: "medical_review"
  readonly id: string
  readonly reviewId: string
  readonly draftId: string
  readonly title: string
  readonly submittedBy: string
  readonly baselineRef: ArtifactRef
  readonly candidateRef: ArtifactRef
  readonly baseApprovedRef: ArtifactRef | null
  readonly contentHash: string
  readonly validationId: string
  readonly validationPassed: boolean
  readonly evidenceSummary: string
  readonly addedVoxels: number
  readonly removedVoxels: number
  readonly netVolumeDeltaMl: number
  readonly isBaselineStale: boolean
  readonly staleReason: string | null
  readonly review: ReviewRequestRecord
}

export type PendingApprovalItem =
  | ComputeAuthorizationPendingItem
  | MedicalReviewPendingItem

export interface AgentActivityStep {
  readonly id: string
  readonly runId: string
  readonly sequence: number
  readonly phase: Exclude<AgentActivityPhase, "idle">
  readonly eventKind: ResearchRunEventRecord["eventKind"]
  readonly operationId: string
  readonly stepStatus: ResearchRunStepStatus
  readonly label: string
  readonly detail: string | null
  readonly durationMs: number | null
  readonly createdAt: string
  readonly timestampMs: number
  readonly coalescedCount: number
  readonly receiptOperationId: string | null
  readonly outputs: readonly ArtifactRef[]
  readonly jobId: string | null
  readonly reviewId: string | null
  readonly errorCode: string | null
  readonly errorMessage: string | null
}

export interface SavedOutputReceipt {
  readonly id: string
  readonly kind: "artifact" | "receipt" | "observation" | "review"
  readonly label: string
  readonly artifactRef: ArtifactRef | null
  readonly receiptOperationId: string | null
  readonly operationId: string
  readonly confirmedAt: string
  readonly sequence: number
}

export interface UnsavedInFlightItem {
  readonly id: string
  readonly operationId: string
  readonly label: string
  readonly jobId: string | null
  readonly startedAt: string
  readonly sequence: number
}

export interface AgentPresenceState {
  readonly runId: string | null
  readonly runTitle: string | null
  readonly runStatus: ResearchRunStatus | null
  readonly terminalReason: string | null
  readonly connectionState: AgentConnectionState
  readonly mutatingActionsDisabled: boolean
  readonly stopLifecycle: AgentStopLifecycle
  readonly stopRequestedAtMs: number | null
  readonly rawPhase: AgentActivityPhase
  readonly displayPhase: AgentActivityPhase
  readonly phaseLabel: string
  readonly currentStepLabel: string
  readonly stageStartedAtMs: number | null
  readonly elapsedMs: number
  readonly showElapsedDuration: boolean
  readonly showSlowStepPrompt: boolean
  readonly animationsPausedForHumanWait: boolean
  readonly osPrefersReducedMotion: boolean
  readonly userReducedMotionOverride: boolean | null
  readonly reducedMotion: boolean
  readonly shouldAnimate: boolean
  readonly edgeHighlightPhase: "none" | "navigate"
  readonly perceive: PerceiveStatusSummary | null
  readonly navigate: NavigateStatusSummary | null
  readonly draft: DraftActivitySummary | null
  readonly compute: ComputeProgressSummary | null
  readonly verify: VerifyActivitySummary | null
  readonly revert: RevertActivitySummary | null
  readonly thumbnails: readonly ObservedSliceThumbnail[]
  readonly allSteps: readonly AgentActivityStep[]
  readonly recentSteps: readonly AgentActivityStep[]
  readonly totalStepCount: number
  readonly pendingApprovals: readonly PendingApprovalItem[]
  readonly pendingComputeApprovalCount: number
  readonly pendingMedicalReviewCount: number
  readonly savedOutputs: readonly SavedOutputReceipt[]
  readonly unsavedItems: readonly UnsavedInFlightItem[]
  readonly linkedJobs: readonly ResearchRunLinkedJob[]
  readonly cancelledJobIds: readonly string[]
  readonly lastSequence: number
  readonly deduplicatedEventCount: number
  readonly coalescedMessageCount: number
  readonly resyncCount: number
  readonly lastResyncedAt: string | null
  readonly statusAnnouncement: string
  readonly statusAnnouncementSeq: number
  readonly lastError: string | null
}

export interface AgentPresenceStoreOptions {
  readonly nowMs?: () => number
  readonly coalesceWindowMs?: number
  readonly initialOsReducedMotion?: boolean
  readonly initialUserReducedMotionOverride?: boolean | null
  readonly onObservationEvent?: (event: ResearchRunEventRecord) => void
  readonly onCancelRun?: (
    runId: string,
    reason: string,
  ) => Promise<{
    readonly run: ResearchRunRecord
    readonly cancelledJobIds?: readonly string[]
    readonly linkedJobs?: readonly ResearchRunLinkedJob[]
    readonly preservedOutputs?: ResearchRunSnapshotData["preservedOutputs"]
  } | null>
  readonly onRequestResync?: (
    runId: string,
    afterSeq: number,
  ) => Promise<{
    readonly snapshot: ResearchRunSnapshotData
    readonly execAuthorizations?: readonly ExecAuthorizationCard[]
    readonly pendingReviews?: readonly {
      readonly review: ReviewRequestRecord
      readonly isBaselineStale?: boolean
      readonly staleReason?: string | null
    }[]
  } | null>
  readonly onStopRequested?: (runId: string) => void
  readonly onDisconnect?: () => void
  readonly onReconnect?: () => void
}

const PHASE_LABELS_ZH: Record<AgentActivityPhase, string> = {
  idle: "空闲",
  perceive: "观察",
  navigate: "定位",
  draft: "起草",
  compute: "计算",
  verify: "核验",
  approval: "待确认",
  revert: "恢复",
}

const TERMINAL_RUN_STATUSES: ReadonlySet<ResearchRunStatus> = new Set([
  "completed",
  "completed_no_changes",
  "partial_failure",
  "cancelled",
  "failed",
])

const TERMINAL_JOB_STATUSES: ReadonlySet<ResearchRunLinkedJob["status"]> = new Set([
  "succeeded",
  "failed",
  "cancelled",
])

export function isTerminalRunStatus(status: ResearchRunStatus | null): boolean {
  return status !== null && TERMINAL_RUN_STATUSES.has(status)
}

export function getPhaseLabelZh(phase: AgentActivityPhase): string {
  return PHASE_LABELS_ZH[phase]
}

export function formatArtifactRefShort(ref: ArtifactRef): string {
  return `${ref.id}@${ref.revision}`
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function computeReliableProgress(
  rawCompleted: unknown,
  rawTotal: unknown,
): {
  readonly completed: number | null
  readonly total: number | null
  readonly percent: number | null
  readonly hasReliableDenominator: boolean
} {
  const total = asFiniteNumber(rawTotal)
  const completed = asFiniteNumber(rawCompleted)
  const hasReliableDenominator =
    total !== null &&
    total > 0 &&
    completed !== null &&
    completed >= 0 &&
    completed <= total
  if (!hasReliableDenominator) {
    return {
      completed: null,
      total: null,
      percent: null,
      hasReliableDenominator: false,
    }
  }
  return {
    completed,
    total,
    percent: Math.round((completed / total) * 100),
    hasReliableDenominator: true,
  }
}

function reconcileTerminalDraft(
  draft: DraftActivitySummary | null,
): DraftActivitySummary | null {
  if (!draft) return null
  return {
    ...draft,
    hasUnsavedWork: false,
    pendingCount: 0,
  }
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}

function asArtifactRef(value: unknown): ArtifactRef | null {
  if (!value || typeof value !== "object") return null
  const obj = value as Record<string, unknown>
  if (
    typeof obj.id === "string" &&
    obj.id.length > 0 &&
    typeof obj.revision === "number" &&
    Number.isInteger(obj.revision) &&
    obj.revision >= 1
  ) {
    return { id: obj.id, revision: obj.revision }
  }
  return null
}

function asVec3(value: unknown): Vec3 | null {
  if (!Array.isArray(value) || value.length !== 3) return null
  const [x, y, z] = value
  if (
    typeof x === "number" &&
    Number.isFinite(x) &&
    typeof y === "number" &&
    Number.isFinite(y) &&
    typeof z === "number" &&
    Number.isFinite(z)
  ) {
    return [x, y, z]
  }
  return null
}

function formatSliceRangeText(
  coveredSliceIndices: readonly number[],
  sliceIndex: number,
  readCount: number | null,
  totalCount: number | null,
): string {
  let rangePart: string
  if (coveredSliceIndices.length > 1) {
    const minSlice = Math.min(...coveredSliceIndices)
    const maxSlice = Math.max(...coveredSliceIndices)
    rangePart = `正在查看第 ${minSlice}–${maxSlice} 层`
  } else {
    rangePart = `正在查看第 ${sliceIndex} 层`
  }

  if (
    readCount !== null &&
    totalCount !== null &&
    totalCount > 0 &&
    readCount >= 0
  ) {
    return `${rangePart}，已读取 ${Math.min(readCount, totalCount)}/${totalCount}`
  }
  return rangePart
}

/**
 * Classifies a real Core Research Run event into one of the 7 canonical activity phases
 * defined in docs/plan.md §11.4.
 */
export function classifyRunEventPhase(
  event: ResearchRunEventRecord,
): Exclude<AgentActivityPhase, "idle"> {
  const explicit = asString(event.params.activityPhase)
  if (
    explicit === "perceive" ||
    explicit === "navigate" ||
    explicit === "draft" ||
    explicit === "compute" ||
    explicit === "verify" ||
    explicit === "approval" ||
    explicit === "revert"
  ) {
    return explicit
  }

  const op = event.operationId.toLowerCase()

  if (op === "history.restore" || op.startsWith("revert.") || op.includes("restore")) {
    return "revert"
  }

  if (
    event.eventKind === "review.linked" ||
    event.eventKind === "review.verdict_linked" ||
    op === "exec.requestauthorization" ||
    op === "exec.decideauthorization" ||
    op === "draft.submitreview" ||
    op === "review.submitasis" ||
    op === "review.approve" ||
    op === "review.reject"
  ) {
    return "approval"
  }

  if (
    op === "review.validatecandidate" ||
    op === "history.diff" ||
    op.startsWith("verify.") ||
    (op === "observation.bundle" && event.params.mode === "verification")
  ) {
    return "verify"
  }

  if (
    op === "view.focus" ||
    op === "view.navigate" ||
    op === "view.locate" ||
    op === "comment.relocate" ||
    op.startsWith("navigate.")
  ) {
    return "navigate"
  }

  if (
    event.eventKind === "observation.recorded" ||
    event.observationRef !== null ||
    op.startsWith("image.") ||
    op === "observation.bundle" ||
    op === "viewer.snapshot" ||
    op === "segmentation.overlay"
  ) {
    return "perceive"
  }

  if (
    op.startsWith("draft.") ||
    op.startsWith("mask.") ||
    op === "segmentation.boolean" ||
    op === "segmentation.components" ||
    op === "algorithm.submitresult"
  ) {
    return "draft"
  }

  if (
    event.eventKind === "job.linked" ||
    event.eventKind === "job.updated" ||
    op.startsWith("spatial.") ||
    op.startsWith("exec.") ||
    op.startsWith("export.") ||
    op.startsWith("job.")
  ) {
    return "compute"
  }

  return "compute"
}

function defaultStepLabelForEvent(
  event: ResearchRunEventRecord,
  phase: Exclude<AgentActivityPhase, "idle">,
): string {
  const custom = asString(event.params.stepLabel) ?? asString(event.params.label)
  if (custom) return custom

  switch (event.eventKind) {
    case "run.started":
      return "启动研究任务"
    case "run.cancelling":
      return "正在停止运行"
    case "run.cancelled":
      return "运行已停止"
    case "run.completed":
      return "研究任务已完成"
    case "run.failed":
      return "研究任务失败"
    case "observation.recorded": {
      const obs = event.observationRef
      if (obs) {
        const covered = obs.coveredSliceIndices ?? []
        const slice = obs.sliceIndex ?? (covered[0] ?? 0)
        const total =
          asFiniteNumber(event.params.totalSlices) ??
          (covered.length > 0 ? covered.length : null)
        const read =
          asFiniteNumber(event.params.readSlices) ??
          obs.frameCount ??
          (covered.length > 0 ? covered.length : null)
        return formatSliceRangeText(covered, slice, read, total)
      }
      return `观察影像 (${event.operationId})`
    }
    case "job.linked":
      return `提交计算任务 (${event.operationId})`
    case "job.updated":
      return asString(event.params.phaseLabel) ?? `计算进展 (${event.operationId})`
    case "review.linked":
      return `提交医学审核 (${event.reviewId ?? event.operationId})`
    case "review.verdict_linked":
      return `记录审核裁决 (${event.reviewId ?? event.operationId})`
    case "step.recorded":
    default: {
      if (phase === "navigate") {
        const slice = asFiniteNumber(event.params.sliceIndex)
        return slice !== null ? `定位至第 ${slice} 层` : `定位视图 (${event.operationId})`
      }
      if (phase === "draft") {
        return `起草候选编辑 (${event.operationId})`
      }
      if (phase === "verify") {
        return `执行四支柱核验 (${event.operationId})`
      }
      if (phase === "revert") {
        return `恢复历史修订 (${event.operationId})`
      }
      if (phase === "approval") {
        return event.operationId === "exec.requestAuthorization"
          ? "请求本次计算许可"
          : `等待人工确认 (${event.operationId})`
      }
      return `${PHASE_LABELS_ZH[phase]} · ${event.operationId}`
    }
  }
}

function buildComputeApprovalItem(
  card: ExecAuthorizationCard,
): ComputeAuthorizationPendingItem {
  return {
    kind: "compute_authorization",
    id: `exec:${card.authorizationId}`,
    authorizationId: card.authorizationId,
    runId: card.runId,
    title: "允许本次计算",
    purpose: card.purpose,
    expectedOutputKind: card.expectedOutputs.kind,
    expectedOutputDescription: card.expectedOutputs.description,
    requestedBy: card.requestedBy,
    codeSha256: card.codeSha256,
    inputRevisions: card.inputScope.inputRevisions.map((r) => ({
      id: r.id,
      revision: r.revision,
    })),
    allowedSegments: [...card.inputScope.allowedSegments],
    maxDurationMs: card.resourceBudget.maxDurationMs,
    expiresAt: card.expiresAt,
    effectNotice: card.authorizationEffect || EXEC_AUTHORIZATION_EFFECT_NOTICE,
    card,
  }
}

function buildMedicalReviewApprovalItem(
  review: ReviewRequestRecord,
  options?: { readonly isBaselineStale?: boolean; readonly staleReason?: string | null },
): MedicalReviewPendingItem {
  const passedChecks = review.validationReport.checks.filter((c) => c.passed).length
  const totalChecks = review.validationReport.checks.length
  const has4Pillar = Boolean(review.verificationEvidence)
  const evidenceSummary = has4Pillar
    ? `验证 ${passedChecks}/${totalChecks} 通过 · 含四支柱观察证据`
    : `验证 ${passedChecks}/${totalChecks} ${review.validationReport.passed ? "通过" : "存在失败项"}`

  return {
    kind: "medical_review",
    id: `review:${review.reviewId}`,
    reviewId: review.reviewId,
    draftId: review.draftId,
    title: "审核候选修订",
    submittedBy: review.submittedBy,
    baselineRef: { ...review.comparisonBaseline },
    candidateRef: { ...review.candidate },
    baseApprovedRef: review.baseApproved ? { ...review.baseApproved } : null,
    contentHash: review.contentHash,
    validationId: review.validationId,
    validationPassed: review.validationReport.passed,
    evidenceSummary,
    addedVoxels: review.summary.totalAddedVoxels,
    removedVoxels: review.summary.totalRemovedVoxels,
    netVolumeDeltaMl: review.summary.netVolumeDeltaMl,
    isBaselineStale: options?.isBaselineStale === true,
    staleReason: options?.staleReason ?? null,
    review,
  }
}

/**
 * Pure-TypeScript, React-free Real-Time Agent Activity & Presence State Machine (MS-44 / UX-01.b).
 *
 * Strictly driven by REAL Core Research Run events (`(runId, seq)`), Job progress,
 * Execution Authorization Cards (`exec.*`), and Review Requests (`review.*`).
 * Zero fake progress timers or fabricated percentages.
 */
export class AgentPresenceStore {
  private readonly nowMsFn: () => number
  private readonly coalesceWindowMs: number
  private readonly onObservationEventFn?: AgentPresenceStoreOptions["onObservationEvent"]
  private readonly onCancelRunFn?: AgentPresenceStoreOptions["onCancelRun"]
  private readonly onRequestResyncFn?: AgentPresenceStoreOptions["onRequestResync"]
  private readonly onStopRequestedFn?: AgentPresenceStoreOptions["onStopRequested"]
  private readonly onDisconnectFn?: AgentPresenceStoreOptions["onDisconnect"]
  private readonly onReconnectFn?: AgentPresenceStoreOptions["onReconnect"]
  private readonly listeners = new Set<(state: AgentPresenceState) => void>()

  private readonly seenEventKeys = new Set<string>()
  private readonly savedOutputKeys = new Set<string>()
  private runGeneration = 0
  private state: AgentPresenceState

  constructor(options?: AgentPresenceStoreOptions) {
    this.nowMsFn = options?.nowMs ?? (() => Date.now())
    this.coalesceWindowMs = options?.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS
    this.onObservationEventFn = options?.onObservationEvent
    this.onCancelRunFn = options?.onCancelRun
    this.onRequestResyncFn = options?.onRequestResync
    this.onStopRequestedFn = options?.onStopRequested
    this.onDisconnectFn = options?.onDisconnect
    this.onReconnectFn = options?.onReconnect

    const osReduced = options?.initialOsReducedMotion ?? false
    const userOverride = options?.initialUserReducedMotionOverride ?? null
    const effectiveReduced = userOverride ?? osReduced

    this.state = {
      runId: null,
      runTitle: null,
      runStatus: null,
      terminalReason: null,
      connectionState: "connected",
      mutatingActionsDisabled: false,
      stopLifecycle: "none",
      stopRequestedAtMs: null,
      rawPhase: "idle",
      displayPhase: "idle",
      phaseLabel: PHASE_LABELS_ZH.idle,
      currentStepLabel: "助手空闲，等待真实运行事件",
      stageStartedAtMs: null,
      elapsedMs: 0,
      showElapsedDuration: false,
      showSlowStepPrompt: false,
      animationsPausedForHumanWait: false,
      osPrefersReducedMotion: osReduced,
      userReducedMotionOverride: userOverride,
      reducedMotion: effectiveReduced,
      shouldAnimate: false,
      edgeHighlightPhase: "none",
      perceive: null,
      navigate: null,
      draft: null,
      compute: null,
      verify: null,
      revert: null,
      thumbnails: [],
      allSteps: [],
      recentSteps: [],
      totalStepCount: 0,
      pendingApprovals: [],
      pendingComputeApprovalCount: 0,
      pendingMedicalReviewCount: 0,
      savedOutputs: [],
      unsavedItems: [],
      linkedJobs: [],
      cancelledJobIds: [],
      lastSequence: 0,
      deduplicatedEventCount: 0,
      coalescedMessageCount: 0,
      resyncCount: 0,
      lastResyncedAt: null,
      statusAnnouncement: "助手状态空闲。",
      statusAnnouncementSeq: 0,
      lastError: null,
    }
  }

  getState(): AgentPresenceState {
    return this.state
  }

  subscribe(listener: (state: AgentPresenceState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private deriveFlags(
    base: AgentPresenceState,
    nowMsValue: number,
  ): AgentPresenceState {
    const pendingCompute = base.pendingApprovals.filter(
      (item) => item.kind === "compute_authorization",
    ).length
    const pendingMedical = base.pendingApprovals.filter(
      (item) => item.kind === "medical_review",
    ).length
    const hasPendingApprovals = base.pendingApprovals.length > 0

    // Pending human approvals ALWAYS take priority over generic progress!
    const displayPhase: AgentActivityPhase = hasPendingApprovals
      ? "approval"
      : base.rawPhase

    const reducedMotion =
      base.userReducedMotionOverride ?? base.osPrefersReducedMotion
    const animationsPausedForHumanWait = hasPendingApprovals
    const isActiveRun =
      base.runStatus === "running" ||
      base.runStatus === "cancelling" ||
      base.stopLifecycle === "stopping"

    const elapsedMs =
      base.stageStartedAtMs !== null && isActiveRun
        ? Math.max(0, nowMsValue - base.stageStartedAtMs)
        : base.stageStartedAtMs !== null && !isActiveRun
          ? base.elapsedMs
          : 0

    const showElapsedDuration =
      isActiveRun && elapsedMs >= SLOW_ELAPSED_THRESHOLD_MS
    const showSlowStepPrompt =
      isActiveRun &&
      !hasPendingApprovals &&
      base.stopLifecycle !== "stopping" &&
      elapsedMs >= SLOW_STEP_PROMPT_THRESHOLD_MS

    const mutatingActionsDisabled = base.connectionState !== "connected"

    const shouldAnimate =
      !reducedMotion &&
      !animationsPausedForHumanWait &&
      base.connectionState === "connected" &&
      isActiveRun &&
      displayPhase !== "idle"

    const edgeHighlightPhase: "none" | "navigate" =
      shouldAnimate && displayPhase === "navigate" ? "navigate" : "none"

    return {
      ...base,
      displayPhase,
      phaseLabel: PHASE_LABELS_ZH[displayPhase],
      elapsedMs,
      showElapsedDuration,
      showSlowStepPrompt,
      animationsPausedForHumanWait,
      reducedMotion,
      shouldAnimate,
      edgeHighlightPhase,
      mutatingActionsDisabled,
      pendingComputeApprovalCount: pendingCompute,
      pendingMedicalReviewCount: pendingMedical,
      recentSteps: base.allSteps.slice(-RECENT_STEPS_LIMIT),
      totalStepCount: base.allSteps.length,
    }
  }

  private commit(
    next: AgentPresenceState,
    announcement?: string | null,
  ): void {
    const now = this.nowMsFn()
    let updated = this.deriveFlags(next, now)
    if (
      announcement &&
      announcement.trim().length > 0 &&
      announcement !== this.state.statusAnnouncement
    ) {
      updated = {
        ...updated,
        statusAnnouncement: announcement,
        statusAnnouncementSeq: this.state.statusAnnouncementSeq + 1,
      }
    }
    this.state = updated
    for (const listener of [...this.listeners]) {
      try {
        listener(this.state)
      } catch {
        // isolate listener exceptions
      }
    }
  }

  /**
   * Invalidates any in-flight async stop/resync callbacks on study switch or unmount.
   */
  dispose(): void {
    this.runGeneration += 1
  }

  /**
   * Surfaces an actionable error without altering unrelated review staleness or run status.
   */
  reportError(message: string): void {
    const clean = message.trim()
    if (!clean) return
    this.commit(
      {
        ...this.state,
        lastError: clean,
      },
      clean,
    )
  }

  /**
   * Starts tracking a Research Run (e.g. from `run.create` or `run.inspect`).
   */
  bindRun(run: ResearchRunRecord): void {
    const isNewRun = this.state.runId !== run.runId
    if (isNewRun) {
      this.runGeneration += 1
      this.seenEventKeys.clear()
      this.savedOutputKeys.clear()
    }
    const now = this.nowMsFn()
    const createdMs = Date.parse(run.createdAt)
    const stageStart = Number.isFinite(createdMs) ? Math.min(createdMs, now) : now
    const terminal = isTerminalRunStatus(run.status)
    const stopLifecycle: AgentStopLifecycle =
      run.status === "cancelling"
        ? "stopping"
        : terminal
          ? "stopped"
          : "none"

    this.commit(
      {
        ...this.state,
        runId: run.runId,
        runTitle: run.title,
        runStatus: run.status,
        terminalReason: run.terminalReason,
        stopLifecycle,
        stopRequestedAtMs: isNewRun ? null : this.state.stopRequestedAtMs,
        rawPhase: terminal
          ? this.state.rawPhase
          : isNewRun
            ? "idle"
            : this.state.rawPhase,
        currentStepLabel: isNewRun ? run.title : this.state.currentStepLabel,
        stageStartedAtMs: isNewRun ? stageStart : (this.state.stageStartedAtMs ?? stageStart),
        draft: isNewRun
          ? null
          : terminal
            ? reconcileTerminalDraft(this.state.draft)
            : this.state.draft,
        allSteps: isNewRun ? [] : this.state.allSteps,
        thumbnails: isNewRun ? [] : this.state.thumbnails,
        savedOutputs: isNewRun ? [] : this.state.savedOutputs,
        unsavedItems: isNewRun || terminal ? [] : this.state.unsavedItems,
        pendingApprovals: isNewRun ? [] : this.state.pendingApprovals,
        linkedJobs: isNewRun ? [] : this.state.linkedJobs,
        cancelledJobIds: isNewRun ? [] : this.state.cancelledJobIds,
        lastSequence: isNewRun ? 0 : this.state.lastSequence,
        lastError: null,
      },
      isNewRun ? `已连接研究运行 ${run.title} (${run.runId})。` : undefined,
    )
  }

  /**
   * Advances real wall-clock elapsed duration WITHOUT fabricating progress percentages.
   * Crossing 15s on a slow step announces the step label + Stop hint once via polite ARIA status.
   */
  tick(nowMsOverride?: number): void {
    const now = nowMsOverride ?? this.nowMsFn()
    const prevShowSlow = this.state.showSlowStepPrompt
    const prevElapsed = this.state.elapsedMs
    const prevShowElapsed = this.state.showElapsedDuration

    const derived = this.deriveFlags(this.state, now)
    if (
      derived.elapsedMs === prevElapsed &&
      derived.showElapsedDuration === prevShowElapsed &&
      derived.showSlowStepPrompt === prevShowSlow
    ) {
      return
    }

    const slowAnnouncement =
      !prevShowSlow && derived.showSlowStepPrompt
        ? `当前步骤已超过 15 秒：${derived.currentStepLabel}，可随时点击停止运行。`
        : null

    let nextState = derived
    if (slowAnnouncement) {
      nextState = {
        ...derived,
        statusAnnouncement: slowAnnouncement,
        statusAnnouncementSeq: this.state.statusAnnouncementSeq + 1,
      }
    }
    this.state = nextState
    for (const listener of [...this.listeners]) {
      try {
        listener(this.state)
      } catch {
        // isolate listener exceptions
      }
    }
  }

  /**
   * Ingests a real Core `RunSseEventEnvelope` or `ResearchRunEventRecord`.
   * Strictly deduplicates `(runId, seq)` so every event is rendered ONCE,
   * coalesces rapid duplicate messages, and updates phase-specific UI state.
   */
  ingestRunEvent(
    input: RunSseEventEnvelope | ResearchRunEventRecord,
  ): { readonly applied: boolean; readonly reason?: "DUPLICATE_SEQUENCE" } {
    const event: ResearchRunEventRecord =
      !("eventId" in input) && typeof input.event === "object" && input.event !== null
        ? (input.event as ResearchRunEventRecord)
        : (input as ResearchRunEventRecord)

    const dedupKey = `${event.runId}:${event.seq}`
    if (this.seenEventKeys.has(dedupKey)) {
      this.commit({
        ...this.state,
        deduplicatedEventCount: this.state.deduplicatedEventCount + 1,
      })
      return { applied: false, reason: "DUPLICATE_SEQUENCE" }
    }
    this.seenEventKeys.add(dedupKey)

    const now = this.nowMsFn()
    const eventTimeMs = Date.parse(event.createdAt)
    const timestampMs = Number.isFinite(eventTimeMs) ? eventTimeMs : now

    const sameRun = this.state.runId === null || this.state.runId === event.runId
    const isBackfill = sameRun && this.state.lastSequence > 0 && event.seq < this.state.lastSequence
    const alreadyTerminal = sameRun && isTerminalRunStatus(this.state.runStatus)

    let next: AgentPresenceState = {
      ...this.state,
      runId: this.state.runId ?? event.runId,
      lastSequence: Math.max(this.state.lastSequence, event.seq),
      lastError: null,
    }

    const prevPhase = this.state.rawPhase
    const phase = classifyRunEventPhase(event)
    const stepLabel = defaultStepLabelForEvent(event, phase)

    // Determine run lifecycle transitions from authoritative forward run events (never let backfill regress state!)
    let announcement: string | null = null
    if (!isBackfill) {
      if (event.eventKind === "run.started") {
        if (!alreadyTerminal) {
          next = {
            ...next,
            runStatus: "running",
            stopLifecycle: "none",
            terminalReason: null,
            stageStartedAtMs: now,
          }
          announcement = `助手已开始运行：${stepLabel}。`
        }
      } else if (event.eventKind === "run.cancelling") {
        if (!alreadyTerminal) {
          next = {
            ...next,
            runStatus: "cancelling",
            stopLifecycle: "stopping",
          }
          announcement = "正在停止运行，等待在途任务确认结束。"
        }
      } else if (
        event.eventKind === "run.cancelled" ||
        event.eventKind === "run.completed" ||
        event.eventKind === "run.failed"
      ) {
        const terminalStatus: ResearchRunStatus =
          event.eventKind === "run.cancelled"
            ? "cancelled"
            : event.eventKind === "run.failed"
              ? "failed"
              : ((asString(event.params.terminalStatus) as ResearchRunStatus | null) ??
                "completed")
        const terminalReason =
          asString(event.params.reason) ??
          asString(event.params.terminalReason) ??
          event.errorMessage ??
          (event.eventKind === "run.cancelled"
            ? "用户主动停止运行"
            : event.eventKind === "run.failed"
              ? "运行异常终止"
              : "运行正常完成")
        next = {
          ...next,
          runStatus: terminalStatus,
          stopLifecycle: "stopped",
          terminalReason,
          unsavedItems: [],
          draft: reconcileTerminalDraft(next.draft),
        }
        announcement =
          event.eventKind === "run.cancelled"
            ? `运行已确认停止（${terminalReason}），已保存 ${next.savedOutputs.length} 项成果。`
            : event.eventKind === "run.failed"
              ? `运行已终止（${terminalReason}）。`
              : `运行已完成（${terminalReason}）。`
      } else if (!alreadyTerminal) {
        if (next.runStatus === null) {
          next = { ...next, runStatus: "running" }
        }
        if (phase !== prevPhase) {
          next = {
            ...next,
            stageStartedAtMs: now,
            elapsedMs: 0,
          }
          announcement = `助手进入「${PHASE_LABELS_ZH[phase]}」阶段：${stepLabel}`
        } else if (next.stageStartedAtMs === null) {
          next = { ...next, stageStartedAtMs: now }
        }
      }
    }

    const nowTerminal = isTerminalRunStatus(next.runStatus)

    // Track unsaved / in-flight vs receipt-confirmed persisted outputs
    // Never insert stale unsaved items from out-of-order backfills or after terminal state!
    let unsavedItems = nowTerminal ? [] : [...next.unsavedItems]
    let savedOutputs = [...next.savedOutputs]

    if (!isBackfill && !nowTerminal) {
      if (event.stepStatus === "started") {
        const existingIdx = unsavedItems.findIndex((u) => u.id === event.stepId)
        const item: UnsavedInFlightItem = {
          id: event.stepId,
          operationId: event.operationId,
          label: stepLabel,
          jobId: event.jobId,
          startedAt: event.createdAt,
          sequence: event.seq,
        }
        if (existingIdx >= 0) {
          unsavedItems[existingIdx] = item
        } else {
          unsavedItems.push(item)
        }
      } else {
        unsavedItems = unsavedItems.filter(
          (u) => u.id !== event.stepId && (!event.jobId || u.jobId !== event.jobId),
        )
      }
    } else if (event.stepStatus !== "started" && !nowTerminal) {
      unsavedItems = unsavedItems.filter(
        (u) => u.id !== event.stepId && (!event.jobId || u.jobId !== event.jobId),
      )
    }

    // Persist confirmed outputs (strictly separated from pending/unsaved edits!)
    if (event.stepStatus === "succeeded") {
      for (const outRef of event.outputs) {
        const key = `artifact:${outRef.id}@${outRef.revision}`
        if (!this.savedOutputKeys.has(key)) {
          this.savedOutputKeys.add(key)
          savedOutputs.push({
            id: key,
            kind: "artifact",
            label: `${formatArtifactRefShort(outRef)} (${event.operationId})`,
            artifactRef: { ...outRef },
            receiptOperationId: event.receiptOperationId,
            operationId: event.operationId,
            confirmedAt: event.createdAt,
            sequence: event.seq,
          })
        }
      }
      if (event.outputs.length === 0 && event.receiptOperationId) {
        const key = `receipt:${event.receiptOperationId}`
        if (!this.savedOutputKeys.has(key)) {
          this.savedOutputKeys.add(key)
          savedOutputs.push({
            id: key,
            kind: "receipt",
            label: `${stepLabel} · 回执 ${event.receiptOperationId}`,
            artifactRef: null,
            receiptOperationId: event.receiptOperationId,
            operationId: event.operationId,
            confirmedAt: event.createdAt,
            sequence: event.seq,
          })
        }
      }
    }

    // Phase-specific state updates
    let perceive = next.perceive
    let navigate = next.navigate
    let draft = next.draft
    let compute = next.compute
    let verify = next.verify
    let revert = next.revert
    let thumbnails = [...next.thumbnails]

    if (phase === "perceive") {
      const obs = event.observationRef
      const plane: ObservationPlane =
        obs?.plane ??
        ((asString(event.params.plane) as ObservationPlane | null) ?? "axial")
      const covered =
        obs?.coveredSliceIndices && obs.coveredSliceIndices.length > 0
          ? [...obs.coveredSliceIndices]
          : Array.isArray(event.params.coveredSliceIndices)
            ? (event.params.coveredSliceIndices as unknown[])
                .filter((n): n is number => typeof n === "number" && Number.isInteger(n))
            : []
      const sliceIndex =
        obs?.sliceIndex ??
        asFiniteNumber(event.params.sliceIndex) ??
        (covered.length > 0 ? covered[Math.floor(covered.length / 2)] : 0)
      const totalCount =
        asFiniteNumber(event.params.totalSlices) ??
        asFiniteNumber(event.params.progressTotal) ??
        (covered.length > 0 ? covered.length : null)
      const readCount =
        asFiniteNumber(event.params.readSlices) ??
        asFiniteNumber(event.params.progressCompleted) ??
        obs?.frameCount ??
        (covered.length > 0 ? covered.length : null)
      const summaryText = formatSliceRangeText(covered, sliceIndex, readCount, totalCount)

      if (!isBackfill) {
        perceive = {
          plane,
          sliceIndex,
          coveredSliceIndices: covered.length > 0 ? covered : [sliceIndex],
          readCount,
          totalCount,
          summaryText,
          observationId: obs?.observationId ?? null,
        }
      }

      const thumbId = obs?.observationId ?? `obs-seq-${event.seq}`
      const anchorLPS =
        asVec3(event.params.worldAnchorLPS) ??
        (obs?.spatialMapping?.originLPS ?? null)
      const existingThumbIdx = thumbnails.findIndex((t) => t.id === thumbId)
      const updatedThumbs = isBackfill
        ? [...thumbnails]
        : thumbnails.map((t) => ({ ...t, isCurrent: false }))
      const nextThumb: ObservedSliceThumbnail = {
        id: thumbId,
        observationId: thumbId,
        plane,
        sliceIndex,
        coveredSliceIndices: covered.length > 0 ? covered : [sliceIndex],
        imageAssetId: obs?.imageAssetId ?? null,
        label: obs?.label ?? summaryText,
        worldAnchorLPS: anchorLPS,
        isCurrent: !isBackfill,
        capturedAt: event.createdAt,
        sequence: event.seq,
      }
      if (existingThumbIdx >= 0) {
        updatedThumbs[existingThumbIdx] = nextThumb
      } else {
        updatedThumbs.push(nextThumb)
      }
      updatedThumbs.sort((a, b) => a.sequence - b.sequence)
      thumbnails = updatedThumbs.slice(-12)

      if (!isBackfill) {
        this.onObservationEventFn?.(event)
      }
    } else if (!isBackfill && phase === "navigate") {
      const plane: ObservationPlane =
        (asString(event.params.plane) as ObservationPlane | null) ?? "axial"
      const sliceIndex = asFiniteNumber(event.params.sliceIndex) ?? 0
      const sourceLabel = asString(event.params.sourceLabel) ?? event.operationId
      navigate = {
        anchorId: asString(event.params.anchorId) ?? event.stepId,
        label: stepLabel,
        sourceLabel,
        plane,
        sliceIndex,
        worldLPS: asVec3(event.params.worldLPS) ?? asVec3(event.params.worldAnchorLPS),
        highlightedAtMs: now,
      }
    } else if (!isBackfill && phase === "draft") {
      const baselineRef =
        event.inputs[0] ?? asArtifactRef(event.params.baselineRef) ?? next.draft?.baselineRef ?? null
      const candidateRef =
        event.outputs[0] ?? asArtifactRef(event.params.candidateRef) ?? next.draft?.candidateRef ?? null
      const pendingDraftCount = nowTerminal
        ? 0
        : unsavedItems.filter(
            (u) =>
              u.operationId.startsWith("draft.") ||
              u.operationId.startsWith("mask.") ||
              u.operationId.startsWith("segmentation."),
          ).length
      const confirmedDraftCount = savedOutputs.filter(
        (s) =>
          s.operationId.startsWith("draft.") ||
          s.operationId.startsWith("mask.") ||
          s.operationId.startsWith("segmentation."),
      ).length
      draft = {
        targetLabel: asString(event.params.segmentLabel) ?? asString(event.params.target) ?? "候选分割",
        scopeLabel: asString(event.params.scope) ?? (candidateRef ? formatArtifactRefShort(candidateRef) : "编辑范围"),
        baselineRef,
        candidateRef,
        hasUnsavedWork: pendingDraftCount > 0,
        pendingCount: pendingDraftCount,
        confirmedCount: confirmedDraftCount,
      }
    } else if (!isBackfill && phase === "compute") {
      const progress = computeReliableProgress(
        event.params.progressCompleted,
        event.params.progressTotal,
      )
      compute = {
        jobId: event.jobId ?? next.compute?.jobId ?? null,
        taskLabel: asString(event.params.taskLabel) ?? stepLabel,
        phaseLabel: asString(event.params.phaseLabel) ?? event.operationId,
        completed: progress.completed,
        total: progress.total,
        percent: progress.percent,
        hasReliableDenominator: progress.hasReliableDenominator,
      }
    } else if (!isBackfill && phase === "verify") {
      const rawPillars = (event.params.pillars as Record<string, unknown> | undefined) ?? {}
      const toPillar = (v: unknown): "passed" | "failed" | "pending" =>
        v === "passed" || v === true
          ? "passed"
          : v === "failed" || v === false
            ? "failed"
            : "pending"
      const failedChecks = Array.isArray(event.params.failedChecks)
        ? (event.params.failedChecks as unknown[]).filter((x): x is string => typeof x === "string")
        : []
      verify = {
        candidateRef:
          event.inputs[0] ??
          asArtifactRef(event.params.candidateRef) ??
          next.verify?.candidateRef ??
          null,
        summaryText: asString(event.params.summary) ?? stepLabel,
        pillars: {
          changeScope: toPillar(rawPillars.changeScope),
          spatialMapping: toPillar(rawPillars.spatialMapping),
          integrity: toPillar(rawPillars.integrity),
          boundaryCheck: toPillar(rawPillars.boundaryCheck),
        },
        volumeDeltaMl: asFiniteNumber(event.params.volumeDeltaMl),
        outOfBoundsCount: asFiniteNumber(event.params.outOfBoundsCount),
        failedChecks,
      }
    } else if (!isBackfill && phase === "revert") {
      const sourceRef = event.inputs[0] ?? asArtifactRef(event.params.sourceRef)
      const newDraftRef = event.outputs[0] ?? asArtifactRef(event.params.newDraftRef)
      revert = {
        sourceRef,
        newDraftRef,
        summaryText:
          sourceRef && newDraftRef
            ? `已从 ${formatArtifactRefShort(sourceRef)} 恢复并创建新草稿 ${formatArtifactRefShort(newDraftRef)}`
            : stepLabel,
        restoredAt: event.createdAt,
      }
    }

    if (nowTerminal) {
      draft = reconcileTerminalDraft(draft)
    }

    // Coalesce high-frequency duplicate messages (forward events only) & maintain strict monotonic sequence order
    const allSteps = [...next.allSteps]
    let coalescedMessageCount = next.coalescedMessageCount
    const prevStep = allSteps[allSteps.length - 1]
    const shouldCoalesce =
      !isBackfill &&
      Boolean(prevStep) &&
      prevStep.runId === event.runId &&
      prevStep.phase === phase &&
      prevStep.operationId === event.operationId &&
      prevStep.label === stepLabel &&
      prevStep.stepStatus === event.stepStatus &&
      event.outputs.length === 0 &&
      Math.abs(timestampMs - prevStep.timestampMs) <= this.coalesceWindowMs

    if (shouldCoalesce && prevStep) {
      allSteps[allSteps.length - 1] = {
        ...prevStep,
        sequence: event.seq,
        timestampMs,
        createdAt: event.createdAt,
        durationMs: event.durationMs ?? prevStep.durationMs,
        coalescedCount: prevStep.coalescedCount + 1,
      }
      coalescedMessageCount += 1
    } else {
      allSteps.push({
        id: `${event.runId}:${event.seq}`,
        runId: event.runId,
        sequence: event.seq,
        phase,
        eventKind: event.eventKind,
        operationId: event.operationId,
        stepStatus: event.stepStatus,
        label: stepLabel,
        detail: event.errorMessage ?? asString(event.params.detail),
        durationMs: event.durationMs,
        createdAt: event.createdAt,
        timestampMs,
        coalescedCount: 1,
        receiptOperationId: event.receiptOperationId,
        outputs: event.outputs.map((o) => ({ ...o })),
        jobId: event.jobId,
        reviewId: event.reviewId,
        errorCode: event.errorCode,
        errorMessage: event.errorMessage,
      })
      if (isBackfill) {
        allSteps.sort((a, b) => a.sequence - b.sequence)
      }
    }

    this.commit(
      {
        ...next,
        rawPhase: isBackfill || alreadyTerminal ? next.rawPhase : phase,
        currentStepLabel:
          isBackfill || alreadyTerminal ? next.currentStepLabel : stepLabel,
        perceive,
        navigate,
        draft,
        compute,
        verify,
        revert,
        thumbnails,
        allSteps,
        savedOutputs,
        unsavedItems,
        coalescedMessageCount,
      },
      announcement,
    )

    return { applied: true }
  }

  /**
   * Updates live compute job progress from a real Core `JobRecord`.
   * Displays percentage ONLY when a reliable denominator (`total > 0 && 0 <= completed <= total`) exists!
   */
  ingestJobProgress(
    job: JobRecord,
    options?: {
      readonly taskLabel?: string
      readonly completed?: number | null
      readonly total?: number | null
    },
  ): void {
    const now = this.nowMsFn()
    const progress = computeReliableProgress(options?.completed, options?.total)

    const taskLabel = options?.taskLabel ?? job.operationName
    const phaseLabel =
      asString(job.progress?.phase) ??
      asString(job.progress?.message) ??
      job.status

    const existingJobIdx = this.state.linkedJobs.findIndex((j) => j.jobId === job.jobId)
    const linkedJob: ResearchRunLinkedJob = {
      jobId: job.jobId,
      operationName: job.operationName,
      status: job.status,
      linkedAtSeq:
        existingJobIdx >= 0
          ? this.state.linkedJobs[existingJobIdx].linkedAtSeq
          : Math.max(1, this.state.lastSequence),
      receiptOperationId: asString(job.receipt?.operationId),
      completedAt: job.completedAt ?? null,
      errorCode: job.error?.code ?? null,
    }
    const linkedJobs = [...this.state.linkedJobs]
    if (existingJobIdx >= 0) {
      linkedJobs[existingJobIdx] = linkedJob
    } else {
      linkedJobs.push(linkedJob)
    }

    const compute: ComputeProgressSummary = {
      jobId: job.jobId,
      taskLabel,
      phaseLabel,
      completed: progress.completed,
      total: progress.total,
      percent: progress.percent,
      hasReliableDenominator: progress.hasReliableDenominator,
    }

    const stageStartedAtMs =
      this.state.rawPhase !== "compute" || this.state.stageStartedAtMs === null
        ? now
        : this.state.stageStartedAtMs

    this.commit({
      ...this.state,
      runStatus: this.state.runStatus ?? "running",
      rawPhase: "compute",
      currentStepLabel: `${taskLabel} · ${phaseLabel}`,
      stageStartedAtMs,
      compute,
      linkedJobs,
    })
  }

  /**
   * Registers or updates a real Core Execution Authorization Card (`exec.*`).
   * Pending compute cards appear under Pending Approvals with explicit non-medical notice.
   */
  upsertComputeAuthorization(card: ExecAuthorizationCard): void {
    const id = `exec:${card.authorizationId}`
    const filtered = this.state.pendingApprovals.filter((item) => item.id !== id)
    let nextApprovals = filtered
    let announcement: string | null = null

    if (card.status === "pending") {
      nextApprovals = [buildComputeApprovalItem(card), ...filtered]
      announcement = `新增待确认计算许可：${card.purpose}（仅允许本次计算，不批准医学修订）。`
    } else if (filtered.length !== this.state.pendingApprovals.length) {
      announcement = `计算许可 ${card.authorizationId} 已更新为 ${card.status}。`
    }

    this.commit(
      {
        ...this.state,
        pendingApprovals: nextApprovals,
      },
      announcement,
    )
  }

  /**
   * Registers or updates a real Core Medical Review Request (`review.*`).
   * Pending medical reviews appear prioritized above generic progress and support stale-baseline "重新比较".
   */
  upsertMedicalReview(
    review: ReviewRequestRecord,
    options?: { readonly isBaselineStale?: boolean; readonly staleReason?: string | null },
  ): void {
    const id = `review:${review.reviewId}`
    const filtered = this.state.pendingApprovals.filter((item) => item.id !== id)
    let nextApprovals = filtered
    let announcement: string | null = null

    if (review.status === "pending") {
      // Keep medical reviews prioritized at the top
      nextApprovals = [buildMedicalReviewApprovalItem(review, options), ...filtered]
      announcement = options?.isBaselineStale
        ? `医学审核 ${review.reviewId} 基线已变更，请点击“重新比较”。`
        : `新增待审核医学候选修订 ${formatArtifactRefShort(review.candidate)}。`
    } else if (filtered.length !== this.state.pendingApprovals.length) {
      announcement = `医学审核 ${review.reviewId} 已处理（${review.status}）。`
    }

    this.commit(
      {
        ...this.state,
        pendingApprovals: nextApprovals,
      },
      announcement,
    )
  }

  /**
   * Marks an existing pending medical review as stale (replaces Approve/Reject with "重新比较").
   */
  markReviewStale(reviewId: string, staleReason?: string): void {
    const id = `review:${reviewId}`
    let found = false
    const nextApprovals = this.state.pendingApprovals.map((item) => {
      if (item.kind === "medical_review" && item.id === id) {
        found = true
        return {
          ...item,
          isBaselineStale: true,
          staleReason: staleReason ?? "认可版本或草稿基线已更新，需重新比较后再裁决。",
        }
      }
      return item
    })
    if (!found) return
    this.commit(
      {
        ...this.state,
        pendingApprovals: nextApprovals,
      },
      `医学审核 ${reviewId} 已过期，已切换为“重新比较”。`,
    )
  }

  /**
   * Two-Phase Stop Flow:
   * Phase 1: Immediately displays "正在停止" (`stopLifecycle: "stopping"`), unbinds Follow,
   *          and calls real Core `run.cancel`.
   * Phase 2: Transitions to terminal `"stopped"` ONLY once Core confirms in-flight jobs finished!
   */
  async requestStop(reason = "用户在工作台请求停止运行"): Promise<void> {
    if (this.state.mutatingActionsDisabled) return
    if (this.state.stopLifecycle === "stopping" || isTerminalRunStatus(this.state.runStatus)) {
      return
    }
    const runId = this.state.runId
    if (!runId) return

    const prevRunStatus = this.state.runStatus
    const prevStopLifecycle = this.state.stopLifecycle
    const prevStopRequestedAtMs = this.state.stopRequestedAtMs
    const gen = this.runGeneration
    const now = this.nowMsFn()

    // Phase 1: Immediate "正在停止" feedback
    this.commit(
      {
        ...this.state,
        runStatus: "cancelling",
        stopLifecycle: "stopping",
        stopRequestedAtMs: now,
        lastError: null,
      },
      "正在停止运行，等待在途任务确认结束…",
    )

    this.onStopRequestedFn?.(runId)

    if (!this.onCancelRunFn) {
      return
    }

    try {
      const result = await this.onCancelRunFn(runId, reason)
      if (gen !== this.runGeneration || this.state.runId !== runId) {
        return
      }
      if (!result) {
        if (!isTerminalRunStatus(this.state.runStatus)) {
          this.commit({
            ...this.state,
            runStatus: prevRunStatus,
            stopLifecycle: prevStopLifecycle,
            stopRequestedAtMs: prevStopRequestedAtMs,
          })
        }
        return
      }

      const allJobsTerminal = (result.linkedJobs ?? []).every((j) =>
        TERMINAL_JOB_STATUSES.has(j.status),
      )

      if (isTerminalRunStatus(result.run.status) && allJobsTerminal) {
        this.confirmTerminalRun({
          run: result.run,
          cancelledJobIds: result.cancelledJobIds,
          linkedJobs: result.linkedJobs,
          preservedOutputs: result.preservedOutputs,
        })
      } else {
        // Core confirmed cancelling while in-flight jobs wind down — stay strictly in "stopping"!
        this.commit({
          ...this.state,
          runStatus: result.run.status,
          stopLifecycle: "stopping",
          linkedJobs: result.linkedJobs ?? this.state.linkedJobs,
          cancelledJobIds: result.cancelledJobIds ?? this.state.cancelledJobIds,
        })
      }
    } catch (err) {
      if (gen !== this.runGeneration || this.state.runId !== runId) {
        return
      }
      const msg = err instanceof Error ? err.message : "停止运行请求失败"
      if (isTerminalRunStatus(this.state.runStatus)) {
        // Authoritative terminal event already arrived while cancel request was in flight
        this.commit({ ...this.state, lastError: msg })
        return
      }
      this.commit(
        {
          ...this.state,
          runStatus: prevRunStatus,
          stopLifecycle: prevStopLifecycle,
          stopRequestedAtMs: prevStopRequestedAtMs,
          lastError: msg,
        },
        `停止请求失败，可重试：${msg}`,
      )
    }
  }

  /**
   * Phase 2 of Stop Flow (or natural completion): Core confirmed terminal run state and in-flight jobs finished.
   */
  confirmTerminalRun(params: {
    readonly run: ResearchRunRecord
    readonly cancelledJobIds?: readonly string[]
    readonly linkedJobs?: readonly ResearchRunLinkedJob[]
    readonly preservedOutputs?: ResearchRunSnapshotData["preservedOutputs"]
  }): void {
    const savedOutputs = [...this.state.savedOutputs]
    if (params.preservedOutputs) {
      for (const artRef of params.preservedOutputs.outputArtifacts) {
        const key = `artifact:${artRef.id}@${artRef.revision}`
        if (!this.savedOutputKeys.has(key)) {
          this.savedOutputKeys.add(key)
          savedOutputs.push({
            id: key,
            kind: "artifact",
            label: `${formatArtifactRefShort(artRef)} (已保存修订)`,
            artifactRef: { ...artRef },
            receiptOperationId: null,
            operationId: "run.preserved",
            confirmedAt: params.run.updatedAt,
            sequence: params.run.latestSeq,
          })
        }
      }
    }

    const terminalReason =
      params.run.terminalReason ??
      (params.run.status === "cancelled" ? "用户主动停止运行" : "运行结束")

    this.commit(
      {
        ...this.state,
        runId: params.run.runId,
        runTitle: params.run.title,
        runStatus: params.run.status,
        terminalReason,
        stopLifecycle: "stopped",
        linkedJobs: params.linkedJobs ?? this.state.linkedJobs,
        cancelledJobIds: params.cancelledJobIds ?? this.state.cancelledJobIds,
        savedOutputs,
        unsavedItems: [],
        draft: reconcileTerminalDraft(this.state.draft),
      },
      `运行已终止（${terminalReason}），共确认保存 ${savedOutputs.length} 项成果。`,
    )
  }

  /**
   * Handles SSE disconnect: immediately enters `reconnecting` ("正在重连")
   * and disables mutating actions until snapshot resync completes!
   */
  handleDisconnect(reason?: string): void {
    if (this.state.connectionState === "reconnecting") return
    this.onDisconnectFn?.()
    this.commit(
      {
        ...this.state,
        connectionState: "reconnecting",
        lastError: reason ?? null,
      },
      "实时连接已断开，正在重连；操作已暂缓，待快照校正后开放。",
    )
  }

  /**
   * Applies a fresh Core snapshot (`run.inspect` / `RunSseResyncSnapshot`),
   * strictly deduplicating any `(runId, seq)` events already rendered,
   * reconciling pending approvals & saved outputs, and ONLY THEN re-enabling controls!
   */
  applySnapshotResync(
    snapshotInput: ResearchRunSnapshotData | RunSseResyncSnapshot,
    options?: {
      readonly execAuthorizations?: readonly ExecAuthorizationCard[]
      readonly pendingReviews?: readonly {
        readonly review: ReviewRequestRecord
        readonly isBaselineStale?: boolean
        readonly staleReason?: string | null
      }[]
    },
  ): void {
    const snapshot: ResearchRunSnapshotData =
      "resyncRequired" in snapshotInput && snapshotInput.resyncRequired === true
        ? (snapshotInput as RunSseResyncSnapshot).snapshot
        : (snapshotInput as ResearchRunSnapshotData)

    // Enter resyncing phase before applying calibration
    this.commit({
      ...this.state,
      connectionState: "resyncing",
    })

    if (this.state.runId !== snapshot.run.runId) {
      this.runGeneration += 1
      this.seenEventKeys.clear()
      this.savedOutputKeys.clear()
      this.state = {
        ...this.state,
        runId: snapshot.run.runId,
        runTitle: snapshot.run.title,
        allSteps: [],
        thumbnails: [],
        savedOutputs: [],
        unsavedItems: [],
        draft: null,
        pendingApprovals: [],
        lastSequence: 0,
      }
    }

    // Reconcile ordered events strictly once via idempotent (runId, seq) dedup!
    const orderedEvents = [...snapshot.events].sort((a, b) => a.seq - b.seq)
    for (const ev of orderedEvents) {
      this.ingestRunEvent(ev)
    }

    // Reconcile preserved outputs from authoritative snapshot
    const savedOutputs = [...this.state.savedOutputs]
    for (const artRef of snapshot.preservedOutputs.outputArtifacts) {
      const key = `artifact:${artRef.id}@${artRef.revision}`
      if (!this.savedOutputKeys.has(key)) {
        this.savedOutputKeys.add(key)
        savedOutputs.push({
          id: key,
          kind: "artifact",
          label: `${formatArtifactRefShort(artRef)} (已保存成果)`,
          artifactRef: { ...artRef },
          receiptOperationId: null,
          operationId: "run.snapshot",
          confirmedAt: snapshot.run.updatedAt,
          sequence: snapshot.latestSeq,
        })
      }
    }

    // Reconcile pending approvals if supplied
    let pendingApprovals = [...this.state.pendingApprovals]
    if (options?.execAuthorizations || options?.pendingReviews) {
      const nextApprovals: PendingApprovalItem[] = []
      if (options.pendingReviews) {
        for (const item of options.pendingReviews) {
          if (item.review.status === "pending") {
            nextApprovals.push(
              buildMedicalReviewApprovalItem(item.review, {
                isBaselineStale: item.isBaselineStale,
                staleReason: item.staleReason,
              }),
            )
          }
        }
      } else {
        for (const existing of pendingApprovals) {
          if (existing.kind === "medical_review") nextApprovals.push(existing)
        }
      }
      if (options.execAuthorizations) {
        for (const card of options.execAuthorizations) {
          if (card.status === "pending") {
            nextApprovals.push(buildComputeApprovalItem(card))
          }
        }
      } else {
        for (const existing of pendingApprovals) {
          if (existing.kind === "compute_authorization") nextApprovals.push(existing)
        }
      }
      pendingApprovals = nextApprovals
    }

    const snapshotIsTerminal = isTerminalRunStatus(snapshot.run.status)
    const allJobsTerminal = snapshot.linkedJobs.every((j) =>
      TERMINAL_JOB_STATUSES.has(j.status),
    )
    const stopLifecycle: AgentStopLifecycle =
      snapshot.run.status === "cancelling"
        ? "stopping"
        : snapshotIsTerminal && allJobsTerminal
          ? "stopped"
          : "none"

    const resyncedAt = new Date(this.nowMsFn()).toISOString()
    this.onReconnectFn?.()

    this.commit(
      {
        ...this.state,
        runId: snapshot.run.runId,
        runTitle: snapshot.run.title,
        runStatus: snapshot.run.status,
        terminalReason: snapshot.run.terminalReason,
        stopLifecycle,
        linkedJobs: [...snapshot.linkedJobs],
        savedOutputs,
        unsavedItems: snapshotIsTerminal ? [] : this.state.unsavedItems,
        draft: snapshotIsTerminal
          ? reconcileTerminalDraft(this.state.draft)
          : this.state.draft,
        pendingApprovals,
        lastSequence: Math.max(this.state.lastSequence, snapshot.latestSeq),
        connectionState: "connected",
        resyncCount: this.state.resyncCount + 1,
        lastResyncedAt: resyncedAt,
        lastError: null,
      },
      `已重连并校正快照至 seq=${Math.max(this.state.lastSequence, snapshot.latestSeq)}，已重新开放操作。`,
    )
  }

  /**
   * Triggers real Core snapshot resync via `onRequestResync` callback after a disconnect.
   */
  async reconnectAndResync(): Promise<boolean> {
    const runId = this.state.runId
    if (!runId || !this.onRequestResyncFn) return false

    const gen = this.runGeneration
    this.commit({
      ...this.state,
      connectionState: "resyncing",
    })

    try {
      const res = await this.onRequestResyncFn(runId, this.state.lastSequence)
      if (gen !== this.runGeneration || this.state.runId !== runId) {
        return false
      }
      if (!res) {
        this.commit({
          ...this.state,
          connectionState: "reconnecting",
        })
        return false
      }
      this.applySnapshotResync(res.snapshot, {
        execAuthorizations: res.execAuthorizations,
        pendingReviews: res.pendingReviews,
      })
      return true
    } catch (err) {
      if (gen !== this.runGeneration || this.state.runId !== runId) {
        return false
      }
      const msg = err instanceof Error ? err.message : "快照校正失败"
      this.commit(
        {
          ...this.state,
          connectionState: "reconnecting",
          lastError: msg,
        },
        `快照校正失败，仍在重连：${msg}`,
      )
      return false
    }
  }

  setOsPrefersReducedMotion(reduced: boolean): void {
    if (this.state.osPrefersReducedMotion === reduced) return
    this.commit({
      ...this.state,
      osPrefersReducedMotion: reduced,
    })
  }

  setUserReducedMotion(reduced: boolean | null): void {
    if (this.state.userReducedMotionOverride === reduced) return
    const nextEffective = reduced ?? this.state.osPrefersReducedMotion
    this.commit(
      {
        ...this.state,
        userReducedMotionOverride: reduced,
      },
      nextEffective
        ? "已关闭动效，所有文字、状态符号、进度与停止按钮保持完整可用。"
        : "已开启动效（仅作用于边缘与侧栏缩略图）。",
    )
  }

  toggleReducedMotion(): boolean {
    const next = !this.state.reducedMotion
    this.setUserReducedMotion(next)
    return next
  }

  /**
   * Helper for Studio approval buttons to optimistically track a resolved decision
   * once Core confirms `exec.decideAuthorization` or `review.approve/reject`.
   */
  resolveComputeAuthorizationLocally(
    authorizationId: string,
    decision: ExecDecision,
  ): void {
    const id = `exec:${authorizationId}`
    const nextApprovals = this.state.pendingApprovals.filter((item) => item.id !== id)
    this.commit(
      {
        ...this.state,
        pendingApprovals: nextApprovals,
      },
      decision === "approve"
        ? `已允许本次计算 (${authorizationId})，医学认可版本未改变。`
        : decision === "save_draft_only"
          ? `已将计算脚本保存为草稿 (${authorizationId})。`
          : `已拒绝本次计算 (${authorizationId})。`,
    )
  }

  resolveMedicalReviewLocally(
    reviewId: string,
    decision: "approved" | "rejected",
  ): void {
    const id = `review:${reviewId}`
    const nextApprovals = this.state.pendingApprovals.filter((item) => item.id !== id)
    this.commit(
      {
        ...this.state,
        pendingApprovals: nextApprovals,
      },
      decision === "approved"
        ? `已批准医学候选修订 (${reviewId})。`
        : `已拒绝医学候选修订 (${reviewId})。`,
    )
  }
}
