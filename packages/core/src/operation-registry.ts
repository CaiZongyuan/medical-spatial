import { mkdirSync } from "node:fs"
import { freemem } from "node:os"
import { resolve } from "node:path"
import {
  type ApiError,
  type ArtifactKind,
  type ArtifactRef,
  type AssetRef,
  type AsyncOperationResponse,
  AsyncOperationResponseSchema,
  type AuthPrincipal,
  type CtSliceRescaleEntry,
  CtSliceRescaleEntrySchema,
  CtVolumePayloadSchema,
  type DraftRecord,
  type ExportApprovalStatus,
  type ExportBundleRecord,
  type ExportFileEntry,
  type ExportFormat,
  type JobRecord,
  type OperationDescriptor,
  OperationDescriptorSchema,
  type OperationEffect,
  type OperationMode,
  type OperationReceipt,
  type ProbeAsyncComputeInput,
  ProbeAsyncComputeInputSchema,
  type ProbeAsyncComputeOutput,
  ProbeAsyncComputeOutputSchema,
  type ProbeSyncReadInput,
  ProbeSyncReadInputSchema,
  type ProbeSyncReadOutput,
  ProbeSyncReadOutputSchema,
  type ProjectCatalogEntry,
  ProjectCatalogEntrySchema,
  type ProjectCreateInput,
  ProjectCreateInputSchema,
  type ProjectCreateOutput,
  ProjectCreateOutputSchema,
  type ProjectExportBundleRecord,
  type ProjectInspectInput,
  ProjectInspectInputSchema,
  type ProjectInspectOutput,
  ProjectInspectOutputSchema,
  type ProjectListInput,
  ProjectListInputSchema,
  type ProjectListOutput,
  ProjectListOutputSchema,
  type ProjectPackageManifest,
  type ProjectPackageRedactionSummary,
  type ProjectPackageSnapshotBoundary,
  type RevisionRecord,
  type RuntimeOperationSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SERVICE_PROTOCOL_VERSION,
  type ServicePermission,
  type StudyImportInput,
  StudyImportInputSchema,
  type StudyImportOutput,
  StudyImportOutputSchema,
  StudyPayloadSchema,
  type SyncOperationResponse,
  SyncOperationResponseSchema,
  WORKSPACE_SCOPE_SENTINEL,
  type WorkerDicomDecodeCtData,
  type WorkerProbeComputeData,
  type WorkerProgressMessage,
  type WorkspaceInspectInput,
  WorkspaceInspectInputSchema,
  type WorkspaceInspectOutput,
  WorkspaceInspectOutputSchema,
  hasPrincipalPermission,
  isProjectAllowedForPrincipal,
  isWorkspaceAllowedForPrincipal,
  operationSchemaToJsonSchema,
  resolveAuthorizedProjectIds,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  type AiPlatformRuntimeAdapter,
  registerBuiltinAiOperations,
} from "./ai-operations.js"
import {
  type AlgorithmGatewayWorkerAdapter,
  registerBuiltinAlgorithmOperations,
} from "./algorithm-operations.js"
import {
  type AnnotationWorkerAdapter,
  registerBuiltinAnnotationOperations,
} from "./annotation-operations.js"
import {
  type SpatialBooleanWorkerAdapter,
  registerBuiltinSpatialBooleanOperations,
} from "./boolean-operations.js"
import { registerBuiltinCommentOperations } from "./comment-operations.js"
import {
  type SpatialDistanceWorkerAdapter,
  registerBuiltinDistanceOperations,
} from "./distance-operations.js"
import {
  type ExportWorkerAdapter,
  registerBuiltinExportOperations,
} from "./export-operations.js"
import type { ResearchExecutorAdapter } from "./exec-adapter.js"
import { registerBuiltinExecOperations } from "./exec-operations.js"
import {
  type ProjectExportFaultHooks,
  registerBuiltinProjectExportOperations,
} from "./project-export.js"
import {
  type ProjectImportFaultHooks,
  registerBuiltinProjectImportOperations,
} from "./project-import.js"
import {
  type WorkspaceBackupFaultHooks,
  type WorkspaceRestoreFaultHooks,
  registerBuiltinWorkspaceBackupOperations,
} from "./workspace-backup.js"
import { sha256CanonicalJson } from "./canonical.js"
import { CoreStoreError } from "./errors.js"
import {
  type CheckpointPolicyOptions,
  DraftCheckpointCoordinator,
  type HistoryWorkerAdapter,
  registerBuiltinHistoryOperations,
} from "./history-operations.js"
import {
  type NiftiWorkerAdapter,
  registerBuiltinNiftiImportOperations,
} from "./nifti-operations.js"
import {
  type ObservationBudgetConfig,
  type ObservationWorkerAdapter,
  registerBuiltinObservationOperations,
} from "./obs-operations.js"
import {
  type ObservationBundleFaultHooks,
  registerBuiltinObservationBundleOperation,
} from "./obs-bundle-operations.js"
import { stagingDirPath } from "./paths.js"
import { registerBuiltinReviewOperations } from "./review-operations.js"
import { registerBuiltinRunOperations } from "./run-operations.js"
import { registerBuiltinSceneOperations } from "./scene-operations.js"
import {
  type SegImportWorkerAdapter,
  type SegReadMaskWorkerAdapter,
  registerBuiltinSegmentationOperations,
} from "./seg-operations.js"
import {
  type SegmentOpsWorkerAdapter,
  registerBuiltinSegmentOpsOperations,
} from "./segment-ops-operations.js"
import {
  type SpatialVolumeWorkerAdapter,
  registerBuiltinSpatialComputeOperations,
} from "./spatial-operations.js"
import {
  type SpatialSplitWorkerAdapter,
  registerBuiltinSplitOperations,
} from "./split-operations.js"
import {
  type SpatialReconstructWorkerAdapter,
  registerBuiltinSurfaceOperations,
} from "./surface-operations.js"
import {
  type SpatialTransformWorkerAdapter,
  registerBuiltinTransformOperations,
} from "./transform-operations.js"
import {
  type P1SpatialWorkerAdapter,
  registerBuiltinP1SpatialOperations,
} from "./p1-spatial-operations.js"
import type {
  StagedCasFileInput,
  StagedDraftAdvanceSpec,
  StagedDraftCreateSpec,
  StagedExportFileInput,
  StagedMultiArtifactEntry,
  StoreFaultHooks,
  WorkspaceStore,
} from "./store.js"
import {
  assertDirectoryPathWithinAllowedRoots,
  readUploadSessionRecord,
  resolveAuthorizedImportDirectory,
  validateUploadSessionForImport,
} from "./uploads.js"
import type { LiveViewSessionRegistry } from "./view-session-bridge.js"

export interface OperationExecutionContext {
  readonly workspaceId: string
  readonly projectId: string | null
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly jobId: string | null
  readonly stagingOpId: string | null
  readonly stagingDir: string | null
  readonly idempotencyKey: string | null
  readonly inputHash: string
  readonly protocolVersion: number
  readonly listAuthorizedOperationIds: () => string[]
  readonly signal: AbortSignal
  readonly reportProgress: (progress: {
    percent: number
    phase: string
    message?: string
  }) => void
  readonly isCancellationRequested: () => boolean
}

