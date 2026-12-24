import type {
  HostSessionScope,
  HostToolDefinition,
  HostToolExecutionContext,
  HostToolExecutionResult,
  HostToolRegistryPort,
} from "@medical-spatial/agent-sdk"
import type {
  ArtifactRef,
  CommentEvidenceRef,
  DistanceDefinition,
  DistancePointOperand,
  ExecEnvironmentLock,
  ExecExpectedOutputs,
  ExecInputScopeInput,
  ExecResourceBudget,
  LocalBinaryPatchSpec,
  MaskBboxXYZHalfOpen,
  ObservationBundleItemRequest,
  ObservationBundleMode,
  ObservationPlane,
  PatchEncoding,
  SurfaceDistanceApproximationMode,
  Vec3,
  VerificationEvidenceBundle,
  VerificationPillarName,
} from "@medical-spatial/contracts"
import type { MedicalSpatialClient } from "@medical-spatial/sdk"
import {
  STUDIO_PI_STRICTLY_EXCLUDED_TOOLS,
  StudioUiBridgeError,
  assertAgentToolNotExcluded,
  isStrictlyExcludedAgentTool,
  type StudioCoreReceiptPrecheckRecord,
  type StudioLiveUiFocusRequest,
  type StudioTaskAuthorizationScope,
} from "./contracts"
import type { StudioLiveUiBridge } from "./live-ui-bridge"
import { getStudioToolSchemaCatalog } from "./tool-schemas"

export interface StudioPiToolRegistryMetrics {
  observationCalls: number
  observationPixelsTotal: number
  coreWriteCalls: number
  coreDuplicateWriteCalls: number
  coreReceiptPrecheckHits: number
  liveUiCalls: number
  liveUiUnavailableCount: number
  execRunCalls: number
  execAuthorizationRequests: number
  excludedToolRejections: number
  discoveryPayloadBytes: number
  toolPromptBytes: number
  discoveryRoundTrips: number
  invalidArgRetries: number
}

export interface StudioPiToolRegistryOptions {
  readonly client: MedicalSpatialClient
  readonly getTaskScope: () => StudioTaskAuthorizationScope
  readonly liveUiBridge: StudioLiveUiBridge
  /**
   * Optional mode flag indicating read-only replay or crash-restore inspection.
   * When true, `exec.run` is strictly blocked from auto-executing scripts.
   */
  readonly isReplayOrRestoreMode?: () => boolean
  /**
   * Optional test/verification hook invoked right AFTER a Core write commits
   * and BEFORE Pi writes its local tool receipt. Throwing from this hook
   * cleanly simulates a Pi process crash after Core durability.
   */
  readonly onAfterCoreWriteBeforePiPersist?: (event: {
    readonly toolName: string
    readonly idempotencyKey: string
    readonly externalReceiptId: string | null
    readonly output: unknown
  }) => void | Promise<void>
  readonly onReceiptPrecheck?: (record: StudioCoreReceiptPrecheckRecord) => void
}

export interface StudioPiToolRegistryHandle {
  readonly port: HostToolRegistryPort
  readonly getMetrics: () => StudioPiToolRegistryMetrics
  readonly resetMetrics: () => void
  readonly invalidateDiscoveryCache: () => void
  readonly listExcludedToolNames: () => readonly string[]
  readonly checkCoreReceiptForIdempotencyKey: (
    toolName: string,
    idempotencyKey: string,
    contextArgs?: Record<string, unknown>,
  ) => Promise<StudioCoreReceiptPrecheckRecord>
}

const utf8Encoder = new TextEncoder()

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength
}

function isPermissionOrAuthError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  const rec = err as { code?: unknown; httpStatus?: unknown; status?: unknown }
  if (rec.httpStatus === 401 || rec.httpStatus === 403) return true
  if (rec.status === 401 || rec.status === 403) return true
  return rec.code === "PERMISSION_DENIED" || rec.code === "UNAUTHORIZED"
}

function isSameArtifactRef(a: ArtifactRef, b: ArtifactRef): boolean {
  return a.id === b.id && a.revision === b.revision
}

function isFiniteVec3(value: unknown): value is Vec3 {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((n) => typeof n === "number" && Number.isFinite(n))
  )
}

function asArtifactRef(value: unknown, fallback?: ArtifactRef | null): ArtifactRef {
  if (
    value &&
    typeof value === "object" &&
    typeof (value as ArtifactRef).id === "string" &&
    typeof (value as ArtifactRef).revision === "number"
  ) {
    return {
      id: (value as ArtifactRef).id,
      revision: (value as ArtifactRef).revision,
    }
  }
  if (fallback) return fallback
  throw new StudioUiBridgeError(
    "SCOPE_VERIFICATION_FAILED",
    "Required ArtifactRef was missing or invalid.",
  )
}

function assertScopeMatchesHostSession(
  taskScope: StudioTaskAuthorizationScope,
  hostScope: HostSessionScope,
): void {
  const hostProjectId =
    typeof hostScope.domainAttributes.projectId === "string"
      ? hostScope.domainAttributes.projectId
      : null
  if (
    hostScope.workspaceId !== taskScope.workspaceId ||
    (hostProjectId !== null && hostProjectId !== taskScope.projectId) ||
    hostScope.authorizationEpoch !== taskScope.authorizationEpoch
  ) {
    throw new StudioUiBridgeError(
      "SCOPE_VERIFICATION_FAILED",
      "Studio task scope does not match the active Pi session authorization scope/epoch.",
      {
        taskWorkspaceId: taskScope.workspaceId,
        hostWorkspaceId: hostScope.workspaceId,
        taskProjectId: taskScope.projectId,
        hostProjectId,
        taskEpoch: taskScope.authorizationEpoch,
        hostEpoch: hostScope.authorizationEpoch,
      },
    )
  }
}

function isExplicitNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  const rec = err as {
    httpStatus?: unknown
    status?: unknown
    code?: unknown
  }
  if (rec.httpStatus === 404 || rec.status === 404) return true
  if (
    rec.code === "RUN_NOT_FOUND" ||
    rec.code === "RESOURCE_NOT_FOUND" ||
    rec.code === "NOT_FOUND" ||
    rec.code === "DRAFT_NOT_FOUND" ||
    rec.code === "COMMENT_NOT_FOUND"
  ) {
    return true
  }
  return false
}

function throwPrecheckUnavailable(
  toolName: string,
  idempotencyKey: string,
  source: string,
  err: unknown,
): never {
  const errObj =
    err && typeof err === "object"
      ? (err as { code?: unknown; httpStatus?: unknown; message?: unknown })
      : null
  throw new StudioUiBridgeError(
    "RECEIPT_PRECHECK_UNAVAILABLE",
    `Receipt-first Core pre-check (${source}) failed for "${toolName}"; refusing to re-execute mutating write fail-open.`,
    {
      toolName,
      idempotencyKey,
      source,
      causeCode: typeof errObj?.code === "string" ? errObj.code : "UNKNOWN",
      causeHttpStatus:
        typeof errObj?.httpStatus === "number" ? errObj.httpStatus : null,
      causeMessage:
        typeof errObj?.message === "string" ? errObj.message : String(err),
    },
  )
}

function extractReceiptStepOutput(
  params: Record<string, unknown> | undefined,
  idempotencyKey: string,
): boolean {
  if (!params) return false
  return params.idempotencyKey === idempotencyKey
}

/**
 * Builds the task-scoped Studio Pi tool registry (`apps/studio/src/ui-bridge/`).
 *
 * - Registers ONLY authorized Medical SDK, Observation, and (when enabled) Live UI actions.
 * - Strictly excludes shell/bash, disk I/O, arbitrary network upload, and human-only
 *   `review.approve`, `review.reject`, and `exec.decideAuthorization`.
 * - Performs receipt-first Core pre-checks before mutating Core writes so a crashed
 *   and restarted Pi process NEVER re-executes an already-committed Core mutation.
 */