export interface SyncOperationWithReceiptResult<TOutput> {
  readonly kind: "sync-with-receipt"
  readonly output: TOutput
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface StagedArtifactCommitSpec<TOutput extends Record<string, unknown>> {
  readonly kind: "staged-artifact"
  readonly stagedFileName: string
  readonly expectedSha256: string
  readonly expectedByteLength: number
  readonly artifactId?: string
  readonly artifactKind: ArtifactKind
  readonly artifactName: string
  readonly mediaType: string
  readonly assetRole?: string
  readonly payload: Record<string, unknown>
  readonly buildOutput: (published: {
    artifactRef: ArtifactRef
    asset: AssetRef
    revision: RevisionRecord
  }) => TOutput
}

export interface StagedMultiArtifactCommitSpec<
  TOutput extends Record<string, unknown>,
> {
  readonly kind: "staged-artifacts"
  readonly files: readonly StagedCasFileInput[]
  readonly artifacts: readonly StagedMultiArtifactEntry[]
  readonly primaryArtifactKey: string
  readonly expectedRevisionArtifactKey?: string
  readonly draftAdvance?: StagedDraftAdvanceSpec
  readonly draftCreate?: StagedDraftCreateSpec
  readonly faults?: StoreFaultHooks
  readonly buildOutput: (published: {
    readonly refsByKey: Readonly<Record<string, ArtifactRef>>
    readonly revisionsByKey: Readonly<Record<string, RevisionRecord>>
    readonly assetsByKey: Readonly<Record<string, AssetRef>>
    readonly draft?: DraftRecord | null
  }) => TOutput
}

export interface StagedDraftNoOpCommitSpec<
  TOutput extends Record<string, unknown>,
> {
  readonly kind: "staged-draft-noop"
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly commentGrantId?: string | null
  readonly output: TOutput
}

export interface StagedExportCommitSpec<
  TOutput extends Record<string, unknown>,
> {
  readonly kind: "staged-export"
  readonly exportId: string
  readonly format: ExportFormat
  readonly sourceArtifact: ArtifactRef
  readonly sourceSegmentation: ArtifactRef | null
  readonly segmentIds: readonly string[]
  readonly manifestFileName: string
  readonly approvalStatus: ExportApprovalStatus
  readonly nonClinicalNotice: string
  readonly manifest: Record<string, unknown>
  readonly files: readonly StagedExportFileInput[]
  readonly faults?: StoreFaultHooks
  readonly buildOutput: (published: {
    readonly exportRecord: ExportBundleRecord
    readonly files: readonly ExportFileEntry[]
    readonly manifestAsset: AssetRef
    readonly exportedAt: string
  }) => TOutput
}

export interface StagedProjectExportCommitSpec<
  TOutput extends Record<string, unknown>,
> {
  readonly kind: "staged-project-export"
  readonly exportId: string
  readonly exportSnapshotId: string
  readonly formatVersion: string
  readonly nonClinicalNotice: string
  readonly entrySceneRef: ArtifactRef | null
  readonly entryScenePkgRef: string | null
  readonly packageFileName: string
  readonly packageExpectedSha256: string
  readonly packageExpectedByteLength: number
  readonly packageMediaType: string
  readonly manifestFileName: string
  readonly manifestExpectedSha256: string
  readonly manifestExpectedByteLength: number
  readonly manifestDigestSha256: string
  readonly snapshotBoundary: ProjectPackageSnapshotBoundary
  readonly redactionSummary: ProjectPackageRedactionSummary
  readonly manifest: ProjectPackageManifest
  readonly faults?: StoreFaultHooks
  readonly buildOutput: (published: {
    readonly exportRecord: ProjectExportBundleRecord
    readonly packageAsset: AssetRef
    readonly manifestAsset: AssetRef
    readonly exportedAt: string
  }) => TOutput
}

export interface OperationDefinition<
  TInput = unknown,
  TOutput = unknown,
> {
  readonly id: string
  readonly version: string
  readonly description: string
  readonly inputSchema: RuntimeOperationSchema<TInput>
  readonly outputSchema: RuntimeOperationSchema<TOutput>
  readonly mode: OperationMode
  readonly effect: OperationEffect
  readonly permissions: readonly ServicePermission[]
  readonly idempotencyRequired: boolean
  readonly projectScoped?: boolean
  readonly dedupScope?: "project" | "workspace"
  /**
   * Set true for orchestrator operations (e.g. `ai.*`) that manage their own isolated concurrency
   * pool (such as the GPU mutex) and may invoke nested Core operations (e.g. `algorithm.submitResult`)
   * without deadlocking behind the interactive/spatial WorkerScheduler.
   */
  readonly bypassJobScheduler?: boolean
  readonly assertAuthorized?: (ctx: {
    readonly principal: AuthPrincipal
    readonly workspaceId: string
    readonly projectId?: string
    readonly rawInput: unknown
    readonly resolveStore: (workspaceId: string) => WorkspaceStore
  }) => void
  readonly validateBeforeEnqueue?: (
    input: TInput,
    ctx: {
      readonly store: WorkspaceStore
      readonly principal: AuthPrincipal
      readonly workspaceId: string
      readonly projectId: string
    },
  ) => void
  readonly isAdvertisedForPrincipal?: (
    principal: AuthPrincipal,
    workspaceId?: string,
  ) => boolean
  readonly resolveTargetArtifactId?: (
    input: TInput,
    ctx?: {
      readonly store: WorkspaceStore
      readonly workspaceId: string
      readonly projectId?: string
    },
  ) => string | undefined
  execute(
    input: TInput,
    ctx: OperationExecutionContext,
  ): Promise<
    | TOutput
    | SyncOperationWithReceiptResult<TOutput>
    | StagedArtifactCommitSpec<TOutput & Record<string, unknown>>
    | StagedMultiArtifactCommitSpec<TOutput & Record<string, unknown>>
    | StagedDraftNoOpCommitSpec<TOutput & Record<string, unknown>>
    | StagedExportCommitSpec<TOutput & Record<string, unknown>>
    | StagedProjectExportCommitSpec<TOutput & Record<string, unknown>>
  >
}

export interface OperationParameterHelp {
  readonly name: string
  readonly type: string
  readonly required: boolean
  readonly description?: string
  readonly defaultValue?: unknown
}

export interface OperationStructuredHelp {
  readonly id: string
  readonly version: string
  readonly description: string
  readonly mode: OperationMode
  readonly effect: OperationEffect
  readonly permissions: readonly ServicePermission[]
  readonly idempotencyRequired: boolean
  readonly parameters: readonly OperationParameterHelp[]
}

export interface ExecuteOperationInput {
  readonly operationId: string
  readonly principal: AuthPrincipal
  readonly workspaceId: string
  readonly projectId?: string
  readonly idempotencyKey?: string
  readonly expectedLatestRevision?: number
  readonly input: unknown
  readonly assertPublishAuthorized?: () => void
}

export type ExecuteOperationResult =
  | {
      readonly kind: "sync"
      readonly httpStatus: 200
      readonly response: SyncOperationResponse
    }
  | {
      readonly kind: "job"
      readonly httpStatus: 202
      readonly response: AsyncOperationResponse
      readonly job: JobRecord
    }

export interface ProbeComputeWorkerRequest {
  readonly seed: string
  readonly byteCount: number
  readonly delayMs: number
  readonly simulateFailure: boolean
  readonly outputDir: string
  readonly allowedRoot: string
}

export type ProbeComputeWorkerResult =
  | { readonly ok: true; readonly data: WorkerProbeComputeData }
  | { readonly ok: false; readonly error: ApiError }

export interface ProbeComputeWorkerAdapter {
  executeProbeCompute(
    request: ProbeComputeWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<ProbeComputeWorkerResult>
}

export interface DicomCtDecodeWorkerRequest {
  readonly ctDir: string
  readonly outputDir: string
  readonly allowedRoot?: string
  readonly allowedInputRoot?: string
  readonly allowedOutputRoot?: string
}

export type DicomCtDecodeWorkerResult =
  | { readonly ok: true; readonly result: WorkerDicomDecodeCtData }
  | { readonly ok: false; readonly error: ApiError }

export interface DicomCtDecodeWorkerAdapter {
  executeDicomDecodeCt(
    request: DicomCtDecodeWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<DicomCtDecodeWorkerResult>
}

export interface CoreOperationsWorkerAdapter
  extends ProbeComputeWorkerAdapter,
    Partial<DicomCtDecodeWorkerAdapter>,
    Partial<SegImportWorkerAdapter>,
    Partial<SegReadMaskWorkerAdapter>,
    Partial<NiftiWorkerAdapter>,
    Partial<AnnotationWorkerAdapter>,
    Partial<HistoryWorkerAdapter>,
    Partial<SegmentOpsWorkerAdapter>,
    Partial<ObservationWorkerAdapter>,
    Partial<SpatialVolumeWorkerAdapter>,
    Partial<SpatialReconstructWorkerAdapter>,
    Partial<SpatialBooleanWorkerAdapter>,
    Partial<SpatialSplitWorkerAdapter>,
    Partial<SpatialDistanceWorkerAdapter>,
    Partial<SpatialTransformWorkerAdapter>,
    Partial<P1SpatialWorkerAdapter>,
    Partial<AlgorithmGatewayWorkerAdapter>,
    Partial<ExportWorkerAdapter> {}

export const DEFAULT_MAX_WORKER_MEMORY_BYTES = 4 * 1024 * 1024 * 1024
export const DEFAULT_RESERVED_INTERACTIVE_BYTES = 512 * 1024 * 1024
export const DEFAULT_MIN_SYSTEM_FREE_MEMORY_BYTES = 2 * 1024 * 1024 * 1024

export interface CoreResourceBudget {
  readonly maxWorkerBytes: number
  readonly reservedInteractiveBytes: number
  /** Plan §16.3 system free physical memory floor (default 2 GiB; 0 disables floor check). */
  readonly minSystemFreeMemoryBytes?: number
  /** Optional hook for deterministic system free-memory pressure testing (defaults to os.freemem). */
  readonly getSystemFreeMemoryBytes?: () => number
}

export interface ResolvedCoreResourceBudget {
  readonly maxWorkerBytes: number
  readonly reservedInteractiveBytes: number
  readonly availableHeavyBytes: number
  readonly minSystemFreeMemoryBytes: number
  readonly getSystemFreeMemoryBytes: () => number
}

export function resolveCoreResourceBudget(
  override?: Partial<CoreResourceBudget>,
): ResolvedCoreResourceBudget {
  let maxWorkerBytes = DEFAULT_MAX_WORKER_MEMORY_BYTES
  let reservedInteractiveBytes = DEFAULT_RESERVED_INTERACTIVE_BYTES
  let minSystemFreeMemoryBytes = DEFAULT_MIN_SYSTEM_FREE_MEMORY_BYTES

  const envMax = process.env.MS_WORKER_MAX_MEMORY_BYTES?.trim()
  if (envMax) {
    const parsed = Number(envMax)
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      maxWorkerBytes = parsed
    }
  }
  const envReserved = process.env.MS_WORKER_RESERVED_INTERACTIVE_BYTES?.trim()
  if (envReserved) {
    const parsed = Number(envReserved)
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      reservedInteractiveBytes = parsed
    }
  }
  const envMinFree = process.env.MS_MIN_SYSTEM_FREE_MEMORY_BYTES?.trim()
  if (envMinFree) {
    const parsed = Number(envMinFree)
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      minSystemFreeMemoryBytes = parsed
    }
  }

  if (
    override?.maxWorkerBytes !== undefined &&
    Number.isSafeInteger(override.maxWorkerBytes) &&
    override.maxWorkerBytes > 0
  ) {
    maxWorkerBytes = override.maxWorkerBytes
  }
  if (
    override?.reservedInteractiveBytes !== undefined &&
    Number.isSafeInteger(override.reservedInteractiveBytes) &&
    override.reservedInteractiveBytes >= 0
  ) {
    reservedInteractiveBytes = override.reservedInteractiveBytes
  }
  if (
    override?.minSystemFreeMemoryBytes !== undefined &&
    Number.isSafeInteger(override.minSystemFreeMemoryBytes) &&
    override.minSystemFreeMemoryBytes >= 0
  ) {
    minSystemFreeMemoryBytes = override.minSystemFreeMemoryBytes
  }

  const getSystemFreeMemoryBytes =
    typeof override?.getSystemFreeMemoryBytes === "function"
      ? override.getSystemFreeMemoryBytes
      : () => freemem()

  return {
    maxWorkerBytes,
    reservedInteractiveBytes,
    availableHeavyBytes: Math.max(0, maxWorkerBytes - reservedInteractiveBytes),
    minSystemFreeMemoryBytes,
    getSystemFreeMemoryBytes,
  }
}

export interface EvaluatedResourceBudgetPlan {
  readonly estimatedBytes: number
  readonly budgetBytes: number
  readonly reservedInteractiveBytes: number
  readonly availableHeavyBytes: number
  readonly effectiveBatchSize: number
  readonly batchShrunk: boolean
}

export function evaluateHeavyMemoryBudget(params: {
  readonly estimatedBytes: number
  readonly budget: ResolvedCoreResourceBudget
  readonly requestedBatchSize?: number
  readonly perItemBytes?: number
  readonly contextLabel: string
  readonly suggestions: readonly string[]
  readonly details?: Record<string, unknown>
}): EvaluatedResourceBudgetPlan {
  const { budget } = params
  const requestedBatch = Math.max(1, Math.trunc(params.requestedBatchSize ?? 1))
  let effectiveBatchSize = requestedBatch
  let batchShrunk = false
  let effectiveEstimatedBytes = Math.max(0, Math.ceil(params.estimatedBytes))

  if (budget.minSystemFreeMemoryBytes > 0) {
    const systemFreeMemoryBytes = budget.getSystemFreeMemoryBytes()
    if (
      Number.isFinite(systemFreeMemoryBytes) &&
      systemFreeMemoryBytes < budget.minSystemFreeMemoryBytes
    ) {
      throw new CoreStoreError(
        "LIMIT_EXCEEDED",
        `${params.contextLabel} paused before allocation: system available physical memory (${systemFreeMemoryBytes} bytes) is below the ${budget.minSystemFreeMemoryBytes}-byte safety watermark.`,
        {
          retryable: true,
          details: {
            reason: "SYSTEM_FREE_MEMORY_LOW",
            systemFreeMemoryBytes,
            minSystemFreeMemoryBytes: budget.minSystemFreeMemoryBytes,
            estimatedBytes: effectiveEstimatedBytes,
            budgetBytes: budget.maxWorkerBytes,
            reservedInteractiveBytes: budget.reservedInteractiveBytes,
            availableHeavyBytes: budget.availableHeavyBytes,
            requestedBatchSize: requestedBatch,
            effectiveBatchSize,
            ...(params.details ?? {}),
          },
          suggestions: [
            "Close unused host sessions or evict unpinned caches until system free physical memory rises above the 2 GiB watermark, then retry.",
            ...params.suggestions,
          ],
        },
      )
    }
  }

  if (
    requestedBatch > 1 &&
    params.perItemBytes !== undefined &&
    params.perItemBytes > 0 &&
    effectiveEstimatedBytes > budget.availableHeavyBytes
  ) {
    const maxFitting = Math.floor(
      budget.availableHeavyBytes / Math.max(1, params.perItemBytes),
    )
    if (maxFitting >= 1 && maxFitting < requestedBatch) {
      effectiveBatchSize = maxFitting
      batchShrunk = true
      effectiveEstimatedBytes = Math.ceil(params.perItemBytes * effectiveBatchSize)
    }
  }

  if (effectiveEstimatedBytes > budget.availableHeavyBytes) {
    throw new CoreStoreError(
      "LIMIT_EXCEEDED",
      `${params.contextLabel} estimated ${effectiveEstimatedBytes} bytes exceeds available heavy worker budget of ${budget.availableHeavyBytes} bytes (total=${budget.maxWorkerBytes}, reservedInteractive=${budget.reservedInteractiveBytes}).`,
      {
        retryable: false,
        details: {
          reason: "RESOURCE_BUDGET_EXCEEDED",
          estimatedBytes: effectiveEstimatedBytes,
          budgetBytes: budget.maxWorkerBytes,
          reservedInteractiveBytes: budget.reservedInteractiveBytes,
          availableHeavyBytes: budget.availableHeavyBytes,
          requestedBatchSize: requestedBatch,
          effectiveBatchSize,
          ...(params.details ?? {}),
        },
        suggestions: [...params.suggestions],
      },
    )
  }

  return {
    estimatedBytes: effectiveEstimatedBytes,
    budgetBytes: budget.maxWorkerBytes,
    reservedInteractiveBytes: budget.reservedInteractiveBytes,
    availableHeavyBytes: budget.availableHeavyBytes,
    effectiveBatchSize,
    batchShrunk,
  }
}

export type JobSchedulingPriority = "normal" | "low"

export interface ScheduledJobDescriptor {
  readonly jobId: string
  readonly workspaceId: string
  readonly projectId: string
  readonly operationId: string
  readonly priority: JobSchedulingPriority
  readonly coalesceKey?: string
  readonly run: () => Promise<void>
  readonly onSuperseded: (supersededByJobId: string) => void
  readonly onDequeuedCancel: () => void
}

export interface JobScheduler {
  enqueue(task: ScheduledJobDescriptor): Promise<void>
  cancelJob(jobId: string): boolean
  waitForAll(): Promise<void>
  close(): Promise<void>
}

export interface OperationRegistryOptions {
  readonly resolveStore: (workspaceId: string) => WorkspaceStore
  readonly listWorkspaceIds?: () => string[]
  readonly onInFlightJobsChange?: (count: number) => void
  readonly jobScheduler?: JobScheduler
  readonly protocolVersion?: number
  readonly now?: () => string
}

function isStagedArtifactCommitSpec(
  value: unknown,
): value is StagedArtifactCommitSpec<Record<string, unknown>> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { kind?: unknown }).kind === "staged-artifact"
  )
}

function isStagedMultiArtifactCommitSpec(
  value: unknown,
): value is StagedMultiArtifactCommitSpec<Record<string, unknown>> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { kind?: unknown }).kind === "staged-artifacts"
  )
}

function isStagedDraftNoOpCommitSpec(
  value: unknown,
): value is StagedDraftNoOpCommitSpec<Record<string, unknown>> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { kind?: unknown }).kind === "staged-draft-noop"
  )
}

function isStagedExportCommitSpec(
  value: unknown,
): value is StagedExportCommitSpec<Record<string, unknown>> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { kind?: unknown }).kind === "staged-export"
  )
}

function isStagedProjectExportCommitSpec(
  value: unknown,
): value is StagedProjectExportCommitSpec<Record<string, unknown>> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { kind?: unknown }).kind === "staged-project-export"
  )
}

function isSyncOperationWithReceiptResult(
  value: unknown,
): value is SyncOperationWithReceiptResult<unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { kind?: unknown }).kind === "sync-with-receipt"
  )
}

export function deriveStructuredHelpFromDescriptor(
  descriptor: OperationDescriptor,
): OperationStructuredHelp {
  const schema = descriptor.inputJsonSchema as {
    properties?: Record<
      string,
      {
        type?: string | string[]
        description?: string
        default?: unknown
      }
    >
    required?: string[]
  }
  const requiredSet = new Set(schema.required ?? [])
  const parameters: OperationParameterHelp[] = []
  for (const [name, prop] of Object.entries(schema.properties ?? {})) {
    const typeLabel = Array.isArray(prop.type)
      ? prop.type.join(" | ")
      : prop.type ?? "unknown"
    parameters.push({
      name,
      type: typeLabel,
      required: requiredSet.has(name),
      ...(prop.description ? { description: prop.description } : {}),
      ...(prop.default !== undefined ? { defaultValue: prop.default } : {}),
    })
  }
  return {
    id: descriptor.id,
    version: descriptor.version,
    description: descriptor.description,
    mode: descriptor.mode,
    effect: descriptor.effect,
    permissions: descriptor.permissions,
    idempotencyRequired: descriptor.idempotencyRequired,
    parameters,
  }
}

export class OperationRegistry {
  private readonly definitions = new Map<
    string,
    OperationDefinition<unknown, unknown>
  >()
  private readonly descriptorCache = new Map<string, OperationDescriptor>()
  private readonly resolveStore: (workspaceId: string) => WorkspaceStore
  private readonly listWorkspaceIds?: () => string[]
  private readonly onInFlightJobsChange?: (count: number) => void
  private readonly jobScheduler?: JobScheduler
  private readonly protocolVersion: number
  private readonly nowFn: () => string

  private readonly syncInFlightByKey = new Map<string, Promise<unknown>>()
  private readonly activeJobControllers = new Map<string, AbortController>()
  private readonly activeJobPromises = new Map<string, Promise<void>>()
  private readonly closeHooks = new Set<() => void | Promise<void>>()
  private readonly runCancelListeners = new Set<(runId: string) => void>()
  private closed = false

  constructor(options: OperationRegistryOptions) {
    this.resolveStore = options.resolveStore
    this.listWorkspaceIds = options.listWorkspaceIds
    this.onInFlightJobsChange = options.onInFlightJobsChange
    this.jobScheduler = options.jobScheduler
    this.protocolVersion = options.protocolVersion ?? SERVICE_PROTOCOL_VERSION
    this.nowFn = options.now ?? (() => new Date().toISOString())
  }