export function createStudioPiToolRegistry(
  options: StudioPiToolRegistryOptions,
): StudioPiToolRegistryHandle {
  const metrics: StudioPiToolRegistryMetrics = {
    observationCalls: 0,
    observationPixelsTotal: 0,
    coreWriteCalls: 0,
    coreDuplicateWriteCalls: 0,
    coreReceiptPrecheckHits: 0,
    liveUiCalls: 0,
    liveUiUnavailableCount: 0,
    execRunCalls: 0,
    execAuthorizationRequests: 0,
    excludedToolRejections: 0,
    discoveryPayloadBytes: 0,
    toolPromptBytes: 0,
    discoveryRoundTrips: 0,
    invalidArgRetries: 0,
  }

  const discoveryCache = new Map<string, Set<string> | null>()
  const schemaCatalog = getStudioToolSchemaCatalog()

  const withSchemaMeta = (
    schemaKey: string,
    tool: HostToolDefinition,
  ): HostToolDefinition => {
    const meta = schemaCatalog[schemaKey]
    if (!meta) return tool
    return {
      ...tool,
      parameters: meta.parameters,
      ...(meta.hostBoundFields ? { hostBoundFields: meta.hostBoundFields } : {}),
      ...(meta.units ? { units: meta.units } : {}),
      ...(meta.coreOperationId ? { coreOperationId: meta.coreOperationId } : {}),
      actionKind: meta.actionKind,
    }
  }

  const invalidateDiscoveryCache = () => {
    discoveryCache.clear()
  }

  function assertHostPinnedArtifactRef(
    value: unknown,
    expectedRef: ArtifactRef,
    toolName: string,
    fieldName: string,
  ): void {
    if (value === undefined) return
    const requested =
      value &&
      typeof value === "object" &&
      typeof (value as ArtifactRef).id === "string" &&
      typeof (value as ArtifactRef).revision === "number"
        ? (value as ArtifactRef)
        : null
    if (!requested || !isSameArtifactRef(requested, expectedRef)) {
      metrics.invalidArgRetries += 1
      throw new StudioUiBridgeError(
        "SCOPE_VERIFICATION_FAILED",
        `${toolName} ${fieldName} is host-bound and cannot override pinnedVolumeRef.`,
        { toolName, fieldName, pinnedVolumeRef: expectedRef },
      )
    }
  }

  /**
   * Stage 1 progressive discovery: fetches compact authorized operation IDs via
   * `workspace.inspect` (falling back to `project.inspect` when principal lacks
   * `workspace:read`), cached per `(workspaceId, projectId, epoch, taskIntent)`.
   */
  async function discoverAuthorizedOperationIds(
    scope: StudioTaskAuthorizationScope,
  ): Promise<Set<string> | null> {
    const cacheKey = `${scope.workspaceId}::${scope.projectId}::${scope.authorizationEpoch}::${scope.taskIntent}`
    if (discoveryCache.has(cacheKey)) {
      return discoveryCache.get(cacheKey) ?? null
    }

    const clientAny = options.client as {
      workspaceInspect?: (opts?: {
        workspaceId?: string
        includeJobs?: boolean
        projectLimit?: number
      }) => Promise<{ availableOperationIds?: readonly string[] }>
    }

    let triedWorkspaceInspect = false
    if (typeof clientAny.workspaceInspect === "function") {
      triedWorkspaceInspect = true
      metrics.discoveryRoundTrips += 1
      try {
        const inspected = await clientAny.workspaceInspect({
          workspaceId: scope.workspaceId,
          includeJobs: false,
          projectLimit: 1,
        })
        metrics.discoveryPayloadBytes += utf8ByteLength(
          JSON.stringify(inspected),
        )
        const ids = Array.isArray(inspected.availableOperationIds)
          ? new Set(inspected.availableOperationIds)
          : null
        discoveryCache.set(cacheKey, ids)
        return ids
      } catch (err) {
        if (!isPermissionOrAuthError(err)) {
          throw err
        }
      }
    }

    const pc = projectClient(scope) as unknown as {
      inspect?: (opts?: {
        limit?: number
      }) => Promise<{ availableOperationIds?: readonly string[] }>
    }
    if (typeof pc.inspect === "function") {
      metrics.discoveryRoundTrips += 1
      try {
        const inspected = await pc.inspect({ limit: 1 })
        metrics.discoveryPayloadBytes += utf8ByteLength(
          JSON.stringify(inspected),
        )
        const ids = Array.isArray(inspected.availableOperationIds)
          ? new Set(inspected.availableOperationIds)
          : null
        discoveryCache.set(cacheKey, ids)
        return ids
      } catch (err) {
        if (isPermissionOrAuthError(err)) {
          const empty = new Set<string>()
          discoveryCache.set(cacheKey, empty)
          return empty
        }
        throw err
      }
    }

    if (triedWorkspaceInspect) {
      // workspace.inspect denied and no project.inspect available -> fail closed
      const empty = new Set<string>()
      discoveryCache.set(cacheKey, empty)
      return empty
    }

    // Minimal unit-test client stub without inspect methods
    discoveryCache.set(cacheKey, null)
    return null
  }

  const projectClient = (scope: StudioTaskAuthorizationScope) =>
    options.client.projects.open(scope.projectId, {
      workspaceId: scope.workspaceId,
    })

  /**
   * Receipt-first Core pre-check: queries Core run events & domain state BEFORE
   * executing a write tool so crash-restart never duplicates an already-succeeded
   * Core mutation even when Pi's local receipt store lost the final write.
   *
   * Fails CLOSED (`RECEIPT_PRECHECK_UNAVAILABLE`) on unexpected transport/5xx/auth
   * errors rather than falling open to re-execute mutating writes.
   */
  async function checkCoreReceiptForIdempotencyKey(
    toolName: string,
    idempotencyKey: string,
    contextArgs?: Record<string, unknown>,
  ): Promise<StudioCoreReceiptPrecheckRecord> {
    const scope = options.getTaskScope()
    const pc = projectClient(scope)

    // 1. Primary receipt lookup: check ResearchRun event ledger on Core
    if (scope.runId) {
      try {
        const runInspected = await pc.runs.inspect(scope.runId, {
          includeEvents: true,
          limit: 500,
        })
        const matchingEvent = runInspected.events.find((ev) => {
          if (ev.stepStatus === "failed") return false
          const payloadParams = (ev.params ?? undefined) as
            | Record<string, unknown>
            | undefined
          if (extractReceiptStepOutput(payloadParams, idempotencyKey)) {
            return true
          }
          if (ev.stepId === `step-${idempotencyKey}`) return true
          return false
        })
        if (matchingEvent) {
          const rec: StudioCoreReceiptPrecheckRecord = {
            toolName,
            idempotencyKey,
            foundInCore: true,
            externalReceiptId:
              matchingEvent.receiptOperationId ??
              matchingEvent.reviewId ??
              matchingEvent.stepId ??
              `core-run-seq-${matchingEvent.sequence}`,
            output: {
              replayedFromCoreReceipt: true,
              runId: scope.runId,
              sequence: matchingEvent.sequence,
              operationId: matchingEvent.operationId,
              outputs: matchingEvent.outputs,
              reviewId: matchingEvent.reviewId ?? null,
              params: matchingEvent.params ?? {},
            },
          }
          metrics.coreReceiptPrecheckHits += 1
          options.onReceiptPrecheck?.(rec)
          return rec
        }
      } catch (err) {
        if (!isExplicitNotFoundError(err)) {
          throwPrecheckUnavailable(toolName, idempotencyKey, "runs.inspect", err)
        }
      }
    }

    // 2. Resource-specific fallback checks on Core (covers crash BEFORE runs.recordStep!)
    if (
      (toolName === "draft.applyPatch" || toolName === "draft.applyStroke") &&
      typeof contextArgs?.draftId === "string" &&
      contextArgs.draftId.length > 0
    ) {
      const targetDraftId = contextArgs.draftId
      try {
        const inspectedDraft = await pc.drafts.inspect(targetDraftId)
        const expectedHead =
          contextArgs.expectedHead &&
          typeof contextArgs.expectedHead === "object"
            ? (contextArgs.expectedHead as ArtifactRef)
            : null
        const draftBase = inspectedDraft.draft.base
        const draftHead = inspectedDraft.draft.head
        const targetsOriginalBase =
          expectedHead !== null &&
          expectedHead.id === draftBase.id &&
          expectedHead.revision === draftBase.revision
        if (targetsOriginalBase && draftHead.revision > draftBase.revision) {
          const rec: StudioCoreReceiptPrecheckRecord = {
            toolName,
            idempotencyKey,
            foundInCore: true,
            externalReceiptId: `${draftHead.id}@${draftHead.revision}`,
            output: {
              replayedFromCoreReceipt: true,
              draftId: targetDraftId,
              head: draftHead,
              base: draftBase,
              reason: "draft_head_already_advanced_beyond_expected_base",
            },
          }
          metrics.coreReceiptPrecheckHits += 1
          options.onReceiptPrecheck?.(rec)
          return rec
        }
      } catch (err) {
        if (!isExplicitNotFoundError(err)) {
          throwPrecheckUnavailable(
            toolName,
            idempotencyKey,
            "drafts.inspect",
            err,
          )
        }
      }
    }

    if (toolName === "draft.submitReview") {
      try {
        const reviews = await pc.reviews.list()
        const matched = reviews.items.find(
          (r) =>
            r.note?.includes(`[idem:${idempotencyKey}]`) ||
            r.reviewId === `rev-${idempotencyKey}`,
        )
        if (matched) {
          const rec: StudioCoreReceiptPrecheckRecord = {
            toolName,
            idempotencyKey,
            foundInCore: true,
            externalReceiptId: matched.reviewId,
            output: {
              replayedFromCoreReceipt: true,
              reviewId: matched.reviewId,
              status: matched.status,
              candidate: matched.candidate,
              validationId: matched.validationReport.validationId,
              contentHash: matched.contentHash,
            },
          }
          metrics.coreReceiptPrecheckHits += 1
          options.onReceiptPrecheck?.(rec)
          return rec
        }
      } catch (err) {
        if (!isExplicitNotFoundError(err)) {
          throwPrecheckUnavailable(toolName, idempotencyKey, "reviews.list", err)
        }
      }
    }

    if (toolName === "draft.create") {
      try {
        const drafts = await pc.drafts.list()
        const matched = drafts.items.find(
          (d) => d.draftId === `draft-${idempotencyKey}`,
        )
        if (matched) {
          const rec: StudioCoreReceiptPrecheckRecord = {
            toolName,
            idempotencyKey,
            foundInCore: true,
            externalReceiptId: matched.draftId,
            output: {
              replayedFromCoreReceipt: true,
              draft: matched,
            },
          }
          metrics.coreReceiptPrecheckHits += 1
          options.onReceiptPrecheck?.(rec)
          return rec
        }
      } catch (err) {
        if (!isExplicitNotFoundError(err)) {
          throwPrecheckUnavailable(toolName, idempotencyKey, "drafts.list", err)
        }
      }
    }

    if (toolName === "comment.reply" && scope.commentId) {
      try {
        const inspected = await pc.comments.inspect(scope.commentId, {
          includeReplies: true,
        })
        const matched = inspected.replies.find(
          (rep) => rep.replyId === `reply-${idempotencyKey}`,
        )
        if (matched) {
          const rec: StudioCoreReceiptPrecheckRecord = {
            toolName,
            idempotencyKey,
            foundInCore: true,
            externalReceiptId: matched.replyId,
            output: {
              replayedFromCoreReceipt: true,
              reply: matched,
            },
          }
          metrics.coreReceiptPrecheckHits += 1
          options.onReceiptPrecheck?.(rec)
          return rec
        }
      } catch (err) {
        if (!isExplicitNotFoundError(err)) {
          throwPrecheckUnavailable(
            toolName,
            idempotencyKey,
            "comments.inspect",
            err,
          )
        }
      }
    }

    if (toolName === "exec.requestAuthorization") {
      try {
        const list = await pc.exec.listAuthorizations({
          ...(scope.runId ? { runId: scope.runId } : {}),
        })
        const matched = list.items.find(
          (item) => item.authorizationId === `auth-${idempotencyKey}`,
        )
        if (matched) {
          const rec: StudioCoreReceiptPrecheckRecord = {
            toolName,
            idempotencyKey,
            foundInCore: true,
            externalReceiptId: matched.authorizationId,
            output: {
              replayedFromCoreReceipt: true,
              authorization: matched,
            },
          }
          metrics.coreReceiptPrecheckHits += 1
          options.onReceiptPrecheck?.(rec)
          return rec
        }
      } catch (err) {
        if (!isExplicitNotFoundError(err)) {
          throwPrecheckUnavailable(
            toolName,
            idempotencyKey,
            "exec.listAuthorizations",
            err,
          )
        }
      }
    }

    const notFound: StudioCoreReceiptPrecheckRecord = {
      toolName,
      idempotencyKey,
      foundInCore: false,
    }
    options.onReceiptPrecheck?.(notFound)
    return notFound
  }

  async function recordRunStepBestEffort(
    scope: StudioTaskAuthorizationScope,
    params: {
      readonly idempotencyKey: string
      readonly operationId: string
      readonly eventKind?: "step.recorded" | "observation.recorded" | "review.linked"
      readonly stepParams?: Record<string, unknown>
      readonly inputs?: readonly ArtifactRef[]
      readonly outputs?: readonly ArtifactRef[]
      readonly receiptOperationId?: string
      readonly reviewId?: string
    },
  ): Promise<void> {
    if (!scope.runId) return
    const pc = projectClient(scope)
    try {
      await pc.runs.recordStep({
        runId: scope.runId,
        stepId: `step-${params.idempotencyKey}`,
        eventKind: params.eventKind ?? "step.recorded",
        operationId: params.operationId,
        stepStatus: "succeeded",
        params: {
          ...(params.stepParams ?? {}),
          idempotencyKey: params.idempotencyKey,
        },
        ...(params.inputs ? { inputs: params.inputs } : {}),
        ...(params.outputs ? { outputs: params.outputs } : {}),
        ...(params.receiptOperationId
          ? { receiptOperationId: params.receiptOperationId }
          : {}),
        ...(params.reviewId ? { reviewId: params.reviewId } : {}),
        idempotencyKey: `run-step-${params.idempotencyKey}`,
      })
    } catch {
      // Best-effort run step logging (e.g. if run is already completed or unit test mock)
    }
  }

  function buildReadTools(): HostToolDefinition[] {
    return [
      {
        name: "observation.bundle",
        description:
          "Collect multiple spatially-aligned read-only observations (montage, crop, inspect, verify) against pinned revisions.",
        sideEffectKind: "read",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          const pc = projectClient(scope)
          const out = await pc.observations.bundle({
            volume: asArtifactRef(args.volume, scope.pinnedVolumeRef),
            ...(args.segmentation || scope.pinnedSegmentationRef
              ? {
                  segmentation: asArtifactRef(
                    args.segmentation,
                    scope.pinnedSegmentationRef,
                  ),
                }
              : {}),
            ...(args.baselineSegmentation
              ? {
                  baselineSegmentation: asArtifactRef(args.baselineSegmentation),
                }
              : {}),
            ...(typeof args.draftId === "string" ? { draftId: args.draftId } : {}),
            ...(Array.isArray(args.anchorLPS)
              ? { anchorLPS: args.anchorLPS as Vec3 }
              : {}),
            ...(typeof args.commentId === "string"
              ? { commentId: args.commentId }
              : scope.commentId
                ? { commentId: scope.commentId }
                : {}),
            ...(Array.isArray(args.roiIjk)
              ? { roiIjk: args.roiIjk as MaskBboxXYZHalfOpen }
              : scope.roiBoundsIjk
                ? { roiIjk: scope.roiBoundsIjk }
                : {}),
            ...(typeof args.mode === "string"
              ? { mode: args.mode as ObservationBundleMode }
              : {}),
            ...(Array.isArray(args.verificationPillars)
              ? {
                  verificationPillars:
                    args.verificationPillars as VerificationPillarName[],
                }
              : {}),
            ...(typeof args.windowWidth === "number"
              ? { windowWidth: args.windowWidth }
              : {}),
            ...(typeof args.windowLevel === "number"
              ? { windowLevel: args.windowLevel }
              : {}),
            ...(scope.runId ? { runId: scope.runId } : {}),
            ...(Array.isArray(args.items)
              ? { items: args.items as ObservationBundleItemRequest[] }
              : {}),
          })
          const bundlePixels = Number(
            (out.metrics as Record<string, unknown> | undefined)?.actualPixels ??
              (out.metrics as Record<string, unknown> | undefined)
                ?.totalPixels ??
              (out.metrics as Record<string, unknown> | undefined)
                ?.estimatedPixels ??
              0,
          )
          metrics.observationCalls += 1
          metrics.observationPixelsTotal += Number.isFinite(bundlePixels)
            ? bundlePixels
            : 0
          return {
            output: out,
            externalReceiptId: out.bundleId,
            observationSummary: `Observed bundle ${out.bundleId} (${out.status}, ${out.items.length} items, ${bundlePixels} px)`,
          }
        },
      },
      {
        name: "image.slice",
        description:
          "Read a single headless 2D slice at specified plane/index/window without disturbing the user viewport.",
        sideEffectKind: "read",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          assertHostPinnedArtifactRef(
            args.volume,
            scope.pinnedVolumeRef,
            "image.slice",
            "volume",
          )
          const rawPlane = args.plane ?? "axial"
          if (
            rawPlane !== "axial" &&
            rawPlane !== "coronal" &&
            rawPlane !== "sagittal"
          ) {
            metrics.invalidArgRetries += 1
            throw new StudioUiBridgeError(
              "INVALID_TOOL_ARGUMENTS",
              'image.slice "plane" must be "axial", "coronal", or "sagittal".',
              { toolName: "image.slice", plane: rawPlane },
            )
          }
          const sliceIndex =
            args.sliceIndex === undefined ? 0 : args.sliceIndex
          if (
            typeof sliceIndex !== "number" ||
            !Number.isInteger(sliceIndex) ||
            sliceIndex < 0
          ) {
            metrics.invalidArgRetries += 1
            throw new StudioUiBridgeError(
              "INVALID_TOOL_ARGUMENTS",
              'image.slice "sliceIndex" must be a non-negative integer (0-based voxel index).',
              { toolName: "image.slice", sliceIndex },
            )
          }
          if (
            args.windowWidth !== undefined &&
            (typeof args.windowWidth !== "number" ||
              !Number.isFinite(args.windowWidth) ||
              args.windowWidth <= 0)
          ) {
            metrics.invalidArgRetries += 1
            throw new StudioUiBridgeError(
              "INVALID_TOOL_ARGUMENTS",
              'image.slice "windowWidth" must be a finite positive number (HU).',
              { toolName: "image.slice", windowWidth: args.windowWidth },
            )
          }
          if (
            args.windowLevel !== undefined &&
            (typeof args.windowLevel !== "number" ||
              !Number.isFinite(args.windowLevel))
          ) {
            metrics.invalidArgRetries += 1
            throw new StudioUiBridgeError(
              "INVALID_TOOL_ARGUMENTS",
              'image.slice "windowLevel" must be a finite number (HU).',
              { toolName: "image.slice", windowLevel: args.windowLevel },
            )
          }
          const pc = projectClient(scope)
          const out = await pc.observations.slice({
            volume: scope.pinnedVolumeRef,
            plane: rawPlane,
            sliceIndex,
            ...(typeof args.windowWidth === "number"
              ? { windowWidth: args.windowWidth }
              : {}),
            ...(typeof args.windowLevel === "number"
              ? { windowLevel: args.windowLevel }
              : {}),
            ...(scope.runId ? { runId: scope.runId } : {}),
          })
          metrics.observationCalls += 1
          metrics.observationPixelsTotal += out.widthPx * out.heightPx
          return {
            output: out,
            externalReceiptId: out.observationId,
            observationSummary: `Observed ${out.plane ?? "axial"} slice z=${sliceIndex} (${out.widthPx}x${out.heightPx})`,
          }
        },
      },
      {
        name: "image.montage",
        description:
          "Read an ordered multi-slice montage (e.g. slices 12-16) independently of the user viewport.",
        sideEffectKind: "read",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          const pc = projectClient(scope)
          const out = await pc.observations.montage({
            volume: asArtifactRef(args.volume, scope.pinnedVolumeRef),
            ...(args.segmentation || scope.pinnedSegmentationRef
              ? {
                  segmentation: asArtifactRef(
                    args.segmentation,
                    scope.pinnedSegmentationRef,
                  ),
                }
              : {}),
            plane: (args.plane as ObservationPlane | undefined) ?? "axial",
            ...(Array.isArray(args.sliceIndices)
              ? { sliceIndices: args.sliceIndices as number[] }
              : {}),
            ...(typeof args.startSlice === "number"
              ? { startSlice: args.startSlice }
              : {}),
            ...(typeof args.count === "number" ? { count: args.count } : {}),
            ...(typeof args.windowWidth === "number"
              ? { windowWidth: args.windowWidth }
              : {}),
            ...(typeof args.windowLevel === "number"
              ? { windowLevel: args.windowLevel }
              : {}),
            ...(scope.runId ? { runId: scope.runId } : {}),
          })
          metrics.observationCalls += 1
          metrics.observationPixelsTotal += out.widthPx * out.heightPx
          return {
            output: out,
            externalReceiptId: out.observationId,
            observationSummary: `Observed montage (${out.tiles.length} tiles, ${out.widthPx}x${out.heightPx})`,
          }
        },
      },
      {
        name: "image.crop",
        description:
          "Read a high-resolution ROI crop around the spatial anchor on pinned revisions.",
        sideEffectKind: "read",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          const pc = projectClient(scope)
          const out = await pc.observations.crop({
            volume: asArtifactRef(args.volume, scope.pinnedVolumeRef),
            plane: (args.plane as ObservationPlane | undefined) ?? "axial",
            ...(typeof args.sliceIndex === "number"
              ? { sliceIndex: args.sliceIndex }
              : {}),
            ...(Array.isArray(args.centerLPS)
              ? { centerLPS: args.centerLPS as Vec3 }
              : {}),
            ...(Array.isArray(args.anchorLPS)
              ? { anchorLPS: args.anchorLPS as Vec3 }
              : {}),
            ...(Array.isArray(args.sizePx)
              ? { sizePx: args.sizePx as [number, number] }
              : {}),
            ...(scope.runId ? { runId: scope.runId } : {}),
          })
          metrics.observationCalls += 1
          metrics.observationPixelsTotal += out.widthPx * out.heightPx
          return {
            output: out,
            externalReceiptId: out.observationId,
            observationSummary: `Observed ROI crop (${out.widthPx}x${out.heightPx})`,
          }
        },
      },
      {
        name: "segmentation.inspect",
        description:
          "Inspect segment labels, voxel counts, volumes, and bounding boxes for a pinned segmentation revision.",
        sideEffectKind: "read",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          const segRef = asArtifactRef(
            args.segmentation,
            scope.pinnedSegmentationRef,
          )
          const pc = projectClient(scope)
          const out = await pc.segmentations.inspect(segRef.id, segRef.revision)
          metrics.observationCalls += 1
          return {
            output: out,
            externalReceiptId: `${segRef.id}@${segRef.revision}`,
            observationSummary: `Inspected segmentation ${segRef.id}@${segRef.revision} (${out.segments.length} segments)`,
          }
        },
      },
      {
        name: "history.diff",
        description:
          "Compute voxel-level diff between baseline and candidate segmentation revisions.",
        sideEffectKind: "read",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          const pc = projectClient(scope)
          const from = asArtifactRef(args.from, scope.pinnedSegmentationRef)
          const to = asArtifactRef(args.to)
          const out = await pc.history.diff({
            from,
            to,
            ...(Array.isArray(args.segmentIds)
              ? { segmentIds: args.segmentIds as string[] }
              : {}),
          })
          metrics.observationCalls += 1
          return {
            output: out,
            externalReceiptId: `diff:${from.id}@${from.revision}->${to.id}@${to.revision}`,
            observationSummary: `Diff ${from.id}@${from.revision} -> ${to.id}@${to.revision}`,
          }
        },
      },
      {
        name: "comment.get",
        description:
          "Read spatial comment metadata, pinned anchor, deliveries, grants, and replies.",
        sideEffectKind: "read",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          const commentId =
            typeof args.commentId === "string"
              ? args.commentId
              : scope.commentId
          if (!commentId) {
            throw new StudioUiBridgeError(
              "SCOPE_VERIFICATION_FAILED",
              "commentId is required for comment.get.",
            )
          }
          const pc = projectClient(scope)
          const out = await pc.comments.inspect(commentId, {
            includeReplies: true,
            includeGrants: true,
          })
          return {
            output: out,
            externalReceiptId: commentId,
            observationSummary: `Inspected spatial comment ${commentId}`,
          }
        },
      },
      {
        name: "comment.reply",
        description:
          "Reply to an authorized spatial comment with observation citations and optional candidate/review link.",
        sideEffectKind: "write",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          if (scope.taskIntent === "readonly_replay") {
            throw new StudioUiBridgeError(
              "TASK_INTENT_DENIED",
              `comment.reply is forbidden when taskIntent="readonly_replay".`,
              { toolName: "comment.reply", taskIntent: scope.taskIntent },
            )
          }
          if (
            scope.taskIntent === "ask" &&
            (args.candidate !== undefined ||
              args.reviewId !== undefined ||
              args.linkedReviewId !== undefined)
          ) {
            metrics.invalidArgRetries += 1
            throw new StudioUiBridgeError(
              "TASK_INTENT_DENIED",
              'comment.reply with taskIntent="ask" forbids candidate, reviewId, and linkedReviewId.',
              { toolName: "comment.reply", taskIntent: scope.taskIntent },
            )
          }
          if (
            scope.commentId !== null &&
            typeof args.commentId === "string" &&
            args.commentId !== scope.commentId
          ) {
            metrics.invalidArgRetries += 1
            throw new StudioUiBridgeError(
              "SCOPE_VERIFICATION_FAILED",
              "comment.reply commentId is host-bound and cannot target another comment.",
              { toolName: "comment.reply" },
            )
          }
          const commentId =
            scope.commentId ??
            (typeof args.commentId === "string" ? args.commentId : null)
          if (!commentId) {
            throw new StudioUiBridgeError(
              "SCOPE_VERIFICATION_FAILED",
              "commentId is required for comment.reply.",
            )
          }
          const precheck = await checkCoreReceiptForIdempotencyKey(
            "comment.reply",
            ctx.idempotencyKey,
          )
          if (precheck.foundInCore) {
            return {
              output: precheck.output,
              externalReceiptId: precheck.externalReceiptId,
              observationSummary: `Replayed existing Core receipt for comment.reply (${ctx.idempotencyKey})`,
            }
          }
          const resolvedReviewId =
            typeof args.reviewId === "string"
              ? args.reviewId
              : typeof args.linkedReviewId === "string"
                ? args.linkedReviewId
                : undefined
          const resolvedNoChange =
            typeof args.noChangeNeeded === "boolean"
              ? args.noChangeNeeded
              : typeof args.noChangeConclusion === "boolean"
                ? args.noChangeConclusion
                : undefined
          const pc = projectClient(scope)
          const out = await pc.comments.reply({
            commentId,
            replyId: `reply-${ctx.idempotencyKey}`,
            ...(scope.commentGrantId
              ? { commentGrantId: scope.commentGrantId }
              : typeof args.commentGrantId === "string"
                ? { commentGrantId: args.commentGrantId }
                : {}),
            ...(scope.deliveryId
              ? { deliveryId: scope.deliveryId }
              : typeof args.deliveryId === "string"
                ? { deliveryId: args.deliveryId }
                : {}),
            sessionId: scope.sessionId,
            message:
              typeof args.message === "string"
                ? args.message
                : "Completed spatial observation.",
            ...(Array.isArray(args.observationIds)
              ? { observationIds: args.observationIds as string[] }
              : {}),
            ...(Array.isArray(args.evidenceRefs)
              ? { evidenceRefs: args.evidenceRefs as CommentEvidenceRef[] }
              : {}),
            ...(scope.taskIntent === "edit" && args.candidate
              ? { candidate: asArtifactRef(args.candidate) }
              : {}),
            ...(scope.taskIntent === "edit" && resolvedReviewId
              ? { reviewId: resolvedReviewId }
              : {}),
            ...(resolvedNoChange !== undefined
              ? { noChangeNeeded: resolvedNoChange }
              : {}),
            idempotencyKey: ctx.idempotencyKey,
          })
          metrics.coreWriteCalls += 1
          if (out.replayed) metrics.coreDuplicateWriteCalls += 1
          await recordRunStepBestEffort(scope, {
            idempotencyKey: ctx.idempotencyKey,
            operationId: "comment.reply",
            stepParams: {
              commentId,
              replyId: out.reply.replyId,
              reviewId: out.reply.reviewId ?? null,
            },
            receiptOperationId: out.receipt.operationId,
            ...(out.reply.reviewId ? { reviewId: out.reply.reviewId } : {}),
          })
          await options.onAfterCoreWriteBeforePiPersist?.({
            toolName: "comment.reply",
            idempotencyKey: ctx.idempotencyKey,
            externalReceiptId: out.receipt.operationId,
            output: out,
          })
          return {
            output: out,
            externalReceiptId: out.receipt.operationId,
            observationSummary: `Posted comment reply ${out.reply.replyId}`,
          }
        },
      },
      {
        name: "spatial.inspectDistance",
        description:
          "Inspect a pinned spatial.distance measurement artifact, endpoints, units, and live staleness diagnostics.",
        sideEffectKind: "read",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          let measurement: ArtifactRef
          try {
            measurement = asArtifactRef(args.measurement)
          } catch {
            metrics.invalidArgRetries += 1
            throw new StudioUiBridgeError(
              "INVALID_TOOL_ARGUMENTS",
              'spatial.inspectDistance requires "measurement" as { id, revision }.',
              { toolName: "spatial.inspectDistance" },
            )
          }
          const pc = projectClient(scope)
          const out = await pc.spatial.inspectDistance(measurement)
          metrics.observationCalls += 1
          return {
            output: out,
            externalReceiptId: `${measurement.id}@${measurement.revision}`,
            observationSummary: `Inspected distance ${measurement.id}@${measurement.revision} (${out.distanceMm} mm)`,
          }
        },
      },
      {
        name: "run.inspect",
        description:
          "Inspect the current ResearchRun status, event sequence, and persisted Core operation receipts.",
        sideEffectKind: "read",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          const runId =
            typeof args.runId === "string" ? args.runId : scope.runId
          if (!runId) {
            throw new StudioUiBridgeError(
              "SCOPE_VERIFICATION_FAILED",
              "runId is required for run.inspect.",
            )
          }
          const pc = projectClient(scope)
          const out = await pc.runs.inspect(runId, {
            includeEvents: true,
            limit: 500,
          })
          return {
            output: out,
            externalReceiptId: runId,
            observationSummary: `Inspected run ${runId} (status=${out.run.status}, events=${out.events.length})`,
          }
        },
      },
    ]
  }

  function buildEditTools(): HostToolDefinition[] {
    return [
      {
        name: "annotation.createPoint",
        description:
          "Save a named patient-LPS 3D point landmark anchored to the pinned volume.",
        sideEffectKind: "write",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          if (scope.taskIntent !== "edit") {
            throw new StudioUiBridgeError(
              "TASK_INTENT_DENIED",
              `annotation.createPoint requires taskIntent="edit" (current: "${scope.taskIntent}").`,
            )
          }
          assertHostPinnedArtifactRef(
            args.referenceArtifact,
            scope.pinnedVolumeRef,
            "annotation.createPoint",
            "referenceArtifact",
          )
          if (
            scope.frameId &&
            typeof args.frameId === "string" &&
            args.frameId !== scope.frameId
          ) {
            metrics.invalidArgRetries += 1
            throw new StudioUiBridgeError(
              "SCOPE_VERIFICATION_FAILED",
              "annotation.createPoint frameId is host-bound and cannot target another frame.",
              { toolName: "annotation.createPoint" },
            )
          }
          const label = typeof args.label === "string" ? args.label.trim() : ""
          if (!label || !isFiniteVec3(args.pointLPS)) {
            metrics.invalidArgRetries += 1
            throw new StudioUiBridgeError(
              "INVALID_TOOL_ARGUMENTS",
              'annotation.createPoint requires non-empty "label" and 3-element finite "pointLPS" in mm.',
              { toolName: "annotation.createPoint" },
            )
          }
          const precheck = await checkCoreReceiptForIdempotencyKey(
            "annotation.createPoint",
            ctx.idempotencyKey,
          )
          if (precheck.foundInCore) {
            return {
              output: precheck.output,
              externalReceiptId: precheck.externalReceiptId,
              observationSummary: `Replayed existing Core receipt for annotation.createPoint (${ctx.idempotencyKey})`,
            }
          }
          const pc = projectClient(scope)
          const res = await pc.annotations.createPoint({
            label,
            pointLPS: args.pointLPS,
            referenceArtifact: scope.pinnedVolumeRef,
            ...(scope.frameId ? { frameId: scope.frameId } : {}),
            ...(typeof args.segmentId === "string"
              ? { segmentId: args.segmentId }
              : {}),
            ...(typeof args.description === "string"
              ? { description: args.description }
              : {}),
            ...(typeof args.name === "string" ? { name: args.name } : {}),
            idempotencyKey: ctx.idempotencyKey,
          })
          metrics.coreWriteCalls += 1
          if (res.replayed) metrics.coreDuplicateWriteCalls += 1
          const receiptId =
            res.receipt?.operationId ??
            `${res.annotation.id}@${res.annotation.revision}`
          await recordRunStepBestEffort(scope, {
            idempotencyKey: ctx.idempotencyKey,
            operationId: "annotation.createPoint",
            stepParams: {
              label,
              annotation: res.annotation,
              pointLPS: args.pointLPS,
            },
            inputs: [scope.pinnedVolumeRef],
            outputs: [res.annotation],
            receiptOperationId: receiptId,
          })
          await options.onAfterCoreWriteBeforePiPersist?.({
            toolName: "annotation.createPoint",
            idempotencyKey: ctx.idempotencyKey,
            externalReceiptId: receiptId,
            output: res.output,
          })
          return {
            output: res.output,
            externalReceiptId: receiptId,
            observationSummary: `Created LPS landmark ${res.annotation.id}@${res.annotation.revision} ("${label}")`,
          }
        },
      },
      {
        name: "spatial.distance",
        description:
          "Compute Euclidean point-to-point or continuous surface-to-surface physical distance (mm).",
        sideEffectKind: "compute",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          if (scope.taskIntent !== "edit") {
            throw new StudioUiBridgeError(
              "TASK_INTENT_DENIED",
              `spatial.distance requires taskIntent="edit" (current: "${scope.taskIntent}").`,
            )
          }
          const definition = args.definition
          if (
            definition !== "point-to-point" &&
            definition !== "surface-to-surface"
          ) {
            metrics.invalidArgRetries += 1
            throw new StudioUiBridgeError(
              "INVALID_TOOL_ARGUMENTS",
              'spatial.distance "definition" must be "point-to-point" or "surface-to-surface".',
              { toolName: "spatial.distance" },
            )
          }

          const bindPointOperand = (
            raw: unknown,
            fieldName: string,
          ): DistancePointOperand => {
            if (!raw || typeof raw !== "object") {
              metrics.invalidArgRetries += 1
              throw new StudioUiBridgeError(
                "INVALID_TOOL_ARGUMENTS",
                `spatial.distance "${fieldName}" is required for point-to-point distance.`,
                { toolName: "spatial.distance", fieldName },
              )
            }
            const obj = raw as Record<string, unknown>
            if (obj.kind === "landmark") {
              return {
                kind: "landmark",
                annotation: asArtifactRef(obj.annotation),
              }
            }
            if (obj.kind === "inline") {
              if (!isFiniteVec3(obj.pointLPS)) {
                metrics.invalidArgRetries += 1
                throw new StudioUiBridgeError(
                  "INVALID_TOOL_ARGUMENTS",
                  `spatial.distance "${fieldName}.pointLPS" must be 3 finite numbers in mm.`,
                  { toolName: "spatial.distance", fieldName },
                )
              }
              if (
                scope.frameId &&
                typeof obj.frameId === "string" &&
                obj.frameId !== scope.frameId
              ) {
                metrics.invalidArgRetries += 1
                throw new StudioUiBridgeError(
                  "SCOPE_VERIFICATION_FAILED",
                  `spatial.distance "${fieldName}.frameId" does not match host-bound frameId.`,
                  { toolName: "spatial.distance", fieldName },
                )
              }
              const resolvedFrameId =
                scope.frameId ??
                (typeof obj.frameId === "string" ? obj.frameId : null)
              if (!resolvedFrameId) {
                metrics.invalidArgRetries += 1
                throw new StudioUiBridgeError(
                  "SCOPE_VERIFICATION_FAILED",
                  `spatial.distance "${fieldName}" requires a host-bound frameId or landmark reference.`,
                  { toolName: "spatial.distance", fieldName },
                )
              }
              return {
                kind: "inline",
                pointLPS: obj.pointLPS,
                frameId: resolvedFrameId,
                ...(typeof obj.label === "string" ? { label: obj.label } : {}),
              }
            }
            metrics.invalidArgRetries += 1
            throw new StudioUiBridgeError(
              "INVALID_TOOL_ARGUMENTS",
              `spatial.distance "${fieldName}.kind" must be "landmark" or "inline".`,
              { toolName: "spatial.distance", fieldName },
            )
          }

          const pointA =
            definition === "point-to-point"
              ? bindPointOperand(args.pointA, "pointA")
              : undefined
          const pointB =
            definition === "point-to-point"
              ? bindPointOperand(args.pointB, "pointB")
              : undefined
          const meshA =
            definition === "surface-to-surface"
              ? asArtifactRef(args.meshA)
              : undefined
          const meshB =
            definition === "surface-to-surface"
              ? asArtifactRef(args.meshB)
              : undefined

          const precheck = await checkCoreReceiptForIdempotencyKey(
            "spatial.distance",
            ctx.idempotencyKey,
          )
          if (precheck.foundInCore) {
            return {
              output: precheck.output,
              externalReceiptId: precheck.externalReceiptId,
              observationSummary: `Replayed existing Core receipt for spatial.distance (${ctx.idempotencyKey})`,
            }
          }

          const pc = projectClient(scope)
          const handle = await pc.spatial.distance({
            definition: definition as DistanceDefinition,
            ...(pointA ? { pointA } : {}),
            ...(pointB ? { pointB } : {}),
            ...(meshA ? { meshA } : {}),
            ...(meshB ? { meshB } : {}),
            ...(typeof args.approximationMode === "string"
              ? {
                  approximationMode:
                    args.approximationMode as SurfaceDistanceApproximationMode,
                }
              : {}),
            ...(typeof args.rejectStaleSources === "boolean"
              ? { rejectStaleSources: args.rejectStaleSources }
              : {}),
            ...(typeof args.name === "string" ? { name: args.name } : {}),
            idempotencyKey: ctx.idempotencyKey,
          })
          const completed = await handle.waitForResult()
          metrics.coreWriteCalls += 1
          if (completed.replayed) metrics.coreDuplicateWriteCalls += 1
          const receiptId =
            completed.receipt?.operationId ??
            `${completed.output.measurement.id}@${completed.output.measurement.revision}`
          await recordRunStepBestEffort(scope, {
            idempotencyKey: ctx.idempotencyKey,
            operationId: "spatial.distance",
            stepParams: {
              definition,
              measurement: completed.output.measurement,
              distanceMm: completed.output.distanceMm,
            },
            outputs: [completed.output.measurement],
            receiptOperationId: receiptId,
          })
          await options.onAfterCoreWriteBeforePiPersist?.({
            toolName: "spatial.distance",
            idempotencyKey: ctx.idempotencyKey,
            externalReceiptId: receiptId,
            output: completed.output,
          })
          return {
            output: completed.output,
            externalReceiptId: receiptId,
            observationSummary: `Computed ${definition} distance ${completed.output.distanceMm} mm (${completed.output.measurement.id}@${completed.output.measurement.revision})`,
          }
        },
      },
      {
        name: "draft.create",
        description:
          "Create a bounded candidate draft from the pinned segmentation revision under an authorized edit grant.",
        sideEffectKind: "draft",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          if (scope.taskIntent !== "edit") {
            throw new StudioUiBridgeError(
              "TASK_INTENT_DENIED",
              `draft.create requires taskIntent="edit" (current: "${scope.taskIntent}").`,
            )
          }
          const precheck = await checkCoreReceiptForIdempotencyKey(
            "draft.create",
            ctx.idempotencyKey,
          )
          if (precheck.foundInCore) {
            return {
              output: precheck.output,
              externalReceiptId: precheck.externalReceiptId,
              observationSummary: `Replayed existing Core receipt for draft.create (${ctx.idempotencyKey})`,
            }
          }
          const pc = projectClient(scope)
          const base = asArtifactRef(args.base, scope.pinnedSegmentationRef)
          const out = await pc.drafts.create({
            base,
            draftId:
              typeof args.draftId === "string"
                ? args.draftId
                : `draft-${ctx.idempotencyKey}`,
            ...(typeof args.commentGrantId === "string"
              ? { commentGrantId: args.commentGrantId }
              : scope.commentGrantId
                ? { commentGrantId: scope.commentGrantId }
                : {}),
            idempotencyKey: ctx.idempotencyKey,
          })
          metrics.coreWriteCalls += 1
          if (out.replayed) metrics.coreDuplicateWriteCalls += 1
          await recordRunStepBestEffort(scope, {
            idempotencyKey: ctx.idempotencyKey,
            operationId: "draft.create",
            stepParams: { draftId: out.draft.draftId, base },
            inputs: [base],
            outputs: [out.draft.head],
            receiptOperationId: out.receipt.operationId,
          })
          await options.onAfterCoreWriteBeforePiPersist?.({
            toolName: "draft.create",
            idempotencyKey: ctx.idempotencyKey,
            externalReceiptId: out.receipt.operationId,
            output: out,
          })
          return {
            output: out,
            externalReceiptId: out.receipt.operationId,
            observationSummary: `Created candidate draft ${out.draft.draftId} from ${base.id}@${base.revision}`,
          }
        },
      },
      {
        name: "draft.applyPatch",
        description:
          "Apply a bounded binary mask patch inside the authorized ROI and segment scope (never modifies approvedHead).",
        sideEffectKind: "draft",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          if (scope.taskIntent !== "edit") {
            throw new StudioUiBridgeError(
              "TASK_INTENT_DENIED",
              `draft.applyPatch requires taskIntent="edit" (current: "${scope.taskIntent}").`,
            )
          }
          const precheck = await checkCoreReceiptForIdempotencyKey(
            "draft.applyPatch",
            ctx.idempotencyKey,
            args,
          )
          if (precheck.foundInCore) {
            return {
              output: precheck.output,
              externalReceiptId: precheck.externalReceiptId,
              observationSummary: `Replayed existing Core receipt for draft.applyPatch (${ctx.idempotencyKey})`,
            }
          }
          const pc = projectClient(scope)
          const expectedHead = asArtifactRef(args.expectedHead)
          const draftId = String(args.draftId ?? "")
          const out = await pc.drafts.applyPatch({
            draftId,
            expectedHead,
            ...(typeof args.segmentId === "string"
              ? { segmentId: args.segmentId }
              : {}),
            ...(Array.isArray(args.bboxIjk)
              ? {
                  bboxIjk: args.bboxIjk as [
                    number,
                    number,
                    number,
                    number,
                    number,
                    number,
                  ],
                }
              : {}),
            ...(typeof args.expectedBeforeDigestSha256 === "string"
              ? {
                  expectedBeforeDigestSha256: args.expectedBeforeDigestSha256,
                }
              : {}),
            ...(typeof args.expectedBeforeBitsBase64 === "string"
              ? {
                  expectedBeforeBitsBase64: args.expectedBeforeBitsBase64,
                }
              : {}),
            ...(typeof args.patchEncoding === "string"
              ? { patchEncoding: args.patchEncoding as PatchEncoding }
              : {}),
            ...(typeof args.payloadBase64 === "string"
              ? { payloadBase64: args.payloadBase64 }
              : {}),
            ...(typeof args.xorBitsBase64 === "string"
              ? { xorBitsBase64: args.xorBitsBase64 }
              : {}),
            ...(Array.isArray(args.segmentPatches)
              ? { segmentPatches: args.segmentPatches as LocalBinaryPatchSpec[] }
              : {}),
            ...(Array.isArray(args.roiIjk)
              ? {
                  roiIjk: args.roiIjk as [
                    number,
                    number,
                    number,
                    number,
                    number,
                    number,
                  ],
                }
              : scope.roiBoundsIjk
                ? { roiIjk: [...scope.roiBoundsIjk] as [number, number, number, number, number, number] }
                : {}),
            ...(Array.isArray(args.allowedSegmentIds)
              ? { allowedSegmentIds: args.allowedSegmentIds as string[] }
              : scope.allowedSegmentIds.length > 0
                ? { allowedSegmentIds: [...scope.allowedSegmentIds] }
                : {}),
            ...(typeof args.commentGrantId === "string"
              ? { commentGrantId: args.commentGrantId }
              : scope.commentGrantId
                ? { commentGrantId: scope.commentGrantId }
                : {}),
            idempotencyKey: ctx.idempotencyKey,
          })
          metrics.coreWriteCalls += 1
          if (out.replayed) metrics.coreDuplicateWriteCalls += 1
          await recordRunStepBestEffort(scope, {
            idempotencyKey: ctx.idempotencyKey,
            operationId: "draft.applyPatch",
            stepParams: {
              draftId,
              newHead: out.head,
              changedVoxelCount: out.totalChangedVoxelCount,
            },
            inputs: [expectedHead],
            outputs: [out.head],
            receiptOperationId: out.receipt.operationId,
          })
          await options.onAfterCoreWriteBeforePiPersist?.({
            toolName: "draft.applyPatch",
            idempotencyKey: ctx.idempotencyKey,
            externalReceiptId: out.receipt.operationId,
            output: out,
          })
          return {
            output: out,
            externalReceiptId: out.receipt.operationId,
            observationSummary: `Applied bounded patch to ${draftId} -> ${out.head.id}@${out.head.revision} (${out.totalChangedVoxelCount} voxels)`,
          }
        },
      },
      {
        name: "draft.applyStroke",
        description:
          "Apply a bounded brush/erase stroke inside the authorized ROI and segment scope.",
        sideEffectKind: "draft",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          if (scope.taskIntent !== "edit") {
            throw new StudioUiBridgeError(
              "TASK_INTENT_DENIED",
              `draft.applyStroke requires taskIntent="edit" (current: "${scope.taskIntent}").`,
            )
          }
          const precheck = await checkCoreReceiptForIdempotencyKey(
            "draft.applyStroke",
            ctx.idempotencyKey,
            args,
          )
          if (precheck.foundInCore) {
            return {
              output: precheck.output,
              externalReceiptId: precheck.externalReceiptId,
              observationSummary: `Replayed existing Core receipt for draft.applyStroke (${ctx.idempotencyKey})`,
            }
          }
          const pc = projectClient(scope)
          const expectedHead = asArtifactRef(args.expectedHead)
          const out = await pc.drafts.applyStroke({
            draftId: String(args.draftId ?? ""),
            expectedHead,
            segmentId: String(args.segmentId ?? ""),
            operation: (args.operation as "paint" | "erase") ?? "paint",
            plane: (args.plane as ObservationPlane) ?? "axial",
            sliceIndex: Number(args.sliceIndex ?? 0),
            pointsLPS: (args.pointsLPS as Vec3[]) ?? [],
            radiusMm: Number(args.radiusMm ?? 1),
            ...(scope.roiBoundsIjk
              ? {
                  roiIjk: [...scope.roiBoundsIjk] as [
                    number,
                    number,
                    number,
                    number,
                    number,
                    number,
                  ],
                }
              : {}),
            ...(scope.allowedSegmentIds.length > 0
              ? { allowedSegmentIds: [...scope.allowedSegmentIds] }
              : {}),
            ...(scope.commentGrantId
              ? { commentGrantId: scope.commentGrantId }
              : {}),
            idempotencyKey: ctx.idempotencyKey,
          })
          metrics.coreWriteCalls += 1
          if (out.replayed) metrics.coreDuplicateWriteCalls += 1
          await recordRunStepBestEffort(scope, {
            idempotencyKey: ctx.idempotencyKey,
            operationId: "draft.applyStroke",
            stepParams: { draftId: args.draftId, newHead: out.head },
            inputs: [expectedHead],
            outputs: [out.head],
            receiptOperationId: out.receipt.operationId,
          })
          await options.onAfterCoreWriteBeforePiPersist?.({
            toolName: "draft.applyStroke",
            idempotencyKey: ctx.idempotencyKey,
            externalReceiptId: out.receipt.operationId,
            output: out,
          })
          return {
            output: out,
            externalReceiptId: out.receipt.operationId,
            observationSummary: `Applied stroke -> ${out.head.id}@${out.head.revision}`,
          }
        },
      },
      {
        name: "draft.submitReview",
        description:
          "Submit a verified candidate draft for human medical review (agent can NEVER approve or reject).",
        sideEffectKind: "write",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          if (scope.taskIntent !== "edit") {
            throw new StudioUiBridgeError(
              "TASK_INTENT_DENIED",
              `draft.submitReview requires taskIntent="edit" (current: "${scope.taskIntent}").`,
            )
          }
          const precheck = await checkCoreReceiptForIdempotencyKey(
            "draft.submitReview",
            ctx.idempotencyKey,
          )
          if (precheck.foundInCore) {
            return {
              output: precheck.output,
              externalReceiptId: precheck.externalReceiptId,
              observationSummary: `Replayed existing Core receipt for draft.submitReview (${ctx.idempotencyKey})`,
            }
          }
          const pc = projectClient(scope)
          const expectedCandidate = asArtifactRef(args.expectedCandidate)
          const baseNote =
            typeof args.note === "string"
              ? args.note
              : "Bounded candidate ready for human medical review."
          const out = await pc.drafts.submitReview({
            draftId: String(args.draftId ?? ""),
            expectedCandidate,
            ...(typeof args.validationId === "string"
              ? { validationId: args.validationId }
              : {}),
            ...(typeof args.expectedContentHash === "string"
              ? { expectedContentHash: args.expectedContentHash }
              : {}),
            ...(args.verificationEvidence
              ? {
                  verificationEvidence:
                    args.verificationEvidence as VerificationEvidenceBundle,
                }
              : {}),
            ...(typeof args.requireVerificationEvidence === "boolean"
              ? {
                  requireVerificationEvidence:
                    args.requireVerificationEvidence,
                }
              : {}),
            ...(typeof args.commentGrantId === "string"
              ? { commentGrantId: args.commentGrantId }
              : scope.commentGrantId
                ? { commentGrantId: scope.commentGrantId }
                : {}),
            note: baseNote.includes(`[idem:${ctx.idempotencyKey}]`)
              ? baseNote
              : `${baseNote} [idem:${ctx.idempotencyKey}]`,
            idempotencyKey: ctx.idempotencyKey,
          })
          metrics.coreWriteCalls += 1
          if (out.replayed) metrics.coreDuplicateWriteCalls += 1
          await recordRunStepBestEffort(scope, {
            idempotencyKey: ctx.idempotencyKey,
            operationId: "draft.submitReview",
            eventKind: "review.linked",
            stepParams: {
              draftId: args.draftId,
              reviewId: out.review.reviewId,
              candidate: out.review.candidate,
            },
            inputs: [expectedCandidate],
            outputs: [out.review.candidate],
            receiptOperationId: out.receipt.operationId,
            reviewId: out.review.reviewId,
          })
          await options.onAfterCoreWriteBeforePiPersist?.({
            toolName: "draft.submitReview",
            idempotencyKey: ctx.idempotencyKey,
            externalReceiptId: out.receipt.operationId,
            output: out,
          })
          return {
            output: out,
            externalReceiptId: out.receipt.operationId,
            observationSummary: `Submitted review ${out.review.reviewId} for human verdict (approvedHead unchanged)`,
          }
        },
      },
      {
        name: "exec.requestAuthorization",
        description:
          "Request single-use human compute authorization for a bounded Python research script (independent of medical approval).",
        sideEffectKind: "compute",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          if (scope.taskIntent !== "edit") {
            throw new StudioUiBridgeError(
              "TASK_INTENT_DENIED",
              `exec.requestAuthorization requires taskIntent="edit" (current: "${scope.taskIntent}").`,
            )
          }
          const precheck = await checkCoreReceiptForIdempotencyKey(
            "exec.requestAuthorization",
            ctx.idempotencyKey,
          )
          if (precheck.foundInCore) {
            return {
              output: precheck.output,
              externalReceiptId: precheck.externalReceiptId,
              observationSummary: `Replayed existing Core receipt for exec.requestAuthorization (${ctx.idempotencyKey})`,
            }
          }
          const pc = projectClient(scope)
          const runId =
            typeof args.runId === "string" ? args.runId : scope.runId ?? ""
          const out = await pc.exec.requestAuthorization({
            authorizationId: `auth-${ctx.idempotencyKey}`,
            runId,
            ...(typeof args.commentGrantId === "string"
              ? { commentGrantId: args.commentGrantId }
              : {}),
            purpose: String(args.purpose ?? "Bounded Python ROI quantitative check"),
            expectedOutputs: args.expectedOutputs as ExecExpectedOutputs,
            codeSource: String(args.codeSource ?? ""),
            environmentLock: args.environmentLock as ExecEnvironmentLock,
            inputScope: args.inputScope as ExecInputScopeInput,
            ...(args.resourceBudget
              ? {
                  resourceBudget:
                    args.resourceBudget as Partial<ExecResourceBudget>,
                }
              : {}),
            idempotencyKey: ctx.idempotencyKey,
          })
          metrics.coreWriteCalls += 1
          if (out.replayed) metrics.coreDuplicateWriteCalls += 1
          metrics.execAuthorizationRequests += 1
          await recordRunStepBestEffort(scope, {
            idempotencyKey: ctx.idempotencyKey,
            operationId: "exec.requestAuthorization",
            stepParams: {
              execCardId: out.authorization.authorizationId,
              bindingDigestSha256: out.authorization.bindingDigestSha256,
            },
            receiptOperationId: out.receipt.operationId,
          })
          await options.onAfterCoreWriteBeforePiPersist?.({
            toolName: "exec.requestAuthorization",
            idempotencyKey: ctx.idempotencyKey,
            externalReceiptId: out.receipt.operationId,
            output: out,
          })
          return {
            output: out,
            externalReceiptId: out.receipt.operationId,
            observationSummary: `Requested compute authorization ${out.authorization.authorizationId} (awaiting human script decision)`,
          }
        },
      },
      {
        name: "exec.run",
        description:
          "Execute an already human-approved single-use Python research script in the isolated executor (never auto-runs on replay/restore; never approves medical revisions).",
        sideEffectKind: "compute",
        requiresHumanApproval: false,
        idempotent: true,
        async execute(args, ctx) {
          const scope = options.getTaskScope()
          assertScopeMatchesHostSession(scope, ctx.scope)
          if (scope.taskIntent !== "edit") {
            throw new StudioUiBridgeError(
              "TASK_INTENT_DENIED",
              `exec.run requires taskIntent="edit" (current: "${scope.taskIntent}").`,
              { toolName: "exec.run", taskIntent: scope.taskIntent },
            )
          }
          if (options.isReplayOrRestoreMode?.()) {
            throw new StudioUiBridgeError(
              "EXEC_AUTHORIZATION_REQUIRED",
              "Refusing to auto-execute Python script during replay or session restore.",
              { authorizationId: args.authorizationId ?? null },
            )
          }
          const authorizationId = String(args.authorizationId ?? "")
          const pc = projectClient(scope)
          const inspected = await pc.exec.inspectAuthorization(authorizationId)
          if (inspected.authorization.status === "consumed") {
            metrics.coreReceiptPrecheckHits += 1
            return {
              output: {
                replayedFromCoreReceipt: true,
                authorization: inspected.authorization,
              },
              externalReceiptId: authorizationId,
              observationSummary: `Script authorization ${authorizationId} already consumed once; skipping duplicate execution.`,
            }
          }
          if (inspected.authorization.status !== "approved") {
            throw new StudioUiBridgeError(
              "EXEC_AUTHORIZATION_REQUIRED",
              `Compute authorization "${authorizationId}" is "${inspected.authorization.status}" and cannot execute without explicit human approval.`,
              {
                authorizationId,
                status: inspected.authorization.status,
              },
            )
          }
          const out = await pc.exec.run({
            authorizationId,
            ...(typeof args.expectedBindingDigestSha256 === "string"
              ? { expectedBindingDigestSha256: args.expectedBindingDigestSha256 }
              : {}),
            idempotencyKey: ctx.idempotencyKey,
          })
          metrics.coreWriteCalls += 1
          if (out.replayed) metrics.coreDuplicateWriteCalls += 1
          metrics.execRunCalls += 1
          return {
            output: out,
            externalReceiptId:
              out.operationReceipt?.operationId ?? authorizationId,
            observationSummary: `Executed isolated Python script for ${authorizationId} (status=${out.authorization.status}; approvedHead unchanged)`,
          }
        },
      },
    ]
  }

  function buildLiveUiTools(): HostToolDefinition[] {
    const wrapLiveUi = (
      toolName: string,
      fn: (
        args: Record<string, unknown>,
        scope: StudioTaskAuthorizationScope,
        ctx: HostToolExecutionContext,
      ) => Promise<HostToolExecutionResult> | HostToolExecutionResult,
    ): HostToolDefinition => ({
      name: toolName,
      description: `Live Studio UI Bridge action "${toolName}" bound strictly to the authorized active UI session.`,
      sideEffectKind: "read",
      requiresHumanApproval: false,
      idempotent: true,
      async execute(args, ctx) {
        const scope = options.getTaskScope()
        assertScopeMatchesHostSession(scope, ctx.scope)
        metrics.liveUiCalls += 1
        try {
          return await fn(args, scope, ctx)
        } catch (err) {
          if (
            err instanceof StudioUiBridgeError &&
            err.code === "UI_SESSION_UNAVAILABLE"
          ) {
            metrics.liveUiUnavailableCount += 1
          }
          throw err
        }
      },
    })

    return [
      wrapLiveUi("ui.getViewState", (_args, scope) => {
        const viewState = options.liveUiBridge.getViewState(scope)
        return {
          output: viewState,
          externalReceiptId: `ui-state:${viewState.sessionId}:rev${viewState.viewportRevision}`,
          observationSummary: `Read live Studio view state (plane=${viewState.plane}, slice=${viewState.sliceIndex})`,
        }
      }),
      wrapLiveUi("ui.viewerSnapshot", async (args, scope) => {
        const snapshot = await options.liveUiBridge.viewerSnapshot(scope, {
          ...(typeof args.viewportId === "string"
            ? { viewportId: args.viewportId }
            : {}),
          ...(typeof args.forModelInference === "boolean"
            ? { forModelInference: args.forModelInference }
            : {}),
        })
        return {
          output: snapshot,
          externalReceiptId: `ui-snap:${snapshot.sessionId}:rev${snapshot.viewportRevision}`,
          observationSummary: `Captured live viewer snapshot (${snapshot.pixelWidth}x${snapshot.pixelHeight}, overlays excluded)`,
        }
      }),
      wrapLiveUi("ui.focusAnchor", async (args, scope) => {
        const req: StudioLiveUiFocusRequest = {
          anchorId: String(args.anchorId ?? "anchor"),
          label: String(args.label ?? "Target anchor"),
          plane: (args.plane as ObservationPlane | undefined) ?? "axial",
          sliceIndex: Number(args.sliceIndex ?? 0),
          ...(Array.isArray(args.worldLPS)
            ? { worldLPS: args.worldLPS as Vec3 }
            : {}),
          ...(typeof args.sourceLabel === "string"
            ? { sourceLabel: args.sourceLabel }
            : {}),
        }
        const res = await options.liveUiBridge.focusAnchor(scope, req)
        return {
          output: res,
          externalReceiptId: `ui-focus:${req.anchorId}:${req.plane}:${req.sliceIndex}`,
          observationSummary: res.focused
            ? `Focused Studio anchor ${req.label} (${req.plane} z=${req.sliceIndex})`
            : `Deferred focus (${res.deferredReason ?? "busy"})`,
        }
      }),
    ]
  }

  async function resolveAuthorizedToolMap(
    hostScope: HostSessionScope,
  ): Promise<Map<string, HostToolDefinition>> {
    const taskScope = options.getTaskScope()
    assertScopeMatchesHostSession(taskScope, hostScope)

    const authorizedOpIds = await discoverAuthorizedOperationIds(taskScope)

    const rawTools: HostToolDefinition[] = buildReadTools().filter(
      (tool) =>
        !(
          taskScope.taskIntent === "readonly_replay" &&
          tool.name === "comment.reply"
        ),
    )
    if (taskScope.taskIntent === "edit") {
      rawTools.push(...buildEditTools())
    }
    if (taskScope.allowLiveUiActions) {
      rawTools.push(...buildLiveUiTools())
    }

    const map = new Map<string, HostToolDefinition>()
    for (const rawTool of rawTools) {
      assertAgentToolNotExcluded(rawTool.name)
      const schemaKey =
        rawTool.name === "comment.reply"
          ? taskScope.taskIntent === "edit"
            ? "comment.reply:edit"
            : "comment.reply:ask"
          : rawTool.name
      const enriched = withSchemaMeta(schemaKey, rawTool)
      if (
        authorizedOpIds !== null &&
        enriched.coreOperationId !== undefined &&
        !authorizedOpIds.has(enriched.coreOperationId)
      ) {
        continue
      }
      map.set(enriched.name, enriched)
    }
    return map
  }

  const port: HostToolRegistryPort = {
    async listTools(hostScope) {
      const map = await resolveAuthorizedToolMap(hostScope)
      const tools = Array.from(map.values())
      const serializedDescriptors = tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
        ...(tool.units !== undefined ? { units: tool.units } : {}),
      }))
      metrics.toolPromptBytes = utf8ByteLength(
        JSON.stringify(serializedDescriptors),
      )
      return tools
    },
    async getTool(name, hostScope) {
      if (isStrictlyExcludedAgentTool(name)) {
        metrics.excludedToolRejections += 1
        return null
      }
      const map = await resolveAuthorizedToolMap(hostScope)
      return map.get(name) ?? null
    },
  }

  return {
    port,
    getMetrics: () => ({ ...metrics }),
    resetMetrics: () => {
      metrics.observationCalls = 0
      metrics.observationPixelsTotal = 0
      metrics.coreWriteCalls = 0
      metrics.coreDuplicateWriteCalls = 0
      metrics.coreReceiptPrecheckHits = 0
      metrics.liveUiCalls = 0
      metrics.liveUiUnavailableCount = 0
      metrics.execRunCalls = 0
      metrics.execAuthorizationRequests = 0
      metrics.excludedToolRejections = 0
      metrics.discoveryPayloadBytes = 0
      metrics.toolPromptBytes = 0
      metrics.discoveryRoundTrips = 0
      metrics.invalidArgRetries = 0
    },
    invalidateDiscoveryCache,
    listExcludedToolNames: () => [...STUDIO_PI_STRICTLY_EXCLUDED_TOOLS],
    checkCoreReceiptForIdempotencyKey,
  }
}