  register<TInput, TOutput>(
    definition: OperationDefinition<TInput, TOutput>,
  ): this {
    if (this.definitions.has(definition.id)) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Operation "${definition.id}" is already registered.`,
        { details: { operationId: definition.id } },
      )
    }

    const descriptor = OperationDescriptorSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: definition.id,
      version: definition.version,
      description: definition.description,
      mode: definition.mode,
      effect: definition.effect,
      permissions: [...definition.permissions],
      idempotencyRequired: definition.idempotencyRequired,
      inputJsonSchema: operationSchemaToJsonSchema(definition.inputSchema, {
        io: "input",
      }),
      outputJsonSchema: operationSchemaToJsonSchema(definition.outputSchema, {
        io: "output",
      }),
    })

    this.definitions.set(
      definition.id,
      definition as OperationDefinition<unknown, unknown>,
    )
    this.descriptorCache.set(definition.id, descriptor)
    return this
  }

  listDescriptors(): OperationDescriptor[] {
    return [...this.descriptorCache.values()].sort((a, b) =>
      a.id.localeCompare(b.id),
    )
  }

  listAuthorizedOperationIds(
    principal: AuthPrincipal,
    workspaceId?: string,
  ): string[] {
    let grantAllowedOps: Set<string> | null = null
    if (
      typeof principal.commentGrantId === "string" &&
      principal.commentGrantId.trim().length > 0
    ) {
      if (workspaceId === undefined) {
        return []
      }
      const grantId = principal.commentGrantId.trim()
      let grant
      try {
        grant = this.resolveStore(workspaceId).getCommentGrant(grantId)
      } catch {
        return []
      }
      if (!grant || grant.status !== "active") {
        return []
      }
      grantAllowedOps = new Set(
        grant.allowedOperations.filter((opId) => opId !== "history.restore"),
      )
    }

    return this.listDescriptors()
      .filter((desc) => {
        if (grantAllowedOps !== null && !grantAllowedOps.has(desc.id)) {
          return false
        }
        if (
          !desc.permissions.every((perm) =>
            hasPrincipalPermission(principal, perm),
          )
        ) {
          return false
        }
        const def = this.definitions.get(desc.id)
        if (
          def?.isAdvertisedForPrincipal &&
          !def.isAdvertisedForPrincipal(principal, workspaceId)
        ) {
          return false
        }
        return true
      })
      .map((desc) => desc.id)
  }

  getDescriptor(operationId: string): OperationDescriptor | null {
    return this.descriptorCache.get(operationId) ?? null
  }

  describeHelp(operationId: string): OperationStructuredHelp | null {
    const descriptor = this.getDescriptor(operationId)
    return descriptor ? deriveStructuredHelpFromDescriptor(descriptor) : null
  }

  getActiveJobCount(): number {
    return this.activeJobPromises.size
  }

  private assertAuthorizedForOperation(
    definition: OperationDefinition<unknown, unknown>,
    principal: AuthPrincipal,
    workspaceId: string,
    projectId: string | undefined,
    rawInput: unknown,
  ): void {
    // D03 Step 1: Re-verify current principal workspace, project & permissions FIRST!
    if (!isWorkspaceAllowedForPrincipal(principal, workspaceId)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" is not authorized for workspace "${workspaceId}".`,
        { details: { workspaceId, operationId: definition.id } },
      )
    }

    for (const perm of definition.permissions) {
      if (!hasPrincipalPermission(principal, perm)) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" lacks required permission "${perm}" for operation "${definition.id}".`,
          {
            details: {
              workspaceId,
              operationId: definition.id,
              requiredPermission: perm,
            },
          },
        )
      }
    }

    if (projectId !== undefined) {
      if (!isProjectAllowedForPrincipal(principal, workspaceId, projectId)) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" is not authorized for project "${projectId}" in workspace "${workspaceId}".`,
          { details: { workspaceId, projectId, operationId: definition.id } },
        )
      }
    }

    // B1 Central D03 Step 1 enforcement for principal.commentGrantId (STRICTLY BEFORE idempotency lookup!)
    if (
      typeof principal.commentGrantId === "string" &&
      principal.commentGrantId.trim().length > 0
    ) {
      const grantId = principal.commentGrantId.trim()
      const store = this.resolveStore(workspaceId)
      const grant = store.getCommentGrant(grantId)
      if (!grant) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Comment authorization grant "${grantId}" bound to principal "${principal.actorId}" does not exist.`,
          {
            details: {
              reason: "COMMENT_GRANT_NOT_FOUND",
              grantId,
              operationId: definition.id,
            },
          },
        )
      }
      if (grant.status !== "active" && definition.id !== "run.replay") {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Comment authorization grant "${grantId}" has status "${grant.status}" and is no longer active.`,
          {
            details: {
              reason: "COMMENT_GRANT_INACTIVE",
              grantId,
              status: grant.status,
              operationId: definition.id,
            },
          },
        )
      }
      if (projectId === undefined) {
        const isAskWrite = grant.intent === "ask" && definition.effect !== "read"
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Operation "${definition.id}" requires project context matching comment grant "${grantId}" (project "${grant.projectId}").`,
          {
            details: {
              reason: isAskWrite
                ? "COMMENT_INTENT_WRITE_FORBIDDEN"
                : "COMMENT_GRANT_OPERATION_FORBIDDEN",
              grantId,
              commentId: grant.commentId,
              intent: grant.intent,
              operationId: definition.id,
              allowedOperations: grant.allowedOperations,
            },
          },
        )
      }
      if (grant.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Comment grant "${grantId}" does not belong to project "${projectId}".`,
          {
            details: {
              reason: "CROSS_PROJECT_GRANT",
              grantId,
              projectId,
              operationId: definition.id,
            },
          },
        )
      }
      if (
        definition.id === "history.restore" ||
        !grant.allowedOperations.includes(definition.id)
      ) {
        const isAskWrite =
          grant.intent === "ask" &&
          (definition.effect !== "read" || definition.id === "comment.send")
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Operation "${definition.id}" is forbidden under comment grant "${grantId}" (intent="${grant.intent}").`,
          {
            details: {
              reason: isAskWrite
                ? "COMMENT_INTENT_WRITE_FORBIDDEN"
                : "COMMENT_GRANT_OPERATION_FORBIDDEN",
              grantId,
              commentId: grant.commentId,
              intent: grant.intent,
              operationId: definition.id,
              allowedOperations: grant.allowedOperations,
            },
          },
        )
      }
    }

    definition.assertAuthorized?.({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore: this.resolveStore,
    })
  }

  async execute(req: ExecuteOperationInput): Promise<ExecuteOperationResult> {
    if (this.closed) {
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "OperationRegistry is shutting down.",
        { retryable: true },
      )
    }

    const definition = this.definitions.get(req.operationId)
    if (!definition) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Operation "${req.operationId}" is not registered.`,
        {
          details: { operationId: req.operationId },
          suggestions: ["Query GET /v1/operations to discover registered operations."],
        },
      )
    }

    // D03 Step 1: Verify principal permissions & workspace/project scope BEFORE any idempotency replay!
    this.assertAuthorizedForOperation(
      definition,
      req.principal,
      req.workspaceId,
      req.projectId,
      req.input,
    )

    if (definition.projectScoped && !req.projectId) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Operation "${definition.id}" requires a projectId.`,
        {
          details: { operationId: definition.id, field: "projectId" },
          suggestions: [
            `Provide projectId in the request body (or --project <projectId> in CLI) for "${definition.id}".`,
          ],
        },
      )
    }

    const idempotencyKey = req.idempotencyKey?.trim() || undefined
    if (definition.idempotencyRequired && !idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Operation "${definition.id}" requires a non-empty idempotencyKey.`,
        {
          details: { operationId: definition.id, field: "idempotencyKey" },
          suggestions: [
            "Pass idempotencyKey in the JSON body or Idempotency-Key HTTP header.",
          ],
        },
      )
    }

    // Validate input against single-source runtime Zod schema
    const parsedInput = definition.inputSchema.safeParse(req.input)
    if (!parsedInput.success) {
      const firstIssue = parsedInput.error.issues[0]
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        sanitizePublicMessage(
          firstIssue?.message ?? `Input failed schema validation for "${definition.id}".`,
          `Input failed schema validation for "${definition.id}".`,
        ),
        {
          details: {
            operationId: definition.id,
            issues: parsedInput.error.issues.map((issue) => ({
              path: issue.path.map(String),
              message: sanitizePublicMessage(issue.message, "Invalid input field."),
            })),
          },
          suggestions: [
            `Inspect GET /v1/operations/${definition.id} for required input schema fields.`,
          ],
        },
      )
    }

    const store = this.resolveStore(req.workspaceId)
    const dedupScope =
      definition.dedupScope ?? (definition.projectScoped ? "project" : "workspace")
    const inputHash = sha256CanonicalJson({
      operationId: definition.id,
      operationVersion: definition.version,
      workspaceId: req.workspaceId,
      ...(dedupScope === "workspace"
        ? { scopeKey: WORKSPACE_SCOPE_SENTINEL }
        : { projectId: req.projectId ?? null }),
      input: parsedInput.data,
    })

    if (definition.mode === "sync") {
      return this.executeSyncOperation({
        definition,
        store,
        req,
        validatedInput: parsedInput.data,
        idempotencyKey,
        inputHash,
        scopeKey:
          dedupScope === "workspace"
            ? WORKSPACE_SCOPE_SENTINEL
            : (req.projectId ?? WORKSPACE_SCOPE_SENTINEL),
      })
    }

    return this.executeAsyncOperation({
      definition,
      store,
      req,
      validatedInput: parsedInput.data,
      idempotencyKey,
      inputHash,
    })
  }

  private async executeSyncOperation(params: {
    definition: OperationDefinition<unknown, unknown>
    store: WorkspaceStore
    req: ExecuteOperationInput
    validatedInput: unknown
    idempotencyKey?: string
    inputHash: string
    scopeKey: string
  }): Promise<ExecuteOperationResult> {
    const {
      definition,
      store,
      req,
      validatedInput,
      idempotencyKey,
      inputHash,
      scopeKey,
    } = params

    const dedupKey = idempotencyKey
      ? `${req.workspaceId}\0${scopeKey}\0${req.principal.actorId}\0${definition.id}\0${idempotencyKey}`
      : null

    const runBody = async (): Promise<ExecuteOperationResult> => {
      // D03 Step 2: Check existing persistent receipt BEFORE checking expectedLatestRevision
      if (idempotencyKey) {
        const existing = store.findOperationReceipt({
          scopeKey,
          projectId: req.projectId,
          actorId: req.principal.actorId,
          operationName: definition.id,
          idempotencyKey,
        })
        if (existing) {
          if (existing.inputHash !== inputHash) {
            throw new CoreStoreError(
              "IDEMPOTENCY_CONFLICT",
              `Idempotency key "${idempotencyKey}" for operation "${definition.id}" was already used with different input parameters.`,
              {
                details: {
                  operationId: definition.id,
                  idempotencyKey,
                  existingOperationId: existing.operationId,
                },
              },
            )
          }
          const response = SyncOperationResponseSchema.parse({
            ok: true,
            operationId: definition.id,
            operationVersion: definition.version,
            data: existing.result,
            receipt: { ...existing, replayed: true },
            replayed: true,
          })
          return { kind: "sync", httpStatus: 200, response }
        }
      }

      // D03 Step 3: Validate preconditions for new request
      const targetArtifactId = definition.resolveTargetArtifactId?.(
        validatedInput,
        { store, workspaceId: req.workspaceId, projectId: req.projectId },
      )
      if (req.expectedLatestRevision !== undefined && targetArtifactId) {
        const actual = store.getArtifactLatestRevision(targetArtifactId)
        if (actual !== req.expectedLatestRevision) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Artifact "${targetArtifactId}" is at revision ${actual}, expected ${req.expectedLatestRevision}.`,
            {
              details: {
                artifactId: targetArtifactId,
                expectedLatestRevision: req.expectedLatestRevision,
                actualLatestRevision: actual,
              },
            },
          )
        }
      }

      const controller = new AbortController()
      const rawOutput = await definition.execute(validatedInput, {
        workspaceId: req.workspaceId,
        projectId: req.projectId ?? null,
        principal: req.principal,
        store,
        jobId: null,
        stagingOpId: null,
        stagingDir: null,
        idempotencyKey: idempotencyKey ?? null,
        inputHash,
        protocolVersion: this.protocolVersion,
        listAuthorizedOperationIds: () =>
          this.listAuthorizedOperationIds(req.principal, req.workspaceId),
        signal: controller.signal,
        reportProgress: () => {},
        isCancellationRequested: () => false,
      })

      let validatedOutput: unknown
      let receipt: OperationReceipt | undefined
      let replayed = false

      if (isSyncOperationWithReceiptResult(rawOutput)) {
        validatedOutput = definition.outputSchema.parse(rawOutput.output)
        receipt = rawOutput.receipt
        replayed = rawOutput.replayed
      } else {
        validatedOutput = definition.outputSchema.parse(rawOutput)
        if (idempotencyKey) {
          const recorded = store.recordSyncOperationReceipt({
            scopeKey,
            projectId: req.projectId ?? null,
            actorId: req.principal.actorId,
            operationName: definition.id,
            operationVersion: definition.version,
            idempotencyKey,
            inputHash,
            result: validatedOutput as Record<string, unknown>,
          })
          receipt = recorded.receipt
          replayed = recorded.replayed
        }
      }

      const response = SyncOperationResponseSchema.parse({
        ok: true,
        operationId: definition.id,
        operationVersion: definition.version,
        data: validatedOutput,
        ...(receipt ? { receipt } : {}),
        ...(idempotencyKey ? { replayed } : {}),
      })

      return { kind: "sync", httpStatus: 200, response }
    }

    if (!dedupKey) {
      return runBody()
    }

    // Serialize concurrent first submissions with identical idempotency key (loop so retries after an initial failure also serialize)
    while (true) {
      const inFlight = this.syncInFlightByKey.get(dedupKey)
      if (inFlight) {
        await inFlight.catch(() => {})
        continue
      }

      const executionPromise = runBody()
      this.syncInFlightByKey.set(dedupKey, executionPromise)
      try {
        return await executionPromise
      } finally {
        if (this.syncInFlightByKey.get(dedupKey) === executionPromise) {
          this.syncInFlightByKey.delete(dedupKey)
        }
      }
    }
  }

  private async executeAsyncOperation(params: {
    definition: OperationDefinition<unknown, unknown>
    store: WorkspaceStore
    req: ExecuteOperationInput
    validatedInput: unknown
    idempotencyKey?: string
    inputHash: string
  }): Promise<ExecuteOperationResult> {
    const { definition, store, req, validatedInput, idempotencyKey, inputHash } =
      params

    const projectId = req.projectId ?? null
    if (definition.projectScoped !== false && !projectId) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Async operation "${definition.id}" requires projectId.`,
        { details: { operationId: definition.id, field: "projectId" } },
      )
    }

    const targetArtifactId = definition.resolveTargetArtifactId?.(
      validatedInput,
      { store, workspaceId: req.workspaceId, projectId: projectId ?? undefined },
    )

    // Atomic SQLite enqueue enforces D03 ordering & UNIQUE idempotency constraint under concurrency!
    const enqueued = store.enqueueOperationJob({
      projectId,
      actorId: req.principal.actorId,
      operationId: definition.id,
      operationVersion: definition.version,
      idempotencyKey: idempotencyKey ?? null,
      inputHash,
      input:
        validatedInput !== null && typeof validatedInput === "object"
          ? (validatedInput as Record<string, unknown>)
          : { value: validatedInput },
      expectedLatestRevision: req.expectedLatestRevision,
      targetArtifactId,
      beforeEnqueue: definition.validateBeforeEnqueue
        ? () =>
            definition.validateBeforeEnqueue!(validatedInput, {
              store,
              principal: req.principal,
              workspaceId: req.workspaceId,
              projectId: projectId ?? "",
            })
        : undefined,
    })

    if (!enqueued.replayed) {
      this.launchJobExecution({
        definition,
        store,
        job: enqueued.job,
        stagingOpId: enqueued.stagingOpId,
        principal: req.principal,
        validatedInput,
        expectedLatestRevision: req.expectedLatestRevision,
        assertPublishAuthorized: req.assertPublishAuthorized,
      })
    }

    const response = AsyncOperationResponseSchema.parse({
      ok: true,
      operationId: definition.id,
      operationVersion: definition.version,
      jobId: enqueued.job.jobId,
      status: enqueued.job.status,
      replayed: enqueued.replayed,
    })

    return {
      kind: "job",
      httpStatus: 202,
      response,
      job: enqueued.job,
    }
  }

  private launchJobExecution(params: {
    definition: OperationDefinition<unknown, unknown>
    store: WorkspaceStore
    job: JobRecord
    stagingOpId: string
    principal: AuthPrincipal
    validatedInput: unknown
    expectedLatestRevision?: number
    assertPublishAuthorized?: () => void
  }): void {
    const {
      definition,
      store,
      job,
      stagingOpId,
      principal,
      validatedInput,
      expectedLatestRevision,
      assertPublishAuthorized,
    } = params
    const controller = new AbortController()
    this.activeJobControllers.set(job.jobId, controller)

    const executeBody = async () => {
      try {
        if (controller.signal.aborted) {
          store.finalizeJobCancelled(job.jobId, principal.actorId)
          return
        }
        const started = store.transitionJobState(
          job.jobId,
          ["queued"],
          "running",
          {
            progress: {
              percent: 0,
              phase: "running",
              message: `Starting ${definition.id}.`,
              updatedAt: this.nowFn(),
            },
            eventType: "job.started",
            actorId: principal.actorId,
          },
        )
        if (!started.transitioned) {
          if (started.job.status === "cancelling") {
            store.finalizeJobCancelled(job.jobId, principal.actorId)
          }
          return
        }

        const stagingDir = stagingDirPath(store.paths.rootDir, stagingOpId)
        mkdirSync(stagingDir, { recursive: true })

        const ctx: OperationExecutionContext = {
          workspaceId: job.workspaceId,
          projectId: job.projectId,
          principal,
          store,
          jobId: job.jobId,
          stagingOpId,
          stagingDir,
          idempotencyKey: job.idempotencyKey,
          inputHash: job.inputHash ?? "",
          protocolVersion: this.protocolVersion,
          listAuthorizedOperationIds: () =>
            this.listAuthorizedOperationIds(principal, job.workspaceId),
          signal: controller.signal,
          reportProgress: (p) => {
            store.updateJobProgress(job.jobId, p, principal.actorId)
          },
          isCancellationRequested: () => {
            if (controller.signal.aborted) return true
            const latest = store.getJob(job.jobId)
            return (
              latest?.status === "cancelling" || latest?.status === "cancelled"
            )
          },
        }

        const outcome = await definition.execute(validatedInput, ctx)

        if (ctx.isCancellationRequested()) {
          store.finalizeJobCancelled(job.jobId, principal.actorId)
          return
        }

        const validating = store.transitionJobState(
          job.jobId,
          ["running"],
          "validating",
          {
            progress: {
              percent: 95,
              phase: "validating",
              message: "Verifying staged output before atomic commit.",
              updatedAt: this.nowFn(),
            },
            eventType: "job.validating",
            actorId: principal.actorId,
          },
        )
        if (!validating.transitioned) {
          if (validating.job.status === "cancelling") {
            store.finalizeJobCancelled(job.jobId, principal.actorId)
          }
          return
        }

        if (isStagedArtifactCommitSpec(outcome)) {
          store.completeJobWithStagedArtifact({
            jobId: job.jobId,
            actorId: principal.actorId,
            stagingOpId,
            stagedFileName: outcome.stagedFileName,
            expectedSha256: outcome.expectedSha256,
            expectedByteLength: outcome.expectedByteLength,
            expectedLatestRevision,
            assertPublishAuthorized,
            artifactId: outcome.artifactId,
            kind: outcome.artifactKind,
            name: outcome.artifactName,
            mediaType: outcome.mediaType,
            assetRole: outcome.assetRole,
            payload: outcome.payload,
            buildResult: (published) => {
              const built = outcome.buildOutput(published)
              return definition.outputSchema.parse(built) as Record<
                string,
                unknown
              >
            },
          })
        } else if (isStagedMultiArtifactCommitSpec(outcome)) {
          store.completeJobWithStagedArtifacts({
            jobId: job.jobId,
            actorId: principal.actorId,
            stagingOpId,
            files: outcome.files,
            artifacts: outcome.artifacts,
            primaryArtifactKey: outcome.primaryArtifactKey,
            expectedLatestRevision,
            expectedRevisionArtifactKey: outcome.expectedRevisionArtifactKey,
            draftAdvance: outcome.draftAdvance,
            draftCreate: outcome.draftCreate,
            assertPublishAuthorized,
            faults: outcome.faults,
            buildResult: (published) => {
              const built = outcome.buildOutput(published)
              return definition.outputSchema.parse(built) as Record<
                string,
                unknown
              >
            },
          })
        } else if (isStagedExportCommitSpec(outcome)) {
          store.completeJobWithStagedExport({
            jobId: job.jobId,
            actorId: principal.actorId,
            stagingOpId,
            exportId: outcome.exportId,
            format: outcome.format,
            sourceArtifact: outcome.sourceArtifact,
            sourceSegmentation: outcome.sourceSegmentation,
            segmentIds: outcome.segmentIds,
            manifestFileName: outcome.manifestFileName,
            approvalStatus: outcome.approvalStatus,
            nonClinicalNotice: outcome.nonClinicalNotice,
            manifest: outcome.manifest,
            files: outcome.files,
            assertPublishAuthorized,
            faults: outcome.faults,
            buildResult: (published) => {
              const built = outcome.buildOutput(published)
              return definition.outputSchema.parse(built) as Record<
                string,
                unknown
              >
            },
          })
        } else if (isStagedProjectExportCommitSpec(outcome)) {
          store.completeJobWithStagedProjectExport({
            jobId: job.jobId,
            actorId: principal.actorId,
            stagingOpId,
            exportId: outcome.exportId,
            exportSnapshotId: outcome.exportSnapshotId,
            formatVersion: outcome.formatVersion,
            nonClinicalNotice: outcome.nonClinicalNotice,
            entrySceneRef: outcome.entrySceneRef,
            entryScenePkgRef: outcome.entryScenePkgRef,
            packageFileName: outcome.packageFileName,
            packageExpectedSha256: outcome.packageExpectedSha256,
            packageExpectedByteLength: outcome.packageExpectedByteLength,
            packageMediaType: outcome.packageMediaType,
            manifestFileName: outcome.manifestFileName,
            manifestExpectedSha256: outcome.manifestExpectedSha256,
            manifestExpectedByteLength: outcome.manifestExpectedByteLength,
            manifestDigestSha256: outcome.manifestDigestSha256,
            snapshotBoundary: outcome.snapshotBoundary,
            redactionSummary: outcome.redactionSummary,
            manifest: outcome.manifest,
            assertPublishAuthorized,
            faults: outcome.faults,
            buildResult: (published) => {
              const built = outcome.buildOutput(published)
              return definition.outputSchema.parse(built) as Record<
                string,
                unknown
              >
            },
          })
        } else if (isStagedDraftNoOpCommitSpec(outcome)) {
          const validated = definition.outputSchema.parse(
            outcome.output,
          ) as Record<string, unknown>
          store.completeJobResult({
            jobId: job.jobId,
            actorId: principal.actorId,
            result: validated,
            assertPublishAuthorized,
            draftNoOpCas: {
              draftId: outcome.draftId,
              expectedHead: outcome.expectedHead,
              commentGrantId: outcome.commentGrantId ?? null,
            },
            expectedLatestRevision,
          })
        } else {
          const validated = definition.outputSchema.parse(outcome) as Record<
            string,
            unknown
          >
          store.completeJobResult({
            jobId: job.jobId,
            actorId: principal.actorId,
            result: validated,
            assertPublishAuthorized,
          })
        }
      } catch (err) {
        if (controller.signal.aborted) {
          try {
            store.finalizeJobCancelled(job.jobId, principal.actorId)
          } catch {
            // ignore if store closed
          }
          return
        }
        const apiError: ApiError =
          err instanceof CoreStoreError
            ? err.toApiError()
            : {
                code: "WORKER_FAILED",
                message: sanitizePublicMessage(
                  err instanceof Error ? err.message : "Async job execution failed.",
                  "Async job execution failed.",
                ),
                retryable: false,
              }
        try {
          store.failJob(job.jobId, apiError, principal.actorId)
        } catch {
          // ignore if store closed during shutdown
        }
      }
    }

    const isPreviewReconstruct =
      definition.id === "spatial.reconstruct" &&
      validatedInput !== null &&
      typeof validatedInput === "object" &&
      (validatedInput as { meshRole?: unknown }).meshRole === "preview"

    const previewSegmentId =
      isPreviewReconstruct &&
      typeof (validatedInput as { segmentId?: unknown }).segmentId === "string"
        ? (validatedInput as { segmentId: string }).segmentId
        : undefined

    const runPromise = (
      this.jobScheduler && !definition.bypassJobScheduler
        ? this.jobScheduler.enqueue({
            jobId: job.jobId,
            workspaceId: job.workspaceId,
            projectId: job.projectId ?? WORKSPACE_SCOPE_SENTINEL,
            operationId: definition.id,
            priority: isPreviewReconstruct ? "low" : "normal",
            ...(isPreviewReconstruct && previewSegmentId
              ? {
                  coalesceKey: `${job.workspaceId}:${job.projectId ?? WORKSPACE_SCOPE_SENTINEL}:preview:${previewSegmentId}`,
                }
              : {}),
            run: executeBody,
            onSuperseded: (supersededByJobId: string) => {
              try {
                store.requestJobCancellation(job.jobId, principal.actorId, {
                  reason: "SUPERSEDED_PREVIEW",
                  message: `Queued preview reconstruction superseded by newer preview job ${supersededByJobId}.`,
                  details: { supersededByJobId },
                })
              } catch {
                // ignore if store closed
              }
            },
            onDequeuedCancel: () => {
              try {
                store.finalizeJobCancelled(job.jobId, principal.actorId)
              } catch {
                // ignore if store closed
              }
            },
          })
        : executeBody()
    ).finally(() => {
      this.activeJobControllers.delete(job.jobId)
      this.activeJobPromises.delete(job.jobId)
      this.onInFlightJobsChange?.(this.activeJobPromises.size)
    })

    this.activeJobPromises.set(job.jobId, runPromise)
    this.onInFlightJobsChange?.(this.activeJobPromises.size)
  }

  private resolveJobStoreAndRecord(params: {
    principal: AuthPrincipal
    jobId: string
    workspaceId?: string
  }): { store: WorkspaceStore; job: JobRecord } {
    const { principal, jobId, workspaceId } = params

    if (workspaceId) {
      if (!isWorkspaceAllowedForPrincipal(principal, workspaceId)) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" is not authorized for workspace "${workspaceId}".`,
          { details: { workspaceId, jobId } },
        )
      }
      const store = this.resolveStore(workspaceId)
      const job = store.getJob(jobId)
      if (!job) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Job "${jobId}" does not exist in workspace "${workspaceId}".`,
          { details: { workspaceId, jobId } },
        )
      }
      return { store, job }
    }

    const candidates = this.listWorkspaceIds?.() ?? principal.allowedWorkspaces
    for (const wsId of candidates) {
      let store: WorkspaceStore
      try {
        store = this.resolveStore(wsId)
      } catch {
        continue
      }
      const job = store.getJob(jobId)
      if (job) {
        if (!isWorkspaceAllowedForPrincipal(principal, wsId)) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Principal "${principal.actorId}" is not authorized for job "${jobId}".`,
            { details: { jobId } },
          )
        }
        return { store, job }
      }
    }

    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Job "${jobId}" does not exist.`,
      { details: { jobId } },
    )
  }

  getJob(params: {
    principal: AuthPrincipal
    jobId: string
    workspaceId?: string
  }): JobRecord {
    const { job } = this.resolveJobStoreAndRecord(params)
    const canRead =
      hasPrincipalPermission(params.principal, SERVICE_PERMISSIONS.WORKSPACE_READ) ||
      hasPrincipalPermission(params.principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE) ||
      hasPrincipalPermission(params.principal, SERVICE_PERMISSIONS.WORKSPACE_ADMIN)
    if (!canRead) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${params.principal.actorId}" lacks permission to inspect jobs.`,
        { details: { jobId: params.jobId } },
      )
    }
    if (
      job.projectId &&
      !isProjectAllowedForPrincipal(params.principal, job.workspaceId, job.projectId)
    ) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${params.principal.actorId}" is not authorized for job "${job.jobId}".`,
        { details: { jobId: job.jobId } },
      )
    }
    return job
  }

  cancelJob(params: {
    principal: AuthPrincipal
    jobId: string
    workspaceId?: string
  }): JobRecord {
    const { store, job } = this.resolveJobStoreAndRecord(params)
    const canCancel =
      hasPrincipalPermission(params.principal, SERVICE_PERMISSIONS.WORKSPACE_WRITE) ||
      hasPrincipalPermission(params.principal, SERVICE_PERMISSIONS.WORKSPACE_ADMIN)
    if (!canCancel) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${params.principal.actorId}" lacks permission to cancel jobs.`,
        { details: { jobId: params.jobId } },
      )
    }
    if (
      job.projectId &&
      !isProjectAllowedForPrincipal(params.principal, job.workspaceId, job.projectId)
    ) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${params.principal.actorId}" is not authorized for job "${job.jobId}".`,
        { details: { jobId: job.jobId } },
      )
    }

    const cancelled = store.requestJobCancellation(
      job.jobId,
      params.principal.actorId,
    )
    if (
      cancelled.job.status === "cancelling" ||
      (cancelled.previousStatus === "queued" &&
        cancelled.job.status === "cancelled")
    ) {
      this.activeJobControllers.get(job.jobId)?.abort()
      this.jobScheduler?.cancelJob(job.jobId)
    }
    return cancelled.job
  }

  async waitForJob(jobId: string): Promise<void> {
    const p = this.activeJobPromises.get(jobId)
    if (p) {
      await p.catch(() => {})
    }
  }

  async waitForAllJobs(): Promise<void> {
    await Promise.allSettled([...this.activeJobPromises.values()])
    await this.jobScheduler?.waitForAll()
  }

  addCloseHook(hook: () => void | Promise<void>): void {
    this.closeHooks.add(hook)
  }

  addRunCancelListener(listener: (runId: string) => void): void {
    this.runCancelListeners.add(listener)
  }

  notifyRunCancelled(runId: string): void {
    for (const listener of this.runCancelListeners) {
      try {
        listener(runId)
      } catch {
        // ignore listener errors during cancellation fan-out
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true
    for (const controller of this.activeJobControllers.values()) {
      controller.abort()
    }
    for (const hook of this.closeHooks) {
      try {
        await hook()
      } catch {
        // ignore close hook errors
      }
    }
    await this.jobScheduler?.close()
    await this.waitForAllJobs()
  }
}

export function registerBuiltinProbeOperations(
  registry: OperationRegistry,
  options?: {
    workerAdapter?: ProbeComputeWorkerAdapter
    now?: () => string
  },
): OperationRegistry {
  const nowFn = options?.now ?? (() => new Date().toISOString())

  registry.register<ProbeSyncReadInput, ProbeSyncReadOutput>({
    id: "probe.syncRead",
    version: "1.0.0",
    description:
      "Synchronously reads authorized workspace summary, projects, and latest event sequence with a deterministic echo.",
    inputSchema: ProbeSyncReadInputSchema,
    outputSchema: ProbeSyncReadOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: false,
    async execute(input, ctx) {
      if (ctx.projectId && !ctx.store.getProject(ctx.projectId)) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Project "${ctx.projectId}" does not exist in workspace "${ctx.workspaceId}".`,
          {
            details: {
              workspaceId: ctx.workspaceId,
              projectId: ctx.projectId,
            },
          },
        )
      }

      const authorizedProjects = input.includeProjects
        ? ctx.store
            .listProjects()
            .filter((p) =>
              isProjectAllowedForPrincipal(
                ctx.principal,
                ctx.workspaceId,
                p.projectId,
              ),
            )
            .map((p) => p.projectId)
        : []

      return {
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        actorId: ctx.principal.actorId,
        echo: input.echo,
        projectCount: authorizedProjects.length,
        projects: authorizedProjects,
        latestEventSequence: ctx.store.getLatestEventSequence(),
        serverTime: nowFn(),
      }
    },
  })

  registry.register<ProbeAsyncComputeInput, ProbeAsyncComputeOutput>({
    id: "probe.asyncCompute",
    version: "1.0.0",
    description:
      "Asynchronously executes a deterministic Python spatial worker probe that streams JSONL progress, stages a verified binary artifact, and commits an immutable revision.",
    inputSchema: ProbeAsyncComputeInputSchema,
    outputSchema: ProbeAsyncComputeOutputSchema,
    mode: "job",
    effect: "derive",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_WRITE],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => input.artifactId,
    async execute(input, ctx) {
      if (!options?.workerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker adapter is not configured for probe.asyncCompute.",
          { retryable: true },
        )
      }
      if (!ctx.stagingDir || !ctx.projectId) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Missing job staging directory or projectId for probe.asyncCompute.",
        )
      }

      const workerResult = await options.workerAdapter.executeProbeCompute(
        {
          seed: input.seed,
          byteCount: input.byteCount,
          delayMs: input.delayMs,
          simulateFailure: input.simulateFailure,
          outputDir: ctx.stagingDir,
          allowedRoot: ctx.stagingDir,
        },
        {
          signal: ctx.signal,
          onProgress: (msg) => {
            ctx.reportProgress({
              percent: msg.progress,
              phase: msg.phase,
              ...(msg.message ? { message: msg.message } : {}),
            })
          },
        },
      )

      if (!workerResult.ok) {
        throw new CoreStoreError(
          workerResult.error.code,
          workerResult.error.message,
          {
            retryable: workerResult.error.retryable,
            details: workerResult.error.details,
            suggestions: workerResult.error.suggestions,
          },
        )
      }

      const workerData = workerResult.data
      const projectId = ctx.projectId
      return {
        kind: "staged-artifact",
        stagedFileName: workerData.stagedFileName,
        expectedSha256: workerData.sha256,
        expectedByteLength: workerData.byteLength,
        artifactId: input.artifactId,
        artifactKind: "measurement",
        artifactName: `Probe Compute (${input.seed})`,
        mediaType: "application/octet-stream",
        assetRole: "probe-binary",
        payload: {
          schemaVersion: SCHEMA_VERSION,
          kind: "probe.asyncCompute",
          seed: input.seed,
          byteLength: workerData.byteLength,
          sha256: workerData.sha256,
          checksumHex: workerData.checksumHex,
          stepsCompleted: workerData.stepsCompleted,
        },
        buildOutput: ({ artifactRef, asset }) => ({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId,
          artifactRef,
          asset,
          stagedFileName: workerData.stagedFileName,
          byteLength: workerData.byteLength,
          sha256: workerData.sha256,
          checksumHex: workerData.checksumHex,
          stepsCompleted: workerData.stepsCompleted,
        }),
      }
    },
  })

  return registry
}

export function registerBuiltinProjectOperations(
  registry: OperationRegistry,
): OperationRegistry {
  registry.register<ProjectCreateInput, ProjectCreateOutput>({
    id: "project.create",
    version: "1.0.0",
    description:
      "Creates a new research project within the target workspace with workspace-scoped idempotency deduplication.",
    inputSchema: ProjectCreateInputSchema,
    outputSchema: ProjectCreateOutputSchema,
    mode: "sync",
    effect: "project-write",
    permissions: [SERVICE_PERMISSIONS.PROJECT_WRITE],
    idempotencyRequired: true,
    projectScoped: false,
    dedupScope: "workspace",
    isAdvertisedForPrincipal: (principal, workspaceId) =>
      workspaceId !== undefined
        ? resolveAuthorizedProjectIds(principal, workspaceId) === "all"
        : principal.allowedProjects.includes("*"),
    assertAuthorized: ({ principal, workspaceId, rawInput }) => {
      if (resolveAuthorizedProjectIds(principal, workspaceId) === "all") {
        return
      }
      const rawProjectId =
        rawInput !== null &&
        typeof rawInput === "object" &&
        typeof (rawInput as { projectId?: unknown }).projectId === "string"
          ? (rawInput as { projectId: string }).projectId.trim()
          : ""
      if (
        !rawProjectId ||
        !isProjectAllowedForPrincipal(principal, workspaceId, rawProjectId)
      ) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Principal "${principal.actorId}" is not authorized to create projects outside its authorized project scope in workspace "${workspaceId}".`,
          { details: { workspaceId, operationId: "project.create" } },
        )
      }
    },
    async execute(input, ctx) {
      if (!ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "project.create" requires a non-empty idempotencyKey.',
          { details: { operationId: "project.create", field: "idempotencyKey" } },
        )
      }
      const created = ctx.store.createProjectIdempotent({
        projectId: input.projectId,
        name: input.name,
        actorId: ctx.principal.actorId,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
      })
      return {
        kind: "sync-with-receipt",
        output: ProjectCreateOutputSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: ctx.workspaceId,
          projectId: created.project.projectId,
          project: created.project,
        }),
        receipt: created.receipt,
        replayed: created.replayed,
      }
    },
  })

  registry.register<ProjectListInput, ProjectListOutput>({
    id: "project.list",
    version: "1.0.0",
    description:
      "Lists projects in the target workspace that the authenticated principal is authorized to access.",
    inputSchema: ProjectListInputSchema,
    outputSchema: ProjectListOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: false,
    async execute(input, ctx) {
      const allowed = resolveAuthorizedProjectIds(ctx.principal, ctx.workspaceId)
      const page = ctx.store.listProjectsPage({
        allowedProjectIds: allowed === "all" ? undefined : allowed,
        limit: input.limit,
        cursor: input.cursor,
      })
      return ProjectListOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        items: page.items,
        totalCount: page.totalCount,
        nextCursor: page.nextCursor,
      })
    },
  })

  registry.register<ProjectInspectInput, ProjectInspectOutput>({
    id: "project.inspect",
    version: "1.0.0",
    description:
      "Inspects an authorized project's metadata, entry scene reference, artifact catalog with pinned revisions and provenance, and available operations.",
    inputSchema: ProjectInspectInputSchema,
    outputSchema: ProjectInspectOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: true,
    async execute(input, ctx) {
      const projectId = ctx.projectId
      if (!projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "project.inspect" requires a projectId.',
          { details: { operationId: "project.inspect", field: "projectId" } },
        )
      }
      const project = ctx.store.getProject(projectId)
      if (!project) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Project "${projectId}" does not exist in workspace "${ctx.workspaceId}".`,
          { details: { workspaceId: ctx.workspaceId, projectId } },
        )
      }

      const entrySceneRef = ctx.store.getProjectEntrySceneRef(projectId)
      const page = ctx.store.listArtifactsPage({
        projectId,
        kind: input.kind,
        limit: input.limit,
        cursor: input.cursor,
      })

      const catalogEntries: ProjectCatalogEntry[] = []
      for (const artifact of page.items) {
        const rev = ctx.store.getRevision({
          id: artifact.id,
          revision: artifact.latestRevision,
        })
        if (!rev) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Latest revision ${artifact.id}@${artifact.latestRevision} could not be loaded.`,
            { details: { artifactId: artifact.id, revision: artifact.latestRevision } },
          )
        }
        catalogEntries.push(
          ProjectCatalogEntrySchema.parse({
            schemaVersion: SCHEMA_VERSION,
            artifact,
            pinnedRef: { id: artifact.id, revision: artifact.latestRevision },
            latestContentSha256: rev.contentSha256,
            sources: rev.sources,
            assets: rev.assets,
            provenance: rev.provenance,
          }),
        )
      }

      const importProvenance = ctx.store.getProjectImportProvenance(projectId)

      return ProjectInspectOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId,
        project,
        entrySceneRef,
        artifacts: catalogEntries,
        totalArtifactCount: page.totalCount,
        nextCursor: page.nextCursor,
        availableOperationIds: ctx.listAuthorizedOperationIds(),
        ...(importProvenance ? { importProvenance } : {}),
      })
    },
  })

  registry.register<WorkspaceInspectInput, WorkspaceInspectOutput>({
    id: "workspace.inspect",
    version: "1.0.0",
    description:
      "Inspects workspace metadata, protocol version, authorized projects, authorized active jobs, and available operations.",
    inputSchema: WorkspaceInspectInputSchema,
    outputSchema: WorkspaceInspectOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    idempotencyRequired: false,
    projectScoped: false,
    async execute(input, ctx) {
      const allowed = resolveAuthorizedProjectIds(ctx.principal, ctx.workspaceId)
      const projectsPage = ctx.store.listProjectsPage({
        allowedProjectIds: allowed === "all" ? undefined : allowed,
        limit: input.projectLimit,
        cursor: input.projectCursor,
      })
      const activeJobs = input.includeJobs
        ? ctx.store.listJobs({
            ...(allowed === "all" ? {} : { projectIds: allowed }),
            statuses: ["queued", "running", "validating", "cancelling"],
            limit: 50,
          })
        : []

      return WorkspaceInspectOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        protocolVersion: ctx.protocolVersion,
        workspaceId: ctx.workspaceId,
        workspace: ctx.store.getWorkspaceInfo(),
        projects: projectsPage.items,
        totalProjectCount: projectsPage.totalCount,
        nextProjectCursor: projectsPage.nextCursor,
        activeJobs,
        availableOperationIds: ctx.listAuthorizedOperationIds(),
        latestEventSequence: ctx.store.getLatestEventSequence(),
      })
    },
  })

  return registry
}

export interface StudyImportOperationOptions {
  readonly ctWorkerAdapter?: DicomCtDecodeWorkerAdapter
  readonly allowedImportRoots?: readonly string[]
  readonly nowMs?: () => number
  readonly getFaultHooks?: () => StoreFaultHooks | undefined
}

export function registerBuiltinStudyImportOperation(
  registry: OperationRegistry,
  options?: StudyImportOperationOptions,
): OperationRegistry {
  const allowedImportRoots = options?.allowedImportRoots ?? []

  registry.register<StudyImportInput, StudyImportOutput>({
    id: "study.import",
    version: "1.0.0",
    description:
      "Imports a single-frame CT DICOM series from an authorized local directory or active upload session, sorting slices physically and committing immutable study and CT volume revisions atomically.",
    inputSchema: StudyImportInputSchema,
    outputSchema: StudyImportOutputSchema,
    mode: "job",
    effect: "import",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => input.volumeArtifactId,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const source = (rawInput as { source?: unknown }).source
      if (source === null || typeof source !== "object") return
      const kind = (source as { kind?: unknown }).kind

      if (kind === "directory") {
        const dirPath = (source as { directoryPath?: unknown }).directoryPath
        if (typeof dirPath === "string" && dirPath.trim().length > 0) {
          assertDirectoryPathWithinAllowedRoots(dirPath, allowedImportRoots)
        }
      } else if (kind === "uploadSession") {
        const uploadSessionId = (source as { uploadSessionId?: unknown })
          .uploadSessionId
        if (
          typeof uploadSessionId === "string" &&
          uploadSessionId.trim().length > 0
        ) {
          const store = resolveStore(workspaceId)
          const session = readUploadSessionRecord(
            store.paths.rootDir,
            uploadSessionId.trim(),
          )
          if (
            session &&
            (session.workspaceId !== workspaceId ||
              (projectId !== undefined && session.projectId !== projectId) ||
              session.actorId !== principal.actorId)
          ) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Upload session "${uploadSessionId.trim()}" is not accessible for this project or caller.`,
              {
                details: {
                  reason: "UPLOAD_SESSION_FORBIDDEN",
                  uploadSessionId: uploadSessionId.trim(),
                },
              },
            )
          }
        }
      }
    },
    validateBeforeEnqueue: (input, ctx) => {
      if (input.source.kind === "directory") {
        resolveAuthorizedImportDirectory(
          input.source.directoryPath,
          allowedImportRoots,
        )
      } else {
        validateUploadSessionForImport(ctx.store, {
          uploadSessionId: input.source.uploadSessionId,
          projectId: ctx.projectId,
          actorId: ctx.principal.actorId,
          nowMs: options?.nowMs,
          verifyFileDigests: false,
        })
      }
    },
    async execute(input, ctx) {
      if (!options?.ctWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker CT decode adapter is not configured for study.import.",
          { retryable: true },
        )
      }
      if (!ctx.stagingDir || !ctx.projectId) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Missing job staging directory or projectId for study.import.",
        )
      }

      let ctDir: string
      let allowedInputRoot: string
      if (input.source.kind === "directory") {
        const resolved = resolveAuthorizedImportDirectory(
          input.source.directoryPath,
          allowedImportRoots,
        )
        ctDir = resolved.canonicalDir
        allowedInputRoot = resolved.matchedRoot
      } else {
        const validated = validateUploadSessionForImport(ctx.store, {
          uploadSessionId: input.source.uploadSessionId,
          projectId: ctx.projectId,
          actorId: ctx.principal.actorId,
          nowMs: options.nowMs,
          verifyFileDigests: true,
        })
        ctDir = validated.filesDir
        allowedInputRoot = validated.filesDir
      }

      const workerResult = await options.ctWorkerAdapter.executeDicomDecodeCt(
        {
          ctDir,
          outputDir: ctx.stagingDir,
          allowedInputRoot,
          allowedOutputRoot: ctx.stagingDir,
        },
        {
          signal: ctx.signal,
          onProgress: (msg) => {
            ctx.reportProgress({
              percent: msg.progress,
              phase: msg.phase,
              ...(msg.message ? { message: msg.message } : {}),
            })
          },
        },
      )

      if (!workerResult.ok) {
        throw new CoreStoreError(
          workerResult.error.code,
          workerResult.error.message,
          {
            retryable: workerResult.error.retryable,
            details: workerResult.error.details,
            suggestions: workerResult.error.suggestions,
          },
        )
      }

      const decoded = workerResult.result
      const projectId = ctx.projectId
      const displayName =
        input.name?.trim() ||
        `CT Study (${decoded.seriesInstanceUid.slice(-12)})`

      const stagedFiles: StagedCasFileInput[] = []
      const rawSliceKeys: string[] = []
      for (const slice of decoded.slices) {
        const key = `raw-slice-${slice.zIndex}`
        rawSliceKeys.push(key)
        stagedFiles.push({
          key,
          sourcePath: resolve(ctDir, slice.sourceFileName),
          expectedSha256: slice.sha256,
          expectedByteLength: slice.byteLength,
          mediaType: "application/dicom",
          role: "raw-dicom-slice",
          moveSource: false,
        })
      }

      const computeFileKey = "ct-volume-binary"
      stagedFiles.push({
        key: computeFileKey,
        sourcePath: resolve(ctx.stagingDir, decoded.stagedBinaryFileName),
        expectedSha256: decoded.ctRawBinarySha256,
        expectedByteLength: decoded.ctRawBinaryByteLength,
        mediaType: "application/octet-stream",
        role: "volume-data",
        moveSource: true,
      })

      const buildSliceRescale = (
        assetsByKey: Readonly<Record<string, AssetRef>>,
      ): CtSliceRescaleEntry[] =>
        decoded.slices.map((slice) => {
          const rawAsset = assetsByKey[`raw-slice-${slice.zIndex}`]
          return CtSliceRescaleEntrySchema.parse({
            zIndex: slice.zIndex,
            sopInstanceUid: slice.sopInstanceUid,
            instanceNumber: slice.instanceNumber,
            imagePositionPatient: slice.imagePositionPatient,
            slope: slice.rescaleSlope,
            intercept: slice.rescaleIntercept,
            rawAssetId: rawAsset.assetId,
            sourceSha256: slice.sha256,
            sourceByteLength: slice.byteLength,
            sourceFileName: slice.sourceFileName,
          })
        })

      return {
        kind: "staged-artifacts",
        files: stagedFiles,
        primaryArtifactKey: "volume",
        expectedRevisionArtifactKey: "volume",
        faults: options.getFaultHooks?.(),
        artifacts: [
          {
            key: "study",
            artifactId: input.studyArtifactId,
            kind: "study",
            name: displayName,
            spatial: decoded.regularGrid.spatial,
            assetKeys: rawSliceKeys,
            buildPayload: ({ assetsByKey }) =>
              StudyPayloadSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                kind: "study",
                studyInstanceUid: decoded.studyInstanceUid,
                seriesInstanceUid: decoded.seriesInstanceUid,
                frameOfReferenceUid: decoded.frameOfReferenceUid,
                modality: "CT",
                ...(decoded.patientId ? { patientId: decoded.patientId } : {}),
                importSourceKind: input.source.kind,
                rawSliceCount: decoded.sliceCount,
                sourceSeriesDigestSha256: decoded.sourceSeriesDigestSha256,
                series: [
                  {
                    seriesInstanceUid: decoded.seriesInstanceUid,
                    modality: "CT",
                    frameOfReferenceUid: decoded.frameOfReferenceUid,
                    transferSyntaxUid: decoded.transferSyntaxUid,
                    sliceCount: decoded.sliceCount,
                    sourceSeriesDigestSha256: decoded.sourceSeriesDigestSha256,
                    rawSlices: decoded.slices.map((slice) => {
                      const rawAsset = assetsByKey[`raw-slice-${slice.zIndex}`]
                      return {
                        zIndex: slice.zIndex,
                        sopInstanceUid: slice.sopInstanceUid,
                        instanceNumber: slice.instanceNumber,
                        imagePositionPatient: slice.imagePositionPatient,
                        rawAssetId: rawAsset.assetId,
                        sha256: slice.sha256,
                        byteLength: slice.byteLength,
                        sourceFileName: slice.sourceFileName,
                      }
                    }),
                  },
                ],
              }),
          },
          {
            key: "volume",
            artifactId: input.volumeArtifactId,
            kind: "volume",
            name: `${displayName} — CT Volume`,
            spatial: decoded.regularGrid.spatial,
            sourceKeys: ["study"],
            assetKeys: [computeFileKey],
            buildPayload: ({ refsByKey, assetsByKey }) => {
              const studyRef = refsByKey.study
              const computeAsset = assetsByKey[computeFileKey]
              const sliceRescale = buildSliceRescale(assetsByKey)
              return CtVolumePayloadSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                kind: "volume",
                studyRef,
                grid: decoded.regularGrid,
                regularGrid: decoded.regularGrid,
                arrayDescriptor: decoded.arrayDescriptor,
                computeAssetId: computeAsset.assetId,
                ctRawBinarySha256: decoded.ctRawBinarySha256,
                sourceSeriesDigestSha256: decoded.sourceSeriesDigestSha256,
                studyInstanceUid: decoded.studyInstanceUid,
                seriesInstanceUid: decoded.seriesInstanceUid,
                frameOfReferenceUid: decoded.frameOfReferenceUid,
                modality: "CT",
                transferSyntaxUid: decoded.transferSyntaxUid,
                rescaleUniform: decoded.rescaleUniform,
                ...(decoded.rescaleUniform
                  ? {
                      rescaleSlope: decoded.rescaleSlopeRange[0],
                      rescaleIntercept: decoded.rescaleInterceptRange[0],
                    }
                  : {}),
                intensityUnit: "HU",
                huRange: decoded.huRange,
                displayWindowLevelAppliedToRawSamples: false,
                physicalSliceSpacingMm: decoded.physicalSliceSpacingMm,
                sliceThicknessTagMm: decoded.sliceThicknessTagMm,
                instanceNumberOrderRelativeToNormal:
                  decoded.instanceNumberOrderRelativeToNormal,
                fovComparison: decoded.fovComparison,
                sliceRescale,
              })
            },
          },
        ],
        buildOutput: ({ refsByKey, assetsByKey }) => {
          const study = refsByKey.study
          const volume = refsByKey.volume
          const computeAsset = assetsByKey[computeFileKey]
          const sliceRescale = buildSliceRescale(assetsByKey)
          return StudyImportOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            study,
            volume,
            studyInstanceUid: decoded.studyInstanceUid,
            seriesInstanceUid: decoded.seriesInstanceUid,
            frameOfReferenceUid: decoded.frameOfReferenceUid,
            regularGrid: decoded.regularGrid,
            arrayDescriptor: decoded.arrayDescriptor,
            computeAsset,
            rawSliceCount: decoded.sliceCount,
            sourceSeriesDigestSha256: decoded.sourceSeriesDigestSha256,
            ctRawBinarySha256: decoded.ctRawBinarySha256,
            huRange: decoded.huRange,
            physicalSliceSpacingMm: decoded.physicalSliceSpacingMm,
            sliceThicknessTagMm: decoded.sliceThicknessTagMm,
            instanceNumberOrderRelativeToNormal:
              decoded.instanceNumberOrderRelativeToNormal,
            sliceRescale,
          })
        },
      }
    },
  })

  return registry
}

export function registerDefaultCoreOperations(
  registry: OperationRegistry,
  options?: {
    workerAdapter?: CoreOperationsWorkerAdapter
    allowedImportRoots?: readonly string[]
    allowedRestoreRoots?: readonly string[]
    now?: () => string
    nowMs?: () => number
    getFaultHooks?: () => StoreFaultHooks | undefined
    getProjectExportFaultHooks?: () => ProjectExportFaultHooks | undefined
    getObservationBundleFaultHooks?: () => ObservationBundleFaultHooks | undefined
    getProjectImportFaultHooks?: () => ProjectImportFaultHooks | undefined
    getWorkspaceBackupFaultHooks?: () => WorkspaceBackupFaultHooks | undefined
    getWorkspaceRestoreFaultHooks?: () => WorkspaceRestoreFaultHooks | undefined
    getActiveWorkspaceScope?: () => {
      readonly workspaceIds: ReadonlySet<string>
      readonly canonicalDirs: ReadonlySet<string>
    }
    checkpointPolicy?: CheckpointPolicyOptions
    resourceBudget?: Partial<CoreResourceBudget>
    observationBudgets?: ObservationBudgetConfig
    researchExecutorAdapter?: ResearchExecutorAdapter
    aiRuntimeAdapter?: AiPlatformRuntimeAdapter
    viewSessionRegistry?: LiveViewSessionRegistry
    hasLiveUiSession?: (ctx: {
      readonly workspaceId: string
      readonly projectId: string
      readonly viewportId?: string
      readonly sessionId?: string
    }) => boolean
  },
): OperationRegistry {
  registerBuiltinProbeOperations(registry, options)
  registerBuiltinProjectOperations(registry)
  registerBuiltinStudyImportOperation(registry, {
    ctWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeDicomDecodeCt === "function"
        ? (options.workerAdapter as DicomCtDecodeWorkerAdapter)
        : undefined,
    allowedImportRoots: options?.allowedImportRoots,
    nowMs: options?.nowMs,
    getFaultHooks: options?.getFaultHooks,
  })
  registerBuiltinSegmentationOperations(registry, {
    segImportWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeSegImport === "function"
        ? (options.workerAdapter as SegImportWorkerAdapter)
        : undefined,
    segReadMaskWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeSegReadMask === "function"
        ? (options.workerAdapter as SegReadMaskWorkerAdapter)
        : undefined,
    allowedImportRoots: options?.allowedImportRoots,
    nowMs: options?.nowMs,
    getFaultHooks: options?.getFaultHooks,
  })
  registerBuiltinNiftiImportOperations(registry, {
    niftiWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeNiftiDecodeVolume === "function" &&
      typeof options.workerAdapter.executeNiftiDecodeMaskSet === "function" &&
      typeof options.workerAdapter.executeNiftiInspectHeader === "function"
        ? (options.workerAdapter as NiftiWorkerAdapter)
        : undefined,
    allowedImportRoots: options?.allowedImportRoots,
    nowMs: options?.nowMs,
    getFaultHooks: options?.getFaultHooks,
  })
  const historyWorkerAdapter =
    options?.workerAdapter &&
    typeof options.workerAdapter.executeHistoryApplyPatch === "function" &&
    typeof options.workerAdapter.executeHistoryDiff === "function" &&
    typeof options.workerAdapter.executeHistoryCompactCheckpoint === "function"
      ? (options.workerAdapter as HistoryWorkerAdapter)
      : undefined

  const checkpointCoordinator = new DraftCheckpointCoordinator({
    historyWorkerAdapter,
    checkpointPolicy: options?.checkpointPolicy,
    now: options?.now,
  })

  registerBuiltinAnnotationOperations(registry, {
    annotationWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeAnnotationApplyStroke === "function"
        ? (options.workerAdapter as AnnotationWorkerAdapter)
        : undefined,
    onDraftRevisionCommitted: async (event) => {
      await checkpointCoordinator.onDraftRevisionCommitted(registry, event)
    },
    inspectDraftHistoryState: (store, projectId, draft) =>
      checkpointCoordinator.inspectHistoryStateSummary(store, projectId, draft),
  })
  registerBuiltinHistoryOperations(registry, checkpointCoordinator, {
    historyWorkerAdapter,
    checkpointPolicy: options?.checkpointPolicy,
    now: options?.now,
  })
  registerBuiltinReviewOperations(registry, {
    historyWorkerAdapter,
    now: options?.now,
  })
  registerBuiltinCommentOperations(registry)
  registerBuiltinRunOperations(registry)
  registerBuiltinExecOperations(registry, {
    researchExecutorAdapter: options?.researchExecutorAdapter,
    nowMs: options?.nowMs,
    now: options?.now,
  })
  registerBuiltinSegmentOpsOperations(registry, {
    segmentOpsWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeAnnotationApplyContour === "function" &&
      typeof options.workerAdapter.executeSegmentationApplyPatch === "function"
        ? (options.workerAdapter as SegmentOpsWorkerAdapter)
        : undefined,
    segReadMaskWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeSegReadMask === "function"
        ? (options.workerAdapter as SegReadMaskWorkerAdapter)
        : undefined,
  })
  registerBuiltinObservationOperations(registry, {
    observationWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeImageSlice === "function" &&
      typeof options.workerAdapter.executeImageCrop === "function" &&
      typeof options.workerAdapter.executeImageSample === "function" &&
      typeof options.workerAdapter.executeSegmentationOverlay === "function"
        ? (options.workerAdapter as ObservationWorkerAdapter)
        : undefined,
    budgets: options?.observationBudgets,
    viewSessionRegistry: options?.viewSessionRegistry,
    hasLiveUiSession: options?.hasLiveUiSession,
  })
  registerBuiltinObservationBundleOperation(registry, {
    observationWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeImageSlice === "function" &&
      typeof options.workerAdapter.executeImageCrop === "function" &&
      typeof options.workerAdapter.executeImageSample === "function" &&
      typeof options.workerAdapter.executeSegmentationOverlay === "function"
        ? (options.workerAdapter as ObservationWorkerAdapter)
        : undefined,
    historyWorkerAdapter,
    budgets: options?.observationBudgets,
    getFaultHooks: options?.getObservationBundleFaultHooks,
    now: options?.now,
  })
  registerBuiltinSpatialComputeOperations(registry, {
    spatialVolumeWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeSpatialVolume === "function"
        ? (options.workerAdapter as SpatialVolumeWorkerAdapter)
        : undefined,
    getFaultHooks: options?.getFaultHooks,
    resourceBudget: options?.resourceBudget,
  })
  registerBuiltinSurfaceOperations(registry, {
    spatialReconstructWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeSpatialReconstruct === "function"
        ? (options.workerAdapter as SpatialReconstructWorkerAdapter)
        : undefined,
    getFaultHooks: options?.getFaultHooks,
    resourceBudget: options?.resourceBudget,
  })
  registerBuiltinSpatialBooleanOperations(registry, {
    spatialBooleanWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeSegmentationBoolean === "function" &&
      typeof options.workerAdapter.executeSegmentationComponents === "function"
        ? (options.workerAdapter as SpatialBooleanWorkerAdapter)
        : undefined,
    getFaultHooks: options?.getFaultHooks,
    resourceBudget: options?.resourceBudget,
  })
  registerBuiltinSplitOperations(registry, {
    spatialSplitWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeSpatialSplitByPlane === "function"
        ? (options.workerAdapter as SpatialSplitWorkerAdapter)
        : undefined,
    getFaultHooks: options?.getFaultHooks,
    resourceBudget: options?.resourceBudget,
  })
  registerBuiltinTransformOperations(registry, {
    spatialTransformWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeSpatialTransformPoint === "function" &&
      typeof options.workerAdapter.executeSpatialResample === "function"
        ? (options.workerAdapter as SpatialTransformWorkerAdapter)
        : undefined,
    getFaultHooks: options?.getFaultHooks,
    resourceBudget: options?.resourceBudget,
  })
  registerBuiltinP1SpatialOperations(registry, {
    p1SpatialWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeSegmentationMorphology === "function" &&
      typeof options.workerAdapter.executeSegmentationFilterIslands === "function" &&
      typeof options.workerAdapter.executeSegmentationInterpolate === "function" &&
      typeof options.workerAdapter.executeSegmentationRegionGrow === "function" &&
      typeof options.workerAdapter.executeSpatialRegister === "function" &&
      typeof options.workerAdapter.executeVascularTerritory === "function"
        ? (options.workerAdapter as P1SpatialWorkerAdapter)
        : undefined,
    getFaultHooks: options?.getFaultHooks,
    resourceBudget: options?.resourceBudget,
  })
  registerBuiltinDistanceOperations(registry, {
    spatialDistanceWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeSpatialDistancePoint === "function" &&
      typeof options.workerAdapter.executeSpatialDistanceSurface === "function"
        ? (options.workerAdapter as SpatialDistanceWorkerAdapter)
        : undefined,
    getFaultHooks: options?.getFaultHooks,
    resourceBudget: options?.resourceBudget,
  })
  registerBuiltinAlgorithmOperations(registry, {
    algorithmGatewayWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeAlgorithmReadRoi === "function" &&
      typeof options.workerAdapter.executeAlgorithmApplyMask === "function"
        ? (options.workerAdapter as AlgorithmGatewayWorkerAdapter)
        : undefined,
    nowMs: options?.nowMs,
    now: options?.now,
    getFaultHooks: options?.getFaultHooks,
    resourceBudget: options?.resourceBudget,
  })
  registerBuiltinAiOperations(registry, {
    aiRuntimeAdapter: options?.aiRuntimeAdapter,
    now: options?.now,
  })
  registerBuiltinExportOperations(registry, {
    exportWorkerAdapter:
      options?.workerAdapter &&
      typeof options.workerAdapter.executeExportNifti === "function" &&
      typeof options.workerAdapter.executeExportSeg === "function" &&
      typeof options.workerAdapter.executeExportMesh === "function"
        ? (options.workerAdapter as ExportWorkerAdapter)
        : undefined,
    getFaultHooks: options?.getFaultHooks,
    resourceBudget: options?.resourceBudget,
    now: options?.now,
  })
  registerBuiltinSceneOperations(registry, {
    getFaultHooks: options?.getFaultHooks,
  })
  registerBuiltinProjectExportOperations(registry, {
    getFaultHooks: options?.getProjectExportFaultHooks,
    now: options?.now,
  })
  registerBuiltinProjectImportOperations(registry, {
    allowedImportRoots: options?.allowedImportRoots,
    getFaultHooks: options?.getProjectImportFaultHooks,
    now: options?.now,
  })
  registerBuiltinWorkspaceBackupOperations(registry, {
    allowedImportRoots: options?.allowedImportRoots,
    allowedRestoreRoots: options?.allowedRestoreRoots,
    getBackupFaultHooks: options?.getWorkspaceBackupFaultHooks,
    getRestoreFaultHooks: options?.getWorkspaceRestoreFaultHooks,
    getActiveWorkspaceScope: options?.getActiveWorkspaceScope,
    now: options?.now,
  })
  return registry
}
