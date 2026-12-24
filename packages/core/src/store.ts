import { createHash, randomUUID } from "node:crypto"
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  type ActorType,
  type AiComputeDevice,
  AiComputeDeviceSchema,
  type AiModelConfig,
  AiModelConfigSchema,
  type AiModelPreset,
  type AiModelPresetPatch,
  AiModelPresetPatchSchema,
  AiModelPresetSchema,
  type AiProviderBackendId,
  AiProviderBackendIdSchema,
  type ApiError,
  type AppliedMigration,
  type ApprovedHeadRecord,
  ApprovedHeadRecordSchema,
  type ArtifactKind,
  ArtifactKindSchema,
  type ArtifactRecord,
  ArtifactRecordSchema,
  type ArtifactRef,
  ArtifactRefSchema,
  type ArtifactRevisionDetailData,
  ArtifactRevisionDetailDataSchema,
  type AssetRef,
  AssetRefSchema,
  DEFAULT_AI_CONFIG_KEY,
  MAX_AI_GPU_CONCURRENCY,
  SafeAiModelEndpointSchema,
  type CommentDeliveryProgress,
  CommentDeliveryProgressSchema,
  type CommentDeliveryReassignOutcome,
  type CommentDeliveryRecord,
  CommentDeliveryRecordSchema,
  type CommentDeliveryStatus,
  CommentDeliveryStatusSchema,
  type CommentDispatchIntent,
  CommentDispatchIntentSchema,
  type CommentEvidenceRef,
  CommentEvidenceRefSchema,
  type CommentGrantRecord,
  CommentGrantRecordSchema,
  CommentGrantStatusSchema,
  type CommentIntent,
  CommentIntentSchema,
  type CommentObservationRef,
  CommentObservationRefSchema,
  type CommentReplyRecord,
  CommentReplyRecordSchema,
  type CommentRoiPolygonConstraint,
  CommentRoiPolygonConstraintSchema,
  type CommentSideEffectSummary,
  CommentSideEffectSummarySchema,
  type CommentStatus,
  CommentStatusSchema,
  type DraftRecord,
  DraftRecordSchema,
  type DraftStatus,
  DraftStatusSchema,
  EXEC_AUTHORIZATION_EFFECT_NOTICE,
  type ExecAuthorizationCard,
  ExecAuthorizationCardSchema,
  type ExecAuthorizationStatus,
  type ExecDecision,
  type ExecEnvironmentLock,
  ExecEnvironmentLockSchema,
  ExecExecutionOutcomeSchema,
  type ExecExecutionReceipt,
  ExecExecutionReceiptSchema,
  type ExecExecutorAvailability,
  type ExecExecutorStatus,
  ExecExecutorStatusSchema,
  type ExecExpectedOutputs,
  ExecExpectedOutputsSchema,
  type ExecInputScope,
  ExecInputScopeSchema,
  type ExecResourceBudget,
  ExecResourceBudgetSchema,
  type ExecWriteIntent,
  type ExportApprovalStatus,
  type ExportBundleRecord,
  ExportBundleRecordSchema,
  type ExportFileEntry,
  ExportFileEntrySchema,
  type ExportFileRole,
  type ExportFormat,
  type MaskBboxXYZHalfOpen,
  MaskBboxXYZHalfOpenSchema,
  type PhysicalBoundsLPS,
  PhysicalBoundsLPSSchema,
  type SpatialAnchor,
  SpatialAnchorSchema,
  type SpatialCommentRecord,
  SpatialCommentRecordSchema,
  type JobProgress,
  JobProgressSchema,
  type JobRecord,
  JobRecordSchema,
  type JobStatus,
  JobStatusSchema,
  type OperationReceipt,
  OperationReceiptSchema,
  type OperationReceiptStatus,
  type ProjectExportBundleRecord,
  ProjectExportBundleRecordSchema,
  type ProjectImportDuplicateStrategy,
  type ProjectImportLocalApprovalStatus,
  type ProjectImportProvenanceHop,
  ProjectImportProvenanceHopSchema,
  type ProjectImportProvenanceRecord,
  ProjectImportProvenanceRecordSchema,
  type ProjectImportSourceReferenceRevision,
  ProjectImportSourceReferenceRevisionSchema,
  type ProjectImportSourceReviewEventRecord,
  ProjectImportSourceReviewEventRecordSchema,
  type ProjectImportSourceReviewRecord,
  ProjectImportSourceReviewRecordSchema,
  PROJECT_PACKAGE_FORMAT_ID,
  type ProjectPackageLicenseProvenance,
  ProjectPackageLicenseProvenanceSchema,
  type ProjectPackageManifest,
  type ProjectPackageRedactionSummary,
  type ProjectPackageSnapshotBoundary,
  type ProjectRecord,
  ProjectRecordSchema,
  type ProjectSummary,
  ProjectSummarySchema,
  type ObservationBudgetCounters,
  type ObservationBudgetExceededDetails,
  type ObservationBudgetRemaining,
  type ObservationRunAccounting,
  ObservationRunAccountingSchema,
  type Provenance,
  ProvenanceSchema,
  type RegularGrid,
  type ResearchRunArchiveCostSummary,
  ResearchRunArchiveCostSummarySchema,
  type ResearchRunArchiveStepRecord,
  ResearchRunArchiveStepRecordSchema,
  type ResearchRunArchivedOutputArtifact,
  ResearchRunArchivedOutputArtifactSchema,
  type ResearchRunBudget,
  ResearchRunBudgetSchema,
  type ResearchRunBudgetUsage,
  ResearchRunBudgetUsageSchema,
  type ResearchRunCompleteStatus,
  type ResearchRunEventKind,
  type ResearchRunEventRecord,
  ResearchRunEventRecordSchema,
  type ResearchRunEvidenceAnomaly,
  ResearchRunEvidenceAnomalySchema,
  type ResearchRunInputRevision,
  ResearchRunInputRevisionSchema,
  type ResearchRunLinkedJob,
  ResearchRunLinkedJobSchema,
  type ResearchRunManifestPayload,
  ResearchRunManifestPayloadSchema,
  type ResearchRunObservationEvidence,
  ResearchRunObservationEvidenceSchema,
  type ResearchRunObservationLedger,
  type ResearchRunObservationLedgerEntry,
  ResearchRunObservationLedgerSchema,
  type ResearchRunObservationRef,
  ResearchRunObservationRefSchema,
  type ResearchRunPinnedAsset,
  ResearchRunPinnedAssetSchema,
  type ResearchRunPreservedOutputs,
  ResearchRunPreservedOutputsSchema,
  type ResearchRunRecord,
  ResearchRunRecordSchema,
  type ResearchRunReviewSummary,
  ResearchRunReviewSummarySchema,
  type ResearchRunSnapshotData,
  ResearchRunSnapshotDataSchema,
  type ResearchRunStatus,
  type ResearchRunStepStatus,
  type ResearchRunToolAuthorization,
  ResearchRunToolAuthorizationSchema,
  type ResearchRunVerdictSnapshot,
  ResearchRunVerdictSnapshotSchema,
  type RunArchiveEvidenceOverride,
  type ReviewApprovalHistoryEntry,
  ReviewApprovalHistoryEntrySchema,
  type ReviewDiffSummary,
  type ReviewEventRecord,
  ReviewEventRecordSchema,
  type ReviewMode,
  ReviewModeSchema,
  type ReviewPolicy,
  ReviewPolicySchema,
  type ReviewRequestRecord,
  ReviewRequestRecordSchema,
  type ReviewSegmentDiffEntry,
  type ReviewStatus,
  ReviewStatusSchema,
  type RevisionAssetBinding,
  type RevisionRecord,
  RevisionRecordSchema,
  SCHEMA_VERSION,
  SafePublicTextSchema,
  type ServiceRecoverySummary,
  ServiceRecoverySummarySchema,
  type SpatialReference,
  SpatialReferenceSchema,
  type SqliteConfigSnapshot,
  type StoreGcReport,
  StoreGcReportSchema,
  type StoreVerifyIssue,
  type StoreVerifyReport,
  StoreVerifyReportSchema,
  type ValidationReport,
  ValidationReportSchema,
  type VerificationEvidenceBundle,
  VerificationEvidenceBundleSchema,
  type VolumePayload,
  VolumePayloadSchema,
  WORKSPACE_BACKUP_FORMAT_ID,
  WORKSPACE_BACKUP_MIN_COMPATIBLE_SCHEMA_VERSION,
  WORKSPACE_SCOPE_SENTINEL,
  type WorkspaceBackupExcludedTransientState,
  type WorkspaceBackupInventorySummary,
  WorkspaceBackupInventorySummarySchema,
  type WorkspaceBackupManifest,
  type WorkspaceBackupRecord,
  WorkspaceBackupRecordSchema,
  type WorkspaceEvent,
  WorkspaceEventSchema,
  type WorkspaceInfo,
  WorkspaceInfoSchema,
  type ProjectCaseOrigin,
  type ProjectCaseOriginError,
  ProjectCaseOriginSchema,
  type ProjectCaseSetupStatus,
  type ResumeDraftStatus,
  type SceneViewportState,
  SceneViewportStateSchema,
  type WorkspaceResumeRecord,
  WorkspaceResumeRecordSchema,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import {
  SpatialValidationError,
  describeVolumeArray,
  validateRegularGrid,
} from "@medical-spatial/spatial"
import {
  canonicalJsonStringify,
  sha256Bytes,
  sha256CanonicalJson,
} from "./canonical.js"
import { CoreStoreError, isErrnoException } from "./errors.js"
import { forceRemoveTreeSync } from "./exec-isolated-adapter.js"
import {
  CURRENT_STORE_SCHEMA_VERSION,
  assertExistingDbVersionSupported,
  configureSqlitePragmas,
  runForwardMigrations,
} from "./migrations.js"
import {
  WORKSPACE_LAYOUT,
  type WorkspacePaths,
  assertSafeSegment,
  assetDiskPath,
  assetIdFromSha256,
  assetRelativeRef,
  ensureWorkspaceLayout,
  resolveContainedPath,
  resolveExistingWorkspaceDbPath,
  stagingDirPath,
} from "./paths.js"
import {
  hashFileStreamingSync,
  isUploadSessionExpired,
  readUploadSessionRecord,
} from "./uploads.js"

export const CORE_ENGINE_VERSION = "0.1.0" as const
const MEDIA_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i
const SHA256_RE = /^[0-9a-f]{64}$/
const DERIVED_OBS_ASSET_ID_RE = /^obs-([0-9a-f]{12})-([0-9a-f]{64})$/
const EXPORT_ASSET_ID_RE = /^exp-([0-9a-f]{12})-([0-9a-f]{64})$/
const ACTIVE_JOB_STATUSES: readonly JobStatus[] = [
  "queued",
  "running",
  "validating",
  "cancelling",
]

export interface StoreFaultHooks {
  failAfterStage?: boolean
  failAfterRename?: boolean
  failAfterCommit?: boolean
  simulateEnospc?: boolean
  onBeforeCommitTransaction?: () => void
}

export interface OpenWorkspaceStoreOptions {
  workspaceDir: string
  workspaceId?: string
  targetSchemaVersion?: number
  now?: () => string
}

export interface PutVolumeInput {
  projectId: string
  artifactId?: string
  name: string
  actorId: string
  idempotencyKey: string
  grid: RegularGrid
  bytes: Uint8Array
  mediaType?: string
  expectedSha256?: string
  expectedByteLength?: number
  parentRevision?: number | null
  expectedLatestRevision?: number
  restoredFrom?: ArtifactRef | null
  sources?: ArtifactRef[]
  rescaleSlope?: number
  rescaleIntercept?: number
  intensityUnit?: string
  metadata?: Record<string, unknown>
  operationVersion?: string
}

export interface PutArtifactInput {
  projectId: string
  artifactId?: string
  kind: ArtifactKind
  name: string
  actorId: string
  idempotencyKey: string
  operationName: string
  operationVersion?: string
  bytes: Uint8Array
  mediaType: string
  assetRole?: string
  expectedSha256?: string
  expectedByteLength?: number
  parentRevision?: number | null
  expectedLatestRevision?: number
  restoredFrom?: ArtifactRef | null
  sources?: ArtifactRef[]
  spatial?: SpatialReference
  payload: Record<string, unknown>
  inputHashOverride?: string
  buildResult?: (published: {
    readonly artifactRef: ArtifactRef
    readonly asset: AssetRef
    readonly contentSha256: string
    readonly committedAt: string
  }) => Record<string, unknown>
}

export interface PutRevisionResult {
  receipt: OperationReceipt
  revision: RevisionRecord
  replayed: boolean
}

export interface ReadAssetResult {
  asset: AssetRef
  bytes: Uint8Array
}

export interface ReadAssetRangeResult {
  asset: AssetRef
  bytes: Uint8Array
  start: number
  end: number
  totalByteLength: number
}

export interface StagedCasFileInput {
  readonly key: string
  readonly sourcePath: string
  readonly expectedSha256: string
  readonly expectedByteLength: number
  readonly mediaType: string
  readonly role: string
  /** If true, sourcePath is already inside staging/<stagingOpId>/ and can be renamed directly into CAS. */
  readonly moveSource?: boolean
}

export interface StagedMultiArtifactEntry {
  readonly key: string
  readonly artifactId?: string
  readonly kind: ArtifactKind
  readonly name: string
  readonly spatial?: SpatialReference
  readonly parentRevisionOverride?: number | null
  readonly sourceKeys?: readonly string[]
  readonly externalSources?: readonly ArtifactRef[]
  readonly assetKeys: readonly string[]
  readonly existingAssets?: readonly {
    readonly role: string
    readonly asset: AssetRef
  }[]
  readonly buildPayload: (ctx: {
    readonly refsByKey: Readonly<Record<string, ArtifactRef>>
    readonly assetsByKey: Readonly<Record<string, AssetRef>>
  }) => Record<string, unknown>
}

export interface StagedDraftAdvanceSpec {
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly artifactKey: string
}

export interface StagedDraftCreateSpec {
  readonly artifactKey: string
  readonly draftId?: string
}

export interface CompleteJobWithStagedArtifactsInput {
  readonly jobId: string
  readonly actorId: string
  readonly stagingOpId: string
  readonly files: readonly StagedCasFileInput[]
  readonly artifacts: readonly StagedMultiArtifactEntry[]
  readonly primaryArtifactKey: string
  readonly expectedLatestRevision?: number
  readonly expectedRevisionArtifactKey?: string
  readonly draftAdvance?: StagedDraftAdvanceSpec
  readonly draftCreate?: StagedDraftCreateSpec
  readonly assertPublishAuthorized?: () => void
  readonly faults?: StoreFaultHooks
  readonly buildResult: (published: {
    readonly refsByKey: Readonly<Record<string, ArtifactRef>>
    readonly revisionsByKey: Readonly<Record<string, RevisionRecord>>
    readonly assetsByKey: Readonly<Record<string, AssetRef>>
    readonly draft: DraftRecord | null
  }) => Record<string, unknown>
}

export interface GcOptions {
  dryRun?: boolean
  stagingMaxAgeMs?: number
}

export interface RegisterJobInput {
  jobId?: string
  projectId: string
  operationName: string
  status?: JobStatus
  stagingOpId?: string | null
  pinnedAssetIds?: string[]
  input?: Record<string, unknown> | null
}

export interface PinBackupAssetInput {
  pinId?: string
  backupId: string
  assetId: string
  expiresAt?: string | null
}

export interface EnqueueOperationJobInput {
  jobId?: string
  projectId: string | null
  actorId: string
  operationId: string
  operationVersion: string
  idempotencyKey?: string | null
  inputHash?: string | null
  stagingOpId?: string | null
  pinnedAssetIds?: string[]
  input?: Record<string, unknown> | null
  expectedLatestRevision?: number
  targetArtifactId?: string
  beforeEnqueue?: () => void
}

export interface UpsertAiModelConfigInput {
  readonly configKey?: string
  readonly defaultModelId?: string
  readonly backend?: AiProviderBackendId
  readonly device?: AiComputeDevice
  readonly gpuConcurrencyLimit?: number
  readonly autoReconstruct3d?: boolean
  readonly modelEndpoint?: string
  readonly modelPresets?: Readonly<Record<string, AiModelPresetPatch | null>>
  readonly backendLabels?: Readonly<Record<string, string | null>>
  readonly updatedBy?: string | null
}

export interface CompleteJobWithStagedArtifactInput {
  jobId: string
  actorId: string
  stagingOpId: string
  stagedFileName: string
  expectedSha256: string
  expectedByteLength: number
  expectedLatestRevision?: number
  assertPublishAuthorized?: () => void
  faults?: StoreFaultHooks
  artifactId?: string
  kind: ArtifactKind
  name: string
  mediaType: string
  assetRole?: string
  payload: Record<string, unknown>
  buildResult: (published: {
    artifactRef: ArtifactRef
    asset: AssetRef
    revision: RevisionRecord
  }) => Record<string, unknown>
}

export interface CompleteJobDraftNoOpCasSpec {
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly commentGrantId?: string | null
}

export interface CompleteJobResultInput {
  jobId: string
  actorId: string
  result: Record<string, unknown>
  assertPublishAuthorized?: () => void
  draftNoOpCas?: CompleteJobDraftNoOpCasSpec
  expectedLatestRevision?: number
}

export interface StagedExportFileInput {
  readonly fileName: string
  readonly role: ExportFileRole
  readonly expectedSha256: string
  readonly expectedByteLength: number
  readonly mediaType: string
  readonly segmentId?: string
  readonly segmentNumber?: number
}

export interface CompleteJobWithStagedExportInput {
  readonly jobId: string
  readonly actorId: string
  readonly stagingOpId: string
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
  readonly assertPublishAuthorized?: () => void
  readonly faults?: StoreFaultHooks
  readonly buildResult: (published: {
    readonly exportRecord: ExportBundleRecord
    readonly files: readonly ExportFileEntry[]
    readonly manifestAsset: AssetRef
    readonly exportedAt: string
  }) => Record<string, unknown>
}

export interface CapturedProjectExportSnapshot {
  readonly capturedAt: string
  readonly workspaceId: string
  readonly project: ProjectRecord
  readonly entrySceneRef: ArtifactRef | null
  readonly latestWorkspaceEventSeq: number
  readonly retentionPinPolicy: string
  readonly pinnedAssetIds: readonly string[]
  readonly strippedActiveJobCount: number
  readonly strippedDeliveryGrantCount: number
  readonly artifacts: readonly ArtifactRecord[]
  readonly revisions: readonly RevisionRecord[]
  readonly sourceEdges: readonly {
    readonly artifactId: string
    readonly revision: number
    readonly sourceArtifactId: string
    readonly sourceRevision: number
    readonly relation: string
  }[]
  readonly revisionAssets: readonly {
    readonly artifactId: string
    readonly revision: number
    readonly role: string
    readonly assetId: string
    readonly sha256: string
    readonly mediaType: string
    readonly byteLength: number
  }[]
  readonly approvedHeads: readonly {
    readonly artifactId: string
    readonly approvedRevision: number
    readonly reviewId: string | null
    readonly approvedBy: string
    readonly approvedAt: string
  }[]
  readonly drafts: readonly {
    readonly draft: DraftRecord
    readonly provenanceBlob: Record<string, unknown> | null
    readonly commentId: string | null
  }[]
  readonly reviewRequests: readonly {
    readonly review: ReviewRequestRecord
    readonly detailBlob: Record<string, unknown> | null
  }[]
  readonly reviewEvents: readonly ReviewEventRecord[]
  readonly validationReports: readonly {
    readonly validationId: string
    readonly report: ValidationReport
  }[]
  readonly comments: readonly SpatialCommentRecord[]
  readonly commentReplies: readonly CommentReplyRecord[]
  readonly researchRuns: readonly {
    readonly run: ResearchRunRecord
    readonly derivedFromRunId: string | null
    readonly latestArchiveRef: ArtifactRef | null
  }[]
  readonly researchRunArchives: readonly {
    readonly runId: string
    readonly manifestArtifactId: string
    readonly manifestRevision: number
    readonly fromSequence: number
    readonly toSequence: number
    readonly manifestSha256: string
    readonly archivedBy: string
    readonly reason: string | null
    readonly createdAt: string
  }[]
  readonly researchRunReviews: readonly {
    readonly runId: string
    readonly reviewId: string
  }[]
  readonly retentionPinAssets: readonly {
    readonly runId: string | null
    readonly manifestArtifactId: string
    readonly manifestRevision: number
    readonly assetId: string
    readonly sourceAssetId: string | null
    readonly sha256: string
    readonly mediaType: string
    readonly byteLength: number
    readonly retentionPolicy: string
  }[]
  readonly sourceProvenanceChain?: readonly ProjectImportProvenanceHop[]
}

export interface CommitImportedProjectAssetInput {
  readonly pkgRef: string
  readonly sha256: string
  readonly byteLength: number
  readonly mediaType: string
  readonly stagedDiskPath: string
  readonly sourceAssetIds: readonly string[]
}

export interface CommitImportedProjectArtifactInput {
  readonly pkgRef: string
  readonly localArtifactId: string
  readonly sourceArtifactId: string
  readonly kind: ArtifactKind
  readonly name: string
  readonly latestRevision: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface CommitImportedProjectRevisionInput {
  readonly pkgRef: string
  readonly localArtifactId: string
  readonly revision: number
  readonly kind: ArtifactKind
  readonly name: string
  readonly parentRevision: number | null
  readonly restoredFrom: ArtifactRef | null
  readonly spatial?: SpatialReference
  readonly provenance: Provenance
  readonly payload: Record<string, unknown>
  readonly contentSha256: string
  readonly createdAt: string
  readonly assetBindings: readonly {
    readonly role: string
    readonly assetPkgRef: string
    readonly mediaType: string
  }[]
  readonly sourceEdges: readonly {
    readonly sourceArtifactId: string
    readonly sourceRevision: number
    readonly relation: string
  }[]
}

export interface CommitImportedProjectCommentInput {
  readonly localCommentId: string
  readonly volume: ArtifactRef
  readonly target: ArtifactRef | null
  readonly segmentIds: readonly string[]
  readonly frameId: string
  readonly anchorKind: "point" | "sliceROI"
  readonly anchor: Record<string, unknown>
  readonly observation: Record<string, unknown> | null
  readonly observationImageAssetPkgRef: string | null
  readonly message: string
  readonly authorId: string
  readonly intent: CommentIntent
  readonly status: CommentStatus
  readonly resolvedBy: string | null
  readonly resolvedAt: string | null
  readonly resolutionNote: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface CommitImportedProjectCommentReplyInput {
  readonly localReplyId: string
  readonly localCommentId: string
  readonly authorId: string
  readonly message: string
  readonly observationIds: readonly string[]
  readonly evidenceRefs: readonly Record<string, unknown>[]
  readonly evidenceAssetPkgRefs: readonly string[]
  readonly candidate: ArtifactRef | null
  readonly noChangeNeeded: boolean
  readonly createdAt: string
}

export interface CommitImportedProjectArchivedRunInput {
  readonly localRunId: string
  readonly title: string
  readonly question: string | null
  readonly initiatorActorId: string
  readonly initiatorActorType: ActorType
  readonly archivedStatus:
    | "completed"
    | "completed_no_changes"
    | "partial_failure"
    | "cancelled"
    | "failed"
  readonly terminalReason: string | null
  readonly localDerivedFromRunId: string | null
  readonly localCommentId: string | null
  readonly inputRevisions: readonly ResearchRunInputRevision[]
  readonly latestArchiveRef: ArtifactRef
  readonly archives: readonly {
    readonly manifestArtifactId: string
    readonly manifestRevision: number
    readonly fromSequence: number
    readonly toSequence: number
    readonly manifestSha256: string
    readonly archivedBy: string
    readonly reason: string | null
    readonly createdAt: string
    readonly pinnedAssetPkgRefs: readonly string[]
  }[]
  readonly createdAt: string
  readonly updatedAt: string
  readonly completedAt: string | null
}

export interface CommitImportedProjectInput {
  readonly localProjectId: string
  readonly projectName: string
  readonly actorId: string
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly operationVersion: string
  readonly duplicateStrategy: ProjectImportDuplicateStrategy
  readonly allowedProjectIds?: readonly string[]
  readonly sourceWorkspaceId: string
  readonly sourceProjectId: string
  readonly sourceSnapshotId: string
  readonly manifestDigestSha256: string
  readonly archiveSha256: string
  readonly format: typeof PROJECT_PACKAGE_FORMAT_ID
  readonly formatVersion: string
  readonly exportedAt: string
  readonly exportedBy: string
  readonly importedAt: string
  readonly entrySceneRef: ArtifactRef | null
  readonly sourceProvenanceChain: readonly ProjectImportProvenanceHop[]
  readonly pkgRefToLocalId: Readonly<Record<string, string>>
  readonly sourceReferenceRevisions: readonly ProjectImportSourceReferenceRevision[]
  readonly sourceReviews: readonly ProjectImportSourceReviewRecord[]
  readonly sourceReviewEvents: readonly ProjectImportSourceReviewEventRecord[]
  readonly licensesAndProvenance: readonly ProjectPackageLicenseProvenance[]
  readonly nonClinicalNotice: string
  readonly assets: readonly CommitImportedProjectAssetInput[]
  readonly artifacts: readonly CommitImportedProjectArtifactInput[]
  readonly revisions: readonly CommitImportedProjectRevisionInput[]
  readonly comments: readonly CommitImportedProjectCommentInput[]
  readonly commentReplies: readonly CommitImportedProjectCommentReplyInput[]
  readonly archivedRuns: readonly CommitImportedProjectArchivedRunInput[]
  readonly finalizePayloads: (params: {
    readonly localAssetIdByPkgRef: ReadonlyMap<string, string>
    readonly localAssetIdBySourceAssetId: ReadonlyMap<string, string>
  }) => {
    readonly revisions: readonly CommitImportedProjectRevisionInput[]
    readonly comments: readonly CommitImportedProjectCommentInput[]
    readonly commentReplies: readonly CommitImportedProjectCommentReplyInput[]
    readonly pkgRefToLocalId: Readonly<Record<string, string>>
  }
  readonly buildOutput: (committed: {
    readonly project: ProjectRecord
    readonly importedAt: string
    readonly nameConflict: boolean
    readonly conflictingProjectIds: readonly string[]
    readonly warnings: readonly string[]
    readonly pkgRefToLocalId: Readonly<Record<string, string>>
    readonly localAssetIdByPkgRef: ReadonlyMap<string, string>
  }) => Record<string, unknown>
  readonly faults?: {
    readonly failBeforeDbCommit?: boolean
    readonly failAfterProjectInsert?: boolean
    readonly storeFaults?: StoreFaultHooks
  }
}

export interface CommitImportedProjectResult {
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface CompleteJobWithStagedProjectExportInput {
  readonly jobId: string
  readonly actorId: string
  readonly stagingOpId: string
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
  readonly assertPublishAuthorized?: () => void
  readonly faults?: StoreFaultHooks
  readonly buildResult: (published: {
    readonly exportRecord: ProjectExportBundleRecord
    readonly packageAsset: AssetRef
    readonly manifestAsset: AssetRef
    readonly exportedAt: string
  }) => Record<string, unknown>
}

export interface CapturedWorkspaceBackupAsset {
  readonly assetId: string
  readonly sourceAssetIds: readonly string[]
  readonly sha256: string
  readonly byteLength: number
  readonly mediaType: string
  readonly archivePath: string
  readonly diskPath: string
}

export interface CapturedWorkspaceBackupSnapshot {
  readonly capturedAt: string
  readonly workspaceId: string
  readonly backupId: string
  readonly sqliteSchemaVersion: number
  readonly minCompatibleSchemaVersion: number
  readonly stagedSnapshotPath: string
  readonly sqliteSnapshotSha256: string
  readonly sqliteSnapshotBytes: number
  readonly assets: readonly CapturedWorkspaceBackupAsset[]
  readonly pinnedAssetIds: readonly string[]
  readonly retentionPinPolicy: string
  readonly inventorySummary: WorkspaceBackupInventorySummary
}

export interface CommitStagedWorkspaceBackupInput {
  readonly actorId: string
  readonly operationName: string
  readonly operationVersion: string
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly stagingOpId: string
  readonly backupId: string
  readonly formatVersion: string
  readonly sqliteSchemaVersion: number
  readonly minCompatibleSchemaVersion: number
  readonly nonClinicalNotice: string
  readonly packageFileName: string
  readonly packageExpectedSha256: string
  readonly packageExpectedByteLength: number
  readonly packageMediaType: string
  readonly manifestFileName: string
  readonly manifestExpectedSha256: string
  readonly manifestExpectedByteLength: number
  readonly sqliteSnapshotSha256: string
  readonly sqliteSnapshotBytes: number
  readonly manifestDigestSha256: string
  readonly inventorySummary: WorkspaceBackupInventorySummary
  readonly excludedTransientState: WorkspaceBackupExcludedTransientState
  readonly manifest: WorkspaceBackupManifest
  readonly assertPublishAuthorized?: () => void
  readonly faults?: StoreFaultHooks
  readonly buildResult: (published: {
    readonly backupRecord: WorkspaceBackupRecord
    readonly packageAsset: AssetRef
    readonly manifestAsset: AssetRef
    readonly createdAt: string
  }) => Record<string, unknown>
}

export interface CommitStagedWorkspaceBackupResult {
  readonly backupRecord: WorkspaceBackupRecord
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

interface RawJobRow {
  job_id: string
  workspace_id: string
  scope_key?: string | null
  project_id: string | null
  operation_name: string
  status: string
  staging_op_id: string | null
  pinned_assets_json: string
  input_json: string | null
  result_json: string | null
  error_json: string | null
  created_at: string
  updated_at: string
  actor_id?: string | null
  operation_version?: string | null
  idempotency_key?: string | null
  input_hash?: string | null
  progress_json?: string | null
  operation_id?: string | null
  receipt_json?: string | null
  completed_at?: string | null
}

interface RawAiModelConfigRow {
  workspace_id: string
  config_key: string
  default_model_id: string
  backend: string
  device: string
  gpu_concurrency_limit: number
  auto_reconstruct_3d: number
  model_endpoint: string
  model_presets_json: string
  backend_labels_json: string
  updated_by: string | null
  updated_at: string
}

interface RawOperationRow {
  operation_id: string
  workspace_id: string
  scope_key?: string | null
  project_id: string | null
  actor_id: string
  operation_name: string
  operation_version: string
  idempotency_key: string
  input_hash: string
  status: "succeeded" | "failed"
  artifact_id: string | null
  artifact_revision: number | null
  result_json: string | null
  error_json: string | null
  created_at: string
  completed_at: string
}

export interface ListProjectsPageOptions {
  allowedProjectIds?: readonly string[]
  limit?: number
  cursor?: string
}

export interface ListProjectsPageResult {
  items: ProjectSummary[]
  totalCount: number
  nextCursor: string | null
}

export interface ListArtifactsPageOptions {
  projectId?: string
  allowedProjectIds?: readonly string[]
  kind?: ArtifactKind
  limit?: number
  cursor?: string
}

export interface ListArtifactsPageResult {
  items: ArtifactRecord[]
  totalCount: number
  nextCursor: string | null
}

export interface CreateProjectIdempotentInput {
  projectId?: string
  name: string
  actorId: string
  idempotencyKey: string
  inputHash: string
  operationVersion?: string
}

export interface CreateProjectIdempotentResult {
  project: ProjectRecord
  receipt: OperationReceipt
  replayed: boolean
}

export interface UpsertProjectCaseOriginInput {
  readonly projectId: string
  readonly caseId: string
  readonly caseVersion: string
  readonly manifestSha256: string
  readonly creationRequestKey: string
  readonly setupStatus: ProjectCaseSetupStatus
  readonly ctImportIdempotencyKey?: string | null
  readonly segImportIdempotencyKey?: string | null
  readonly sceneInitIdempotencyKey?: string | null
  readonly studyRef?: ArtifactRef | null
  readonly volumeRef?: ArtifactRef | null
  readonly segmentationRef?: ArtifactRef | null
  readonly sceneRef?: ArtifactRef | null
  readonly segmentNumberMap?: Readonly<Record<string, string>>
  readonly lastError?: ProjectCaseOriginError | null
}

export interface UpsertWorkspaceResumeRecordInput {
  readonly actorId: string
  readonly projectId: string
  readonly volumeRef: ArtifactRef
  readonly segmentationRef?: ArtifactRef | null
  readonly draftId?: string | null
  readonly draftHeadRevision?: number | null
  readonly activeModuleId?: string | null
  readonly viewportState?: SceneViewportState | null
  readonly linkedMeshRefs?: readonly ArtifactRef[]
  readonly linkedMeasurementRefs?: readonly ArtifactRef[]
}

export interface ListWorkspaceResumeRecordsOptions {
  readonly actorId: string
  readonly allowedProjectIds?: readonly string[]
  readonly projectId?: string
  readonly limit?: number
}

export interface CreateDraftInput {
  readonly projectId: string
  readonly base: ArtifactRef
  readonly draftId?: string
  readonly adoptedFromReviewId?: string
  readonly adoptedSegmentIds?: readonly string[]
  readonly adoptionNote?: string
  readonly commentGrantId?: string
  readonly commentId?: string
  readonly actorId: string
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly operationVersion?: string
}

export interface CreateDraftResult {
  readonly draft: DraftRecord
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface CompanionAnnotationSpec {
  readonly artifactId?: string
  readonly name: string
  readonly spatial?: SpatialReference
  readonly assetKey?: string
  readonly relation?: string
  readonly sources?: readonly {
    readonly ref: ArtifactRef
    readonly relation: string
  }[]
  readonly buildPayload: (ctx: {
    readonly annotationRef: ArtifactRef
    readonly resultingRevision: ArtifactRef
    readonly assetsByKey: Readonly<Record<string, AssetRef>>
    readonly committedAt: string
  }) => Record<string, unknown>
}

export interface CommitDraftRevisionInput {
  readonly projectId: string
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly actorId: string
  readonly operationName: string
  readonly operationVersion: string
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly stagingOpId: string
  readonly stagedFiles: readonly StagedCasFileInput[]
  readonly inheritedAssetBindings: readonly {
    readonly role: string
    readonly assetId: string
    readonly mediaType: string
  }[]
  readonly sources: readonly {
    readonly ref: ArtifactRef
    readonly relation: string
  }[]
  readonly spatial?: SpatialReference
  readonly artifactName: string
  readonly restoredFrom?: ArtifactRef | null
  readonly eventType?: string
  readonly companionAnnotation?: CompanionAnnotationSpec
  readonly buildRevisionPayloadAndOutput: (ctx: {
    readonly resultingRevision: ArtifactRef
    readonly assetsByKey: Readonly<Record<string, AssetRef>>
    readonly committedAt: string
    readonly companionAnnotationRef: ArtifactRef | null
  }) => {
    readonly payload: Record<string, unknown>
    readonly output: Record<string, unknown>
    readonly eventPayload: Record<string, unknown>
  }
}

export interface CommitDraftRevisionResult {
  readonly draft: DraftRecord
  readonly revision: RevisionRecord
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface RecordDraftNoOpReceiptInput {
  readonly projectId: string
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly actorId: string
  readonly operationName: string
  readonly operationVersion: string
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly eventType?: string
  readonly buildOutput: (committedAt: string) => {
    readonly output: Record<string, unknown>
    readonly eventPayload: Record<string, unknown>
  }
}

export interface RecordDraftNoOpReceiptResult {
  readonly draft: DraftRecord
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface SubmitReviewRequestInput {
  readonly projectId: string
  readonly draftId: string
  readonly expectedCandidate: ArtifactRef
  readonly validationId: string
  readonly contentHash: string
  readonly expectedContentHash?: string
  readonly comparisonBaseline: ArtifactRef
  readonly summary: ReviewDiffSummary
  readonly perSegmentDiffs: readonly ReviewSegmentDiffEntry[]
  readonly verificationEvidence?: VerificationEvidenceBundle
  readonly reviewId?: string
  readonly note?: string
  readonly actorId: string
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly operationVersion?: string
  readonly createAsIsDraft?: {
    readonly base: ArtifactRef
  }
}

export interface SubmitReviewRequestResult {
  readonly draft: DraftRecord
  readonly review: ReviewRequestRecord
  readonly currentApprovedHead: ArtifactRef | null
  readonly isBaselineStale: boolean
  readonly events: ReviewEventRecord[]
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

interface RawReviewRequestRow {
  review_id: string
  workspace_id: string
  project_id: string
  draft_id: string
  artifact_id: string
  base_revision: number
  base_approved_revision: number | null
  candidate_revision: number
  content_hash: string
  validation_id: string
  status: string
  created_at: string
  updated_at: string
}

interface RawReviewEventRow {
  event_id: string
  review_id: string
  actor_id: string
  decision: string
  reason: string | null
  validation_id: string | null
  created_at: string
}

interface StoredReviewDetailBlob {
  readonly comparisonBaseline: ArtifactRef
  readonly validationReport: ValidationReport
  readonly submittedBy: string
  readonly summary: ReviewDiffSummary
  readonly perSegmentDiffs: ReviewSegmentDiffEntry[]
  readonly note?: string
  readonly decidedBy?: string
  readonly decidedAt?: string
  readonly decisionReason?: string | null
  readonly selfReviewed?: boolean
  readonly policyVersion?: number
  readonly reviewMode?: ReviewMode
  readonly adoptedFromReviewId?: string
  readonly adoptedFromCandidate?: ArtifactRef
  readonly adoptedSegmentIds?: string[]
  readonly verificationEvidence?: VerificationEvidenceBundle
}

export interface StoredVerificationBundleRecord {
  readonly workspaceId: string
  readonly projectId: string
  readonly verificationId: string
  readonly bundleId?: string
  readonly draftId?: string
  readonly evidence: VerificationEvidenceBundle
  readonly createdAt: string
}

interface StoredDraftProvenanceBlob {
  readonly adoptedFromReviewId: string
  readonly adoptedFromCandidate: ArtifactRef
  readonly adoptedSegmentIds?: string[]
  readonly adoptionNote?: string
}

export interface SetReviewPolicyInput {
  readonly projectId: string
  readonly mode: ReviewMode
  readonly actorId: string
  readonly actorType?: ActorType
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly operationVersion?: string
}

export interface SetReviewPolicyResult {
  readonly policy: ReviewPolicy
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ApproveReviewRequestInput {
  readonly projectId: string
  readonly reviewId: string
  readonly expectedCandidate: ArtifactRef
  readonly expectedBaseApproved: ArtifactRef | null
  readonly expectedContentHash: string
  readonly liveContentHash: string
  readonly validationId: string
  readonly explicitSelfReview: boolean
  readonly reason?: string
  readonly actorId: string
  readonly actorType?: ActorType
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly operationVersion?: string
}

export interface ApproveReviewRequestResult {
  readonly review: ReviewRequestRecord
  readonly previousApprovedHead: ArtifactRef | null
  readonly approvedHead: ArtifactRef
  readonly events: ReviewEventRecord[]
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface RejectReviewRequestInput {
  readonly projectId: string
  readonly reviewId: string
  readonly reason: string
  readonly expectedCandidate?: ArtifactRef
  readonly expectedContentHash?: string
  readonly actorId: string
  readonly actorType?: ActorType
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly operationVersion?: string
}

export interface RejectReviewRequestResult {
  readonly review: ReviewRequestRecord
  readonly currentApprovedHead: ArtifactRef | null
  readonly events: ReviewEventRecord[]
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface AdoptReviewToDraftInput {
  readonly projectId: string
  readonly reviewId: string
  readonly base?: ArtifactRef
  readonly draftId?: string
  readonly adoptedSegmentIds?: readonly string[]
  readonly note?: string
  readonly actorId: string
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly operationVersion?: string
}

export interface AdoptReviewToDraftResult {
  readonly draft: DraftRecord
  readonly sourceReviewId: string
  readonly sourceCandidate: ArtifactRef
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

interface RawDraftRow {
  draft_id: string
  workspace_id: string
  project_id: string
  artifact_id: string
  base_revision: number
  base_approved_revision: number | null
  head_revision: number
  author_id: string
  status: string
  created_at: string
  updated_at: string
  comment_grant_id?: string | null
  comment_id?: string | null
}

interface RawCommentRow {
  comment_id: string
  workspace_id: string
  project_id: string
  volume_artifact_id: string
  volume_revision: number
  target_artifact_id: string | null
  target_revision: number | null
  segment_ids_json: string
  frame_id: string
  anchor_kind: string
  anchor_json: string
  observation_json: string | null
  message: string
  author_id: string
  intent: string
  status: string
  resolved_by: string | null
  resolved_at: string | null
  resolution_note: string | null
  created_at: string
  updated_at: string
}

interface RawCommentGrantRow {
  grant_id: string
  delivery_id: string
  comment_id: string
  workspace_id: string
  project_id: string
  intent: string
  status: string
  delivery_status: string
  target_session_id: string | null
  claimed_by_session_id?: string | null
  claimed_by_actor_id?: string | null
  claimed_at?: string | null
  claim_operation_id?: string | null
  replied_at?: string | null
  reply_id?: string | null
  linked_review_id?: string | null
  linked_evidence_refs_json?: string | null
  reassigned_count?: number | null
  reassigned_at?: string | null
  reassigned_by?: string | null
  previous_session_ids_json?: string | null
  cancelled_at?: string | null
  cancelled_by?: string | null
  cancel_reason?: string | null
  granted_by: string
  target_artifact_id: string | null
  target_revision: number | null
  base_approved_artifact_id: string | null
  base_approved_revision: number | null
  allowed_segments_json: string
  roi_ijk_json: string | null
  roi_bounds_lps_json: string | null
  roi_polygon_json: string | null
  allowed_operations_json: string
  allow_mask_write: number
  allow_draft_create: number
  allow_submit_review: number
  note: string | null
  created_at: string
  updated_at: string
}

interface RawCommentReplyRow {
  reply_id: string
  comment_id: string
  grant_id: string | null
  delivery_id?: string | null
  session_id?: string | null
  workspace_id: string
  project_id: string
  author_id: string
  message: string
  observation_ids_json: string
  evidence_refs_json?: string | null
  candidate_artifact_id: string | null
  candidate_revision: number | null
  review_id: string | null
  no_change_needed: number
  created_at: string
}

export interface CreateCommentStoreInput {
  readonly projectId: string
  readonly commentId?: string
  readonly volume: ArtifactRef
  readonly target: ArtifactRef | null
  readonly segmentIds: readonly string[]
  readonly frameId: string
  readonly anchor: SpatialAnchor
  readonly observation: CommentObservationRef | null
  readonly message: string
  readonly actorId: string
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly operationVersion?: string
  readonly buildOutput: (
    comment: SpatialCommentRecord,
    sideEffects: CommentSideEffectSummary,
  ) => Record<string, unknown>
}

export interface CreateCommentStoreResult {
  readonly comment: SpatialCommentRecord
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface CreateCommentGrantStoreInput {
  readonly projectId: string
  readonly commentId: string
  readonly grantId?: string
  readonly deliveryId?: string
  readonly intent: CommentDispatchIntent
  readonly targetSessionId: string | null
  readonly target: ArtifactRef | null
  readonly baseApprovedAtGrant: ArtifactRef | null
  readonly allowedSegments: readonly string[]
  readonly roiIjk: MaskBboxXYZHalfOpen | null
  readonly roiBoundsLPS: PhysicalBoundsLPS | null
  readonly roiPolygon: CommentRoiPolygonConstraint | null
  readonly allowedOperations: readonly string[]
  readonly allowMaskWrite: boolean
  readonly allowDraftCreate: boolean
  readonly allowSubmitReview: boolean
  readonly note?: string
  readonly actorId: string
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly operationVersion?: string
  readonly buildOutput: (
    comment: SpatialCommentRecord,
    grant: CommentGrantRecord,
    delivery: CommentDeliveryRecord,
    sideEffects: CommentSideEffectSummary,
  ) => Record<string, unknown>
}

export interface CreateCommentGrantStoreResult {
  readonly comment: SpatialCommentRecord
  readonly grant: CommentGrantRecord
  readonly delivery: CommentDeliveryRecord
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface CreateCommentReplyStoreInput {
  readonly projectId: string
  readonly commentId: string
  readonly replyId?: string
  readonly grantId: string | null
  readonly deliveryId: string | null
  readonly sessionId: string | null
  readonly message: string
  readonly observationIds: readonly string[]
  readonly evidenceRefs: readonly CommentEvidenceRef[]
  readonly candidate: ArtifactRef | null
  readonly reviewId: string | null
  readonly noChangeNeeded: boolean
  readonly actorId: string
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly operationVersion?: string
  readonly buildOutput: (
    reply: CommentReplyRecord,
    delivery: CommentDeliveryRecord | null,
    sideEffects: CommentSideEffectSummary,
  ) => Record<string, unknown>
}

export interface CreateCommentReplyStoreResult {
  readonly reply: CommentReplyRecord
  readonly delivery: CommentDeliveryRecord | null
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ClaimCommentDeliveryStoreInput {
  readonly projectId: string
  readonly deliveryId: string
  readonly sessionId: string
  readonly actorId: string
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly operationVersion?: string
  readonly buildOutput: (params: {
    readonly delivery: CommentDeliveryRecord
    readonly grant: CommentGrantRecord
    readonly comment: SpatialCommentRecord
    readonly alreadyClaimedBySelf: boolean
    readonly claimReceiptOperationId: string
  }) => Record<string, unknown>
}

export interface ClaimCommentDeliveryStoreResult {
  readonly delivery: CommentDeliveryRecord
  readonly grant: CommentGrantRecord
  readonly comment: SpatialCommentRecord
  readonly alreadyClaimedBySelf: boolean
  readonly claimReceiptOperationId: string
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ReassignCommentDeliveryStoreInput {
  readonly projectId: string
  readonly deliveryId: string
  readonly targetSessionId: string | null
  readonly expectedTargetSessionId?: string | null
  readonly reason?: string
  readonly actorId: string
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly operationVersion?: string
  readonly buildOutput: (params: {
    readonly reassigned: boolean
    readonly outcome: CommentDeliveryReassignOutcome
    readonly previousTargetSessionId: string | null
    readonly delivery: CommentDeliveryRecord
    readonly existingProgress: CommentDeliveryProgress | null
    readonly grant: CommentGrantRecord
    readonly comment: SpatialCommentRecord
  }) => Record<string, unknown>
}

export interface ReassignCommentDeliveryStoreResult {
  readonly reassigned: boolean
  readonly outcome: CommentDeliveryReassignOutcome
  readonly previousTargetSessionId: string | null
  readonly delivery: CommentDeliveryRecord
  readonly existingProgress: CommentDeliveryProgress | null
  readonly grant: CommentGrantRecord
  readonly comment: SpatialCommentRecord
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface CancelCommentDeliveryStoreInput {
  readonly projectId: string
  readonly deliveryId: string
  readonly reason?: string
  readonly actorId: string
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly operationVersion?: string
  readonly buildOutput: (params: {
    readonly previousDeliveryStatus: CommentDeliveryStatus
    readonly delivery: CommentDeliveryRecord
    readonly grant: CommentGrantRecord
    readonly comment: SpatialCommentRecord
  }) => Record<string, unknown>
}

export interface CancelCommentDeliveryStoreResult {
  readonly previousDeliveryStatus: CommentDeliveryStatus
  readonly delivery: CommentDeliveryRecord
  readonly grant: CommentGrantRecord
  readonly comment: SpatialCommentRecord
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

export interface ResolveCommentStoreInput {
  readonly projectId: string
  readonly commentId: string
  readonly status: CommentStatus
  readonly resolutionNote?: string
  readonly actorId: string
  readonly idempotencyKey: string
  readonly inputHash: string
  readonly operationVersion?: string
  readonly buildOutput: (
    comment: SpatialCommentRecord,
    sideEffects: CommentSideEffectSummary,
  ) => Record<string, unknown>
}

export interface ResolveCommentStoreResult {
  readonly comment: SpatialCommentRecord
  readonly output: Record<string, unknown>
  readonly receipt: OperationReceipt
  readonly replayed: boolean
}

function encodeKeysetCursor(createdAt: string, id: string): string {
  return Buffer.from(
    JSON.stringify({ v: 1, t: createdAt, id }),
    "utf8",
  ).toString("base64url")
}

function decodeKeysetCursor(cursor: string): { createdAt: string; id: string } {
  if (cursor.length > 512) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Pagination cursor must not exceed 512 characters.",
      { details: { field: "cursor", maxLength: 512 } },
    )
  }
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8")
    const parsed = JSON.parse(raw) as { v?: unknown; t?: unknown; id?: unknown }
    if (
      parsed.v === 1 &&
      typeof parsed.t === "string" &&
      parsed.t.length > 0 &&
      typeof parsed.id === "string" &&
      parsed.id.length > 0
    ) {
      return { createdAt: parsed.t, id: parsed.id }
    }
  } catch {
    // fall through to structured error
  }
  throw new CoreStoreError("INVALID_ARGUMENT", "Invalid pagination cursor.", {
    details: { field: "cursor" },
    suggestions: [
      "Pass the exact opaque nextCursor returned by a previous page, or omit cursor to start from page 1.",
    ],
  })
}

function normalizePageLimit(limit: number | undefined): number {
  const resolved = limit ?? 50
  if (!Number.isInteger(resolved) || resolved < 1 || resolved > 200) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Pagination limit must be an integer between 1 and 200.",
      { details: { field: "limit" } },
    )
  }
  return resolved
}

interface RawRevisionRow {
  artifact_id: string
  revision: number
  workspace_id: string
  project_id: string
  kind: string
  name: string
  parent_revision: number | null
  restored_from_artifact_id?: string | null
  restored_from_revision?: number | null
  spatial_json: string | null
  payload_json: string
  provenance_json: string
  content_sha256: string
  created_at: string
}

function validateMediaType(mediaType: string): string {
  const trimmed = mediaType.trim()
  if (!MEDIA_TYPE_RE.test(trimmed)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "Invalid mediaType: expected RFC-style type/subtype token.",
      { details: { field: "mediaType" } },
    )
  }
  return trimmed
}

function normalizeSha256(value: string, field: string): string {
  const normalized = value.trim().toLowerCase()
  if (!SHA256_RE.test(normalized)) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Invalid ${field}: expected a 64-character lowercase hexadecimal SHA-256 digest.`,
      { details: { field } },
    )
  }
  return normalized
}

function writeFileDurably(filePath: string, bytes: Uint8Array): void {
  const fd = openSync(filePath, "wx")
  try {
    let offset = 0
    while (offset < bytes.byteLength) {
      const written = writeSync(fd, bytes, offset, bytes.byteLength - offset)
      if (written <= 0) {
        throw new Error("Short write to staging file.")
      }
      offset += written
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function streamCopyAndHashSync(
  sourcePath: string,
  destPath: string,
  faults?: StoreFaultHooks,
): { sha256: string; byteLength: number } {
  const CHUNK_SIZE = 1024 * 1024
  const buf = Buffer.allocUnsafe(CHUNK_SIZE)
  const hash = createHash("sha256")
  let byteLength = 0
  let srcFd: number | null = null
  let dstFd: number | null = null

  try {
    srcFd = openSync(sourcePath, "r")
    dstFd = openSync(destPath, "wx")

    if (faults?.simulateEnospc) {
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
        code: "ENOSPC",
      })
    }

    while (true) {
      const nRead = readSync(srcFd, buf, 0, buf.length, null)
      if (nRead <= 0) break
      const slice = buf.subarray(0, nRead)
      hash.update(slice)
      let writtenTotal = 0
      while (writtenTotal < nRead) {
        const written = writeSync(
          dstFd,
          slice,
          writtenTotal,
          nRead - writtenTotal,
        )
        if (written <= 0) {
          throw new Error("Short write during streaming CAS staging.")
        }
        writtenTotal += written
      }
      byteLength += nRead
    }
    fsyncSync(dstFd)
  } finally {
    if (srcFd !== null) {
      try {
        closeSync(srcFd)
      } catch {
        // ignore
      }
    }
    if (dstFd !== null) {
      try {
        closeSync(dstFd)
      } catch {
        // ignore
      }
    }
  }

  return { sha256: hash.digest("hex"), byteLength }
}

function tryRemoveDir(dirPath: string): void {
  try {
    rmSync(dirPath, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
}

function pruneEmptyParentShardDirs(assetsRootDir: string, filePath: string): void {
  try {
    const shard2 = join(filePath, "..")
    if (existsSync(shard2) && readdirSync(shard2).length === 0) {
      rmSync(shard2, { recursive: true, force: true })
      const shard1 = join(shard2, "..")
      if (
        shard1 !== assetsRootDir &&
        existsSync(shard1) &&
        readdirSync(shard1).length === 0
      ) {
        rmSync(shard1, { recursive: true, force: true })
      }
    }
  } catch {
    // best-effort shard directory cleanup
  }
}

export class WorkspaceStore {
  readonly workspaceId: string
  readonly paths: WorkspacePaths
  readonly sqliteConfig: SqliteConfigSnapshot
  readonly appliedMigrations: readonly AppliedMigration[]
  readonly createdAt: string

  private readonly db: DatabaseSync
  private readonly nowFn: () => string
  private readonly schemaUserVersion: number
  private readonly eventListeners = new Set<(event: WorkspaceEvent) => void>()
  private readonly runEventListeners = new Map<
    string,
    Set<(event: ResearchRunEventRecord) => void>
  >()
  private readonly activeInProcessStagingOpIds = new Set<string>()
  private closed = false

  private constructor(params: {
    workspaceId: string
    createdAt: string
    paths: WorkspacePaths
    db: DatabaseSync
    sqliteConfig: SqliteConfigSnapshot
    appliedMigrations: AppliedMigration[]
    schemaUserVersion: number
    nowFn: () => string
  }) {
    this.workspaceId = params.workspaceId
    this.createdAt = params.createdAt
    this.paths = params.paths
    this.db = params.db
    this.sqliteConfig = params.sqliteConfig
    this.appliedMigrations = params.appliedMigrations
    this.schemaUserVersion = params.schemaUserVersion
    this.nowFn = params.nowFn
  }

  static open(options: OpenWorkspaceStoreOptions): WorkspaceStore {
    const nowFn = options.now ?? (() => new Date().toISOString())
    const maxVersion =
      options.targetSchemaVersion ?? CURRENT_STORE_SCHEMA_VERSION

    // Check existing database version read-only BEFORE opening read-write so an
    // unknown future database (e.g. user_version = 99) is left completely untouched.
    const existingDbPath = resolveExistingWorkspaceDbPath(options.workspaceDir)
    assertExistingDbVersionSupported(existingDbPath, CURRENT_STORE_SCHEMA_VERSION)

    const paths = ensureWorkspaceLayout(options.workspaceDir)
    const db = new DatabaseSync(paths.dbPath)

    try {
      const pragmaSnapshot = configureSqlitePragmas(db)
      const migrationResult = runForwardMigrations(db, {
        targetVersion: maxVersion,
        now: nowFn,
      })

      const sqliteConfig: SqliteConfigSnapshot = {
        ...pragmaSnapshot,
        schemaUserVersion: migrationResult.currentVersion,
      }

      const now = nowFn()
      const metaMap = new Map<string, string>()
      const metaRows = db
        .prepare("SELECT key, value FROM workspace_meta")
        .all() as Array<{ key: string; value: string }>
      for (const row of metaRows) {
        metaMap.set(row.key, row.value)
      }

      let workspaceId = metaMap.get("workspace_id")
      let createdAt = metaMap.get("created_at")
      if (!workspaceId) {
        workspaceId = options.workspaceId
          ? assertSafeSegment(options.workspaceId, "workspaceId")
          : `ws-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      }
      if (!createdAt) {
        createdAt = now
      }

      db.exec("BEGIN IMMEDIATE;")
      try {
        const upsertMeta = db.prepare(
          "INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        upsertMeta.run("workspace_id", workspaceId)
        upsertMeta.run("created_at", createdAt)
        upsertMeta.run("sqlite.journal_mode", sqliteConfig.journalMode)
        upsertMeta.run("sqlite.synchronous", sqliteConfig.synchronousMode)
        upsertMeta.run(
          "sqlite.foreign_keys",
          sqliteConfig.foreignKeysEnabled ? "ON" : "OFF",
        )
        upsertMeta.run(
          "sqlite.busy_timeout_ms",
          String(sqliteConfig.busyTimeoutMs),
        )
        upsertMeta.run(
          "sqlite.schema_user_version",
          String(sqliteConfig.schemaUserVersion),
        )
        db.exec("COMMIT;")
      } catch (err) {
        try {
          db.exec("ROLLBACK;")
        } catch {
          // ignore
        }
        throw err
      }

      return new WorkspaceStore({
        workspaceId,
        createdAt,
        paths,
        db,
        sqliteConfig,
        appliedMigrations: migrationResult.allMigrations,
        schemaUserVersion: migrationResult.currentVersion,
        nowFn,
      })
    } catch (err) {
      try {
        db.close()
      } catch {
        // ignore close error on init failure
      }
      throw err
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "WorkspaceStore handle has already been closed.",
      )
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  getWorkspaceInfo(): WorkspaceInfo {
    this.assertOpen()
    return WorkspaceInfoSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      createdAt: this.createdAt,
      sqlite: this.sqliteConfig,
      appliedMigrations: [...this.appliedMigrations],
      layout: WORKSPACE_LAYOUT,
    })
  }

  createProject(input: { projectId?: string; name: string }): ProjectRecord {
    this.assertOpen()
    const projectId = input.projectId
      ? assertSafeSegment(input.projectId, "projectId")
      : `proj-${randomUUID().replaceAll("-", "").slice(0, 12)}`
    if (projectId === WORKSPACE_SCOPE_SENTINEL) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Project identifier "${WORKSPACE_SCOPE_SENTINEL}" is reserved.`,
        { details: { field: "projectId" } },
      )
    }
    const name = input.name.trim()
    if (!name) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Project name must be a non-empty string.",
      )
    }

    const existing = this.getProject(projectId)
    if (existing) {
      throw new CoreStoreError(
        "REVISION_CONFLICT",
        `Project "${projectId}" already exists.`,
        { details: { projectId } },
      )
    }

    const now = this.nowFn()
    this.db.exec("BEGIN IMMEDIATE;")
    try {
      this.db
        .prepare(
          "INSERT INTO projects (project_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
        )
        .run(projectId, name, now, now)
      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      throw err
    }

    return ProjectRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      projectId,
      name,
      caseOrigin: null,
      createdAt: now,
      updatedAt: now,
    })
  }

  ensureProject(projectId: string, name?: string): ProjectRecord {
    this.assertOpen()
    const safeId = assertSafeSegment(projectId, "projectId")
    const existing = this.getProject(safeId)
    if (existing) return existing
    return this.createProject({
      projectId: safeId,
      name: name?.trim() || safeId,
    })
  }

  renameProject(projectId: string, name: string): ProjectRecord {
    this.assertOpen()
    const safeId = assertSafeSegment(projectId, "projectId")
    const trimmed = name.trim()
    const parsedName = SafePublicTextSchema.max(256).safeParse(trimmed)
    if (!parsedName.success) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        parsedName.error.issues[0]?.message ??
          "Project name must be a safe non-empty public string (max 256 chars).",
        { details: { field: "name" } },
      )
    }
    const safeName = parsedName.data
    const existing = this.getProject(safeId)
    if (!existing) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Project "${safeId}" does not exist in workspace "${this.workspaceId}".`,
        { details: { workspaceId: this.workspaceId, projectId: safeId } },
      )
    }
    const now = this.nowFn()
    this.db.exec("BEGIN IMMEDIATE;")
    try {
      this.db
        .prepare("UPDATE projects SET name = ?, updated_at = ? WHERE project_id = ?")
        .run(safeName, now, safeId)
      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      throw err
    }
    return this.getProject(safeId)!
  }

  getProject(projectId: string): ProjectRecord | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        "SELECT project_id, name, created_at, updated_at FROM projects WHERE project_id = ?",
      )
      .get(projectId) as
      | {
          project_id: string
          name: string
          created_at: string
          updated_at: string
        }
      | undefined
    if (!row) return null
    return ProjectRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      projectId: row.project_id,
      name: row.name,
      caseOrigin: this.getProjectCaseOrigin(row.project_id),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })
  }

  listProjects(): ProjectRecord[] {
    this.assertOpen()
    const rows = this.db
      .prepare(
        "SELECT project_id, name, created_at, updated_at FROM projects ORDER BY created_at ASC, project_id ASC",
      )
      .all() as Array<{
      project_id: string
      name: string
      created_at: string
      updated_at: string
    }>
    return rows.map((row) =>
      ProjectRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: this.workspaceId,
        projectId: row.project_id,
        name: row.name,
        caseOrigin: this.getProjectCaseOrigin(row.project_id),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }),
    )
  }

  getProjectEntrySceneRef(projectId: string): ArtifactRef | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        `SELECT artifact_id, latest_revision
         FROM artifacts
         WHERE workspace_id = ?
           AND project_id = ?
           AND kind = 'scene'
           AND latest_revision >= 1
         ORDER BY updated_at DESC, artifact_id ASC
         LIMIT 1`,
      )
      .get(this.workspaceId, projectId) as
      | { artifact_id: string; latest_revision: number }
      | undefined
    return row
      ? ArtifactRefSchema.parse({
          id: row.artifact_id,
          revision: row.latest_revision,
        })
      : null
  }

  listProjectsPage(options?: ListProjectsPageOptions): ListProjectsPageResult {
    this.assertOpen()
    const limit = normalizePageLimit(options?.limit)
    const cursor = options?.cursor ? decodeKeysetCursor(options.cursor) : null

    if (
      options?.allowedProjectIds !== undefined &&
      options.allowedProjectIds.length === 0
    ) {
      return { items: [], totalCount: 0, nextCursor: null }
    }

    const baseClauses: string[] = []
    const baseParams: Array<string | number> = []

    if (options?.allowedProjectIds && options.allowedProjectIds.length > 0) {
      const ph = options.allowedProjectIds.map(() => "?").join(", ")
      baseClauses.push(`p.project_id IN (${ph})`)
      baseParams.push(...options.allowedProjectIds)
    }

    const baseWhereSql =
      baseClauses.length > 0 ? `WHERE ${baseClauses.join(" AND ")}` : ""
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM projects p ${baseWhereSql}`)
      .get(...baseParams) as { cnt?: number } | undefined
    const totalCount = countRow?.cnt ?? 0

    const pageClauses = [...baseClauses]
    const pageParams: Array<string | number> = [...baseParams]
    if (cursor) {
      pageClauses.push(
        "(p.created_at > ? OR (p.created_at = ? AND p.project_id > ?))",
      )
      pageParams.push(cursor.createdAt, cursor.createdAt, cursor.id)
    }
    const pageWhereSql =
      pageClauses.length > 0 ? `WHERE ${pageClauses.join(" AND ")}` : ""

    const rows = this.db
      .prepare(
        `SELECT p.project_id, p.name, p.created_at, p.updated_at,
                (SELECT COUNT(*) FROM artifacts a WHERE a.workspace_id = ? AND a.project_id = p.project_id) AS artifact_count
         FROM projects p
         ${pageWhereSql}
         ORDER BY p.created_at ASC, p.project_id ASC
         LIMIT ?`,
      )
      .all(this.workspaceId, ...pageParams, limit + 1) as Array<{
      project_id: string
      name: string
      created_at: string
      updated_at: string
      artifact_count: number
    }>

    const hasMore = rows.length > limit
    const pageRows = hasMore ? rows.slice(0, limit) : rows
    const items = pageRows.map((row) =>
      ProjectSummarySchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: this.workspaceId,
        projectId: row.project_id,
        name: row.name,
        artifactCount: row.artifact_count,
        entrySceneRef: this.getProjectEntrySceneRef(row.project_id),
        caseOrigin: this.getProjectCaseOrigin(row.project_id),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }),
    )
    const last = pageRows[pageRows.length - 1]
    const nextCursor =
      hasMore && last ? encodeKeysetCursor(last.created_at, last.project_id) : null

    return { items, totalCount, nextCursor }
  }

  createProjectIdempotent(
    input: CreateProjectIdempotentInput,
  ): CreateProjectIdempotentResult {
    this.assertOpen()
    if (this.schemaUserVersion < 4) {
      throw new CoreStoreError(
        "UNSUPPORTED_OPERATION",
        "Workspace-scoped project.create idempotency requires workspace schema version >= 4.",
      )
    }
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
        { details: { field: "idempotencyKey" } },
      )
    }
    const name = input.name.trim()
    if (!name) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Project name must be a non-empty string.",
        { details: { field: "name" } },
      )
    }
    const requestedProjectId = input.projectId
      ? assertSafeSegment(input.projectId, "projectId")
      : undefined
    if (requestedProjectId === WORKSPACE_SCOPE_SENTINEL) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Project identifier "${WORKSPACE_SCOPE_SENTINEL}" is reserved.`,
        { details: { field: "projectId" } },
      )
    }
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()

    let emittedEvent: WorkspaceEvent | null = null
    let result!: CreateProjectIdempotentResult

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: WORKSPACE_SCOPE_SENTINEL,
        actorId,
        operationName: "project.create",
        idempotencyKey,
      })

      if (existingReceipt) {
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "project.create" was already used with different input parameters.`,
            {
              retryable: false,
              details: {
                operationName: "project.create",
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
              suggestions: [
                "Use a new idempotencyKey for a different project creation request, or retry with the exact original input.",
              ],
            },
          )
        }
        const existingProjectId = existingReceipt.project_id
        const existingProject = existingProjectId
          ? this.getProject(existingProjectId)
          : null
        if (!existingProject) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            "Project referenced by stored project.create receipt could not be found.",
            { details: { operationId: existingReceipt.operation_id } },
          )
        }
        this.db.exec("COMMIT;")
        return {
          project: existingProject,
          receipt: this.rowToOperationReceipt(existingReceipt, true),
          replayed: true,
        }
      }

      const projectId =
        requestedProjectId ??
        `proj-${randomUUID().replaceAll("-", "").slice(0, 12)}`

      const existingProjectRow = this.db
        .prepare("SELECT project_id FROM projects WHERE project_id = ?")
        .get(projectId) as { project_id: string } | undefined
      if (existingProjectRow) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Project "${projectId}" already exists in workspace "${this.workspaceId}".`,
          { details: { workspaceId: this.workspaceId, projectId } },
        )
      }

      const now = this.nowFn()
      const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`

      this.db
        .prepare(
          "INSERT INTO projects (project_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
        )
        .run(projectId, name, now, now)

      const project = ProjectRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: this.workspaceId,
        projectId,
        name,
        caseOrigin: null,
        createdAt: now,
        updatedAt: now,
      })

      const outputPayload: Record<string, unknown> = {
        schemaVersion: SCHEMA_VERSION,
        workspaceId: this.workspaceId,
        projectId,
        project,
      }

      this.insertOperationRowInTx({
        operationId,
        scopeKey: WORKSPACE_SCOPE_SENTINEL,
        projectId,
        actorId,
        operationName: "project.create",
        operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        artifactId: null,
        artifactRevision: null,
        resultJson: JSON.stringify(outputPayload),
        createdAt: now,
        completedAt: now,
      })

      emittedEvent = this.insertEventRowInTx({
        projectId,
        eventType: "project.created",
        operationId,
        artifactRef: null,
        actorId,
        payload: {
          projectId,
          name,
        },
        createdAt: now,
      })

      this.db.exec("COMMIT;")

      const receipt = OperationReceiptSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        operationId,
        operationName: "project.create",
        operationVersion,
        workspaceId: this.workspaceId,
        projectId,
        actorId,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: null,
        result: outputPayload,
        error: null,
        replayed: false,
        createdAt: now,
        completedAt: now,
      })

      result = { project, receipt, replayed: false }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "SQLite transaction failed while creating project.",
        { cause: err },
      )
    }

    if (emittedEvent) {
      this.emitEventToListeners(emittedEvent)
    }
    return result
  }

  putVolume(
    input: PutVolumeInput,
    faults?: StoreFaultHooks,
  ): PutRevisionResult {
    this.assertOpen()

    let validGrid: RegularGrid
    let arrayDescriptor
    try {
      validGrid = validateRegularGrid(input.grid)
      arrayDescriptor = describeVolumeArray(validGrid)
    } catch (err) {
      if (err instanceof SpatialValidationError) {
        throw new CoreStoreError(err.code, err.message, {
          retryable: err.retryable,
          details: err.details,
          suggestions: err.suggestions,
          cause: err,
        })
      }
      throw err
    }

    if (input.bytes.byteLength !== arrayDescriptor.byteLength) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Volume payload byteLength ${input.bytes.byteLength} does not match RegularGrid expected byteLength ${arrayDescriptor.byteLength}.`,
        {
          details: {
            actualByteLength: input.bytes.byteLength,
            expectedByteLength: arrayDescriptor.byteLength,
            dimensionsXYZ: validGrid.dimensionsXYZ,
            dtype: validGrid.dtype,
          },
          suggestions: [
            "Ensure raw volume bytes match shapeZYX * dtype byte size in little-endian X-fastest order.",
          ],
        },
      )
    }

    const volumePayload: VolumePayload = VolumePayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "volume",
      grid: validGrid,
      arrayDescriptor,
      ...(input.rescaleSlope !== undefined
        ? { rescaleSlope: input.rescaleSlope }
        : {}),
      ...(input.rescaleIntercept !== undefined
        ? { rescaleIntercept: input.rescaleIntercept }
        : {}),
      ...(input.intensityUnit ? { intensityUnit: input.intensityUnit } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    })

    return this.putArtifact(
      {
        projectId: input.projectId,
        artifactId: input.artifactId,
        kind: "volume",
        name: input.name,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        operationName: "volume.put",
        operationVersion: input.operationVersion ?? "1.0.0",
        bytes: input.bytes,
        mediaType: input.mediaType ?? "application/octet-stream",
        assetRole: "volume-data",
        expectedSha256: input.expectedSha256,
        expectedByteLength:
          input.expectedByteLength ?? arrayDescriptor.byteLength,
        parentRevision: input.parentRevision ?? null,
        expectedLatestRevision: input.expectedLatestRevision,
        restoredFrom: input.restoredFrom ?? null,
        sources: input.sources ?? [],
        spatial: validGrid.spatial,
        payload: volumePayload as Record<string, unknown>,
      },
      faults,
    )
  }

  putArtifact(
    input: PutArtifactInput,
    faults?: StoreFaultHooks,
  ): PutRevisionResult {
    this.assertOpen()

    const projectId = assertSafeSegment(input.projectId, "projectId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const kind = ArtifactKindSchema.parse(input.kind)
    const name = input.name.trim()
    if (!name) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Artifact name must be a non-empty string.",
      )
    }
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
      )
    }
    const operationName = input.operationName.trim()
    if (!operationName) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "operationName must be a non-empty string.",
      )
    }
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()
    const mediaType = validateMediaType(input.mediaType)
    const assetRole = assertSafeSegment(input.assetRole ?? "primary", "assetRole")

    const requestedArtifactId = input.artifactId
      ? assertSafeSegment(input.artifactId, "artifactId")
      : undefined

    const parentRevision = input.parentRevision ?? null
    if (
      parentRevision !== null &&
      (!Number.isInteger(parentRevision) || parentRevision < 1)
    ) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "parentRevision must be a positive integer or null.",
      )
    }

    const restoredFrom = input.restoredFrom
      ? ArtifactRefSchema.parse(input.restoredFrom)
      : null
    const sources = (input.sources ?? []).map((src) =>
      ArtifactRefSchema.parse(src),
    )
    const spatial = input.spatial
      ? SpatialReferenceSchema.parse(input.spatial)
      : undefined

    const expectedSha256 =
      input.expectedSha256 !== undefined
        ? normalizeSha256(input.expectedSha256, "expectedSha256")
        : undefined
    const expectedByteLength = input.expectedByteLength
    if (
      expectedByteLength !== undefined &&
      (!Number.isInteger(expectedByteLength) || expectedByteLength < 0)
    ) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "expectedByteLength must be a non-negative integer.",
      )
    }

    const callerBytesSha256 = sha256Bytes(input.bytes)
    const parametersHash = sha256CanonicalJson({
      projectId,
      artifactId: requestedArtifactId ?? null,
      kind,
      name,
      parentRevision,
      restoredFrom,
      sources,
      mediaType,
      assetRole,
      spatial: spatial ?? null,
      payload: input.payload,
    })
    const inputHash =
      input.inputHashOverride ??
      sha256CanonicalJson({
        operationName,
        operationVersion,
        parametersHash,
        bytesSha256: callerBytesSha256,
        byteLength: input.bytes.byteLength,
      })

    // Reject obvious expected-length/checksum mismatch before staging/idempotency replay
    // so corrupted uploads always fail explicitly and never mutate heads.
    if (
      expectedByteLength !== undefined &&
      input.bytes.byteLength !== expectedByteLength
    ) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Incoming payload byteLength ${input.bytes.byteLength} does not match expectedByteLength ${expectedByteLength}.`,
        {
          details: {
            actualByteLength: input.bytes.byteLength,
            expectedByteLength,
          },
        },
      )
    }

    if (expectedSha256 && callerBytesSha256 !== expectedSha256) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Incoming payload SHA-256 digest does not match expectedSha256.",
        {
          details: {
            expectedSha256,
            actualSha256: callerBytesSha256,
          },
          suggestions: [
            "Verify source file integrity and recompute the SHA-256 checksum before retrying.",
          ],
        },
      )
    }

    // Fast-path idempotency check (D03): if exact receipt already committed, return it
    // without touching staging or creating duplicate revisions/events.
    const existingReceipt = this.findOperationReceiptRow({
      projectId,
      actorId,
      operationName,
      idempotencyKey,
    })
    if (existingReceipt) {
      return this.resolveExistingReceipt(existingReceipt, inputHash)
    }

    // Stage incoming payload inside workspace-confined staging/<opId>/payload.tmp
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const stageDir = stagingDirPath(this.paths.rootDir, operationId)
    const stagedPayloadPath = resolveContainedPath(
      this.paths.rootDir,
      "staging",
      operationId,
      "payload.tmp",
    )
    const stageMetaPath = resolveContainedPath(
      this.paths.rootDir,
      "staging",
      operationId,
      "stage.json",
    )

    mkdirSync(stageDir, { recursive: true })
    const startedAt = this.nowFn()

    try {
      writeFileSync(
        stageMetaPath,
        JSON.stringify({
          schemaVersion: SCHEMA_VERSION,
          operationId,
          operationName,
          projectId,
          mediaType,
          createdAt: startedAt,
        }),
        "utf8",
      )

      if (faults?.simulateEnospc) {
        const partial = input.bytes.subarray(
          0,
          Math.min(16, input.bytes.byteLength),
        )
        if (partial.byteLength > 0) {
          writeFileDurably(stagedPayloadPath, partial)
        }
        const enospc = Object.assign(
          new Error("ENOSPC: no space left on device, write"),
          { code: "ENOSPC" },
        )
        throw enospc
      }

      writeFileDurably(stagedPayloadPath, input.bytes)
    } catch (err) {
      tryRemoveDir(stageDir)
      if (isErrnoException(err) && err.code === "ENOSPC") {
        throw new CoreStoreError(
          "LIMIT_EXCEEDED",
          "Storage write failed during staging: insufficient disk space (ENOSPC).",
          {
            retryable: true,
            details: { errno: "ENOSPC", stage: "staging" },
            suggestions: [
              "Free disk space or run store GC to reclaim unreferenced files, then retry with the same idempotencyKey.",
            ],
            cause: err,
          },
        )
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to write incoming asset payload to staging area.",
        { retryable: true, cause: err },
      )
    }

    // Independently verify staged file length and SHA-256 directly from disk
    const stagedStat = statSync(stagedPayloadPath)
    const verifiedBytes = readFileSync(stagedPayloadPath)
    const verifiedByteLength = stagedStat.size
    const verifiedSha256 = sha256Bytes(verifiedBytes)

    if (
      verifiedByteLength !== verifiedBytes.byteLength ||
      verifiedByteLength !== input.bytes.byteLength ||
      (expectedByteLength !== undefined &&
        verifiedByteLength !== expectedByteLength)
    ) {
      tryRemoveDir(stageDir)
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Staged asset byte length failed independent verification.",
        {
          details: {
            verifiedByteLength,
            expectedByteLength: expectedByteLength ?? input.bytes.byteLength,
          },
        },
      )
    }

    if (expectedSha256 && verifiedSha256 !== expectedSha256) {
      tryRemoveDir(stageDir)
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Staged asset SHA-256 digest does not match expectedSha256.",
        {
          details: {
            expectedSha256,
            actualSha256: verifiedSha256,
          },
          suggestions: [
            "Verify source file integrity and recompute the SHA-256 checksum before retrying.",
          ],
        },
      )
    }

    if (faults?.failAfterStage) {
      // Intentionally leave staging/<operationId>/ on disk to simulate hard crash after staging.
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Injected crash fault immediately after staging.",
        {
          retryable: true,
          details: { faultPoint: "after_stage", operationId },
        },
      )
    }

    // Same-filesystem atomic rename into assets/sha256/<ab>/<cd>/<sha256>
    const targetAssetPath = assetDiskPath(this.paths.rootDir, verifiedSha256)
    const targetParentDir = resolveContainedPath(
      this.paths.rootDir,
      "assets",
      "sha256",
      verifiedSha256.slice(0, 2),
      verifiedSha256.slice(2, 4),
    )
    mkdirSync(targetParentDir, { recursive: true })

    if (existsSync(targetAssetPath)) {
      // Content-addressed dedup: verify existing physical asset is intact before reusing.
      const existingBytes = readFileSync(targetAssetPath)
      const existingSha = sha256Bytes(existingBytes)
      if (
        existingBytes.byteLength !== verifiedByteLength ||
        existingSha !== verifiedSha256
      ) {
        tryRemoveDir(stageDir)
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          "Existing content-addressed asset on disk failed integrity check during deduplication.",
          {
            details: {
              expectedSha256: verifiedSha256,
              actualSha256: existingSha,
            },
          },
        )
      }
      unlinkSync(stagedPayloadPath)
    } else {
      try {
        renameSync(stagedPayloadPath, targetAssetPath)
      } catch (err) {
        // Handle rare concurrent writer creating the same immutable content-addressed file
        if (existsSync(targetAssetPath)) {
          const existingBytes = readFileSync(targetAssetPath)
          if (
            existingBytes.byteLength === verifiedByteLength &&
            sha256Bytes(existingBytes) === verifiedSha256
          ) {
            unlinkSync(stagedPayloadPath)
          } else {
            tryRemoveDir(stageDir)
            throw new CoreStoreError(
              "CORRUPT_ASSET",
              "Existing content-addressed asset failed checksum after concurrent rename.",
              { cause: err },
            )
          }
        } else {
          tryRemoveDir(stageDir)
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            "Atomic same-filesystem rename from staging to asset store failed.",
            { retryable: true, cause: err },
          )
        }
      }
    }

    // Staging file has been moved or deduplicated; remove empty staging wrapper dir
    tryRemoveDir(stageDir)

    if (faults?.failAfterRename) {
      // Intentionally abort BEFORE SQLite commit so the file remains an unreferenced orphan asset.
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Injected crash fault after atomic rename and before SQLite commit.",
        {
          retryable: true,
          details: {
            faultPoint: "after_rename",
            operationId,
            sha256: verifiedSha256,
          },
        },
      )
    }

    // Single atomic SQLite transaction: assets, artifacts, revisions, revision_assets,
    // source_edges, operations (idempotency receipt), and monotonic events.
    const assetId = assetIdFromSha256(verifiedSha256)
    const committedAt = this.nowFn()
    let committedArtifactId = ""
    let committedRevisionNumber = 0
    let committedReceipt: OperationReceipt | undefined
    let committedRevision: RevisionRecord | undefined

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      // Re-check idempotency inside transaction for concurrency safety
      const txExisting = this.findOperationReceiptRow({
        projectId,
        actorId,
        operationName,
        idempotencyKey,
      })
      if (txExisting) {
        this.db.exec("ROLLBACK;")
        return this.resolveExistingReceipt(txExisting, inputHash)
      }

      const projectRow = this.db
        .prepare("SELECT project_id FROM projects WHERE project_id = ?")
        .get(projectId) as { project_id: string } | undefined
      if (!projectRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Project "${projectId}" does not exist in this workspace.`,
          {
            details: { projectId },
            suggestions: ["Create the project before writing artifacts into it."],
          },
        )
      }

      for (const src of sources) {
        const srcRow = this.db
          .prepare(
            "SELECT artifact_id, project_id FROM revisions WHERE artifact_id = ? AND revision = ?",
          )
          .get(src.id, src.revision) as
          | { artifact_id: string; project_id: string }
          | undefined
        if (!srcRow) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Source revision ${src.id}@${src.revision} does not exist.`,
            { details: { source: src } },
          )
        }
      }

      if (restoredFrom) {
        const restoreRow = this.db
          .prepare(
            "SELECT artifact_id FROM revisions WHERE artifact_id = ? AND revision = ?",
          )
          .get(restoredFrom.id, restoredFrom.revision) as
          | { artifact_id: string }
          | undefined
        if (!restoreRow) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `restoredFrom target ${restoredFrom.id}@${restoredFrom.revision} does not exist.`,
            { details: { restoredFrom } },
          )
        }
      }

      // Deduplicate asset row by sha256
      const existingAssetRow = this.db
        .prepare(
          "SELECT asset_id, byte_length FROM assets WHERE sha256 = ?",
        )
        .get(verifiedSha256) as
        | { asset_id: string; byte_length: number }
        | undefined

      const canonicalAssetId = existingAssetRow?.asset_id ?? assetId
      if (existingAssetRow) {
        if (existingAssetRow.byte_length !== verifiedByteLength) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            "Deduplicated asset metadata byteLength disagrees with verified bytes.",
            {
              details: {
                assetId: existingAssetRow.asset_id,
                recordedByteLength: existingAssetRow.byte_length,
                verifiedByteLength,
              },
            },
          )
        }
      } else if (this.schemaUserVersion >= 2) {
        this.db
          .prepare(
            "INSERT INTO assets (asset_id, sha256, media_type, byte_length, created_at, verified_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(
            canonicalAssetId,
            verifiedSha256,
            mediaType,
            verifiedByteLength,
            committedAt,
            committedAt,
          )
      } else {
        this.db
          .prepare(
            "INSERT INTO assets (asset_id, sha256, media_type, byte_length, created_at) VALUES (?, ?, ?, ?, ?)",
          )
          .run(
            canonicalAssetId,
            verifiedSha256,
            mediaType,
            verifiedByteLength,
            committedAt,
          )
      }

      committedArtifactId =
        requestedArtifactId ??
        `${kind.slice(0, 3)}-${randomUUID().replaceAll("-", "").slice(0, 12)}`

      const existingArtifact = this.db
        .prepare(
          "SELECT artifact_id, project_id, kind, latest_revision FROM artifacts WHERE artifact_id = ?",
        )
        .get(committedArtifactId) as
        | {
            artifact_id: string
            project_id: string
            kind: string
            latest_revision: number
          }
        | undefined

      if (existingArtifact) {
        if (existingArtifact.project_id !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Artifact "${committedArtifactId}" belongs to a different project.`,
            { details: { artifactId: committedArtifactId, projectId } },
          )
        }
        if (existingArtifact.kind !== kind) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            `Artifact "${committedArtifactId}" has kind "${existingArtifact.kind}" and cannot change to "${kind}".`,
            { details: { artifactId: committedArtifactId, kind } },
          )
        }
        if (
          input.expectedLatestRevision !== undefined &&
          existingArtifact.latest_revision !== input.expectedLatestRevision
        ) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Expected latest revision ${input.expectedLatestRevision} for "${committedArtifactId}", found ${existingArtifact.latest_revision}.`,
            {
              details: {
                artifactId: committedArtifactId,
                expectedLatestRevision: input.expectedLatestRevision,
                actualLatestRevision: existingArtifact.latest_revision,
              },
            },
          )
        }
        if (parentRevision !== null) {
          const parentExists = this.db
            .prepare(
              "SELECT revision FROM revisions WHERE artifact_id = ? AND revision = ?",
            )
            .get(committedArtifactId, parentRevision) as
            | { revision: number }
            | undefined
          if (!parentExists) {
            throw new CoreStoreError(
              "REVISION_CONFLICT",
              `Parent revision ${committedArtifactId}@${parentRevision} does not exist.`,
              { details: { artifactId: committedArtifactId, parentRevision } },
            )
          }
        }
        committedRevisionNumber = existingArtifact.latest_revision + 1
        this.db
          .prepare(
            "UPDATE artifacts SET latest_revision = ?, name = ?, updated_at = ? WHERE artifact_id = ?",
          )
          .run(committedRevisionNumber, name, committedAt, committedArtifactId)
      } else {
        if (parentRevision !== null) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Cannot specify parentRevision ${parentRevision} when creating new artifact "${committedArtifactId}".`,
            { details: { artifactId: committedArtifactId, parentRevision } },
          )
        }
        if (
          input.expectedLatestRevision !== undefined &&
          input.expectedLatestRevision !== 0
        ) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Expected latest revision ${input.expectedLatestRevision} for new artifact "${committedArtifactId}".`,
          )
        }
        committedRevisionNumber = 1
        this.db
          .prepare(
            "INSERT INTO artifacts (artifact_id, workspace_id, project_id, kind, name, latest_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            committedArtifactId,
            this.workspaceId,
            projectId,
            kind,
            name,
            committedRevisionNumber,
            committedAt,
            committedAt,
          )
      }

      const provenance: Provenance = ProvenanceSchema.parse({
        operationId,
        operationVersion,
        engineVersion: CORE_ENGINE_VERSION,
        parametersHash,
        actorId,
        createdAt: committedAt,
      })

      const assetRef: AssetRef = AssetRefSchema.parse({
        assetId: canonicalAssetId,
        sha256: verifiedSha256,
        mediaType,
        byteLength: verifiedByteLength,
      })

      const contentSha256 = sha256CanonicalJson({
        kind,
        spatial: spatial ?? null,
        payload: input.payload,
        assets: [
          {
            role: assetRole,
            sha256: verifiedSha256,
            byteLength: verifiedByteLength,
            mediaType,
          },
        ],
      })

      if (this.schemaUserVersion >= 2) {
        this.db
          .prepare(
            `INSERT INTO revisions (
              artifact_id, revision, workspace_id, project_id, kind, name,
              parent_revision, restored_from_artifact_id, restored_from_revision,
              spatial_json, payload_json, provenance_json, content_sha256, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            committedArtifactId,
            committedRevisionNumber,
            this.workspaceId,
            projectId,
            kind,
            name,
            parentRevision,
            restoredFrom?.id ?? null,
            restoredFrom?.revision ?? null,
            spatial ? JSON.stringify(spatial) : null,
            JSON.stringify(input.payload),
            JSON.stringify(provenance),
            contentSha256,
            committedAt,
          )
      } else {
        this.db
          .prepare(
            `INSERT INTO revisions (
              artifact_id, revision, workspace_id, project_id, kind, name,
              parent_revision, spatial_json, payload_json, provenance_json, content_sha256, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            committedArtifactId,
            committedRevisionNumber,
            this.workspaceId,
            projectId,
            kind,
            name,
            parentRevision,
            spatial ? JSON.stringify(spatial) : null,
            JSON.stringify(input.payload),
            JSON.stringify(provenance),
            contentSha256,
            committedAt,
          )
      }

      this.db
        .prepare(
          "INSERT INTO revision_assets (artifact_id, revision, role, asset_id, media_type) VALUES (?, ?, ?, ?, ?)",
        )
        .run(
          committedArtifactId,
          committedRevisionNumber,
          assetRole,
          canonicalAssetId,
          mediaType,
        )

      const insertSourceEdge = this.db.prepare(
        "INSERT OR IGNORE INTO source_edges (artifact_id, revision, source_artifact_id, source_revision, relation) VALUES (?, ?, ?, ?, ?)",
      )
      for (const src of sources) {
        insertSourceEdge.run(
          committedArtifactId,
          committedRevisionNumber,
          src.id,
          src.revision,
          "derived-from",
        )
      }

      const artifactRef: ArtifactRef = {
        id: committedArtifactId,
        revision: committedRevisionNumber,
      }
      const resultSummary: Record<string, unknown> = input.buildResult
        ? input.buildResult({
            artifactRef,
            asset: assetRef,
            contentSha256,
            committedAt,
          })
        : {
            artifactRef,
            assetId: canonicalAssetId,
            assetSha256: verifiedSha256,
            contentSha256,
          }

      this.insertOperationRowInTx({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName,
        operationVersion,
        idempotencyKey,
        inputHash,
        artifactId: committedArtifactId,
        artifactRevision: committedRevisionNumber,
        resultJson: JSON.stringify(resultSummary),
        createdAt: startedAt,
        completedAt: committedAt,
      })

      const insertEventResult = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          "artifact.revision.committed",
          operationId,
          committedArtifactId,
          committedRevisionNumber,
          actorId,
          JSON.stringify({
            kind,
            parentRevision,
            restoredFrom,
            assetId: canonicalAssetId,
            assetSha256: verifiedSha256,
            contentSha256,
          }),
          committedAt,
        )

      this.db.exec("COMMIT;")

      this.emitEventToListeners(
        WorkspaceEventSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          sequence: Number(insertEventResult.lastInsertRowid),
          workspaceId: this.workspaceId,
          projectId,
          eventType: "artifact.revision.committed",
          operationId,
          artifactRef,
          actorId,
          payload: {
            kind,
            parentRevision,
            restoredFrom,
            assetId: canonicalAssetId,
            assetSha256: verifiedSha256,
            contentSha256,
          },
          createdAt: committedAt,
        }),
      )

      committedReceipt = OperationReceiptSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        operationId,
        operationName,
        operationVersion,
        workspaceId: this.workspaceId,
        projectId,
        actorId,
        idempotencyKey,
        inputHash,
        status: "succeeded",
        artifactRef,
        result: resultSummary,
        error: null,
        replayed: false,
        createdAt: startedAt,
        completedAt: committedAt,
      })

      committedRevision = RevisionRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: this.workspaceId,
        projectId,
        id: committedArtifactId,
        revision: committedRevisionNumber,
        kind,
        name,
        parentRevision,
        restoredFrom: this.schemaUserVersion >= 2 ? restoredFrom : null,
        sources,
        assets: [assetRef],
        assetBindings: [{ role: assetRole, asset: assetRef }],
        ...(spatial ? { spatial } : {}),
        provenance,
        payload: input.payload,
        contentSha256,
      })
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback failure
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "SQLite transaction failed while committing immutable revision.",
        { cause: err },
      )
    }

    if (faults?.failAfterCommit) {
      // Transaction is durably committed on disk; crash occurs before returning receipt to caller.
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Injected crash fault after SQLite commit and before returning receipt.",
        {
          retryable: true,
          details: {
            faultPoint: "after_commit",
            operationId,
            artifactRef: {
              id: committedArtifactId,
              revision: committedRevisionNumber,
            },
          },
        },
      )
    }

    return {
      receipt: committedReceipt!,
      revision: committedRevision!,
      replayed: false,
    }
  }

  private insertOperationRowInTx(params: {
    operationId: string
    scopeKey: string
    projectId: string | null
    actorId: string
    operationName: string
    operationVersion: string
    idempotencyKey: string
    inputHash: string
    artifactId: string | null
    artifactRevision: number | null
    resultJson: string | null
    createdAt: string
    completedAt: string
    replace?: boolean
  }): void {
    const verb = params.replace ? "INSERT OR REPLACE INTO" : "INSERT INTO"
    if (this.schemaUserVersion >= 4) {
      this.db
        .prepare(
          `${verb} operations (
            operation_id, workspace_id, scope_key, project_id, actor_id, operation_name, operation_version,
            idempotency_key, input_hash, status, artifact_id, artifact_revision,
            result_json, error_json, created_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          params.operationId,
          this.workspaceId,
          params.scopeKey,
          params.projectId,
          params.actorId,
          params.operationName,
          params.operationVersion,
          params.idempotencyKey,
          params.inputHash,
          params.artifactId,
          params.artifactRevision,
          params.resultJson,
          params.createdAt,
          params.completedAt,
        )
      return
    }
    this.db
      .prepare(
        `${verb} operations (
          operation_id, workspace_id, project_id, actor_id, operation_name, operation_version,
          idempotency_key, input_hash, status, artifact_id, artifact_revision,
          result_json, error_json, created_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        params.operationId,
        this.workspaceId,
        params.projectId,
        params.actorId,
        params.operationName,
        params.operationVersion,
        params.idempotencyKey,
        params.inputHash,
        params.artifactId,
        params.artifactRevision,
        params.resultJson,
        params.createdAt,
        params.completedAt,
      )
  }

  private findOperationReceiptRow(query: {
    scopeKey?: string
    projectId?: string
    actorId: string
    operationName: string
    idempotencyKey: string
  }): RawOperationRow | undefined {
    const effectiveScope = query.scopeKey ?? query.projectId
    if (!effectiveScope) {
      return undefined
    }
    if (this.schemaUserVersion >= 4) {
      return this.db
        .prepare(
          `SELECT operation_id, workspace_id, scope_key, project_id, actor_id, operation_name, operation_version,
                  idempotency_key, input_hash, status, artifact_id, artifact_revision,
                  result_json, error_json, created_at, completed_at
           FROM operations
           WHERE workspace_id = ?
             AND scope_key = ?
             AND actor_id = ?
             AND operation_name = ?
             AND idempotency_key = ?`,
        )
        .get(
          this.workspaceId,
          effectiveScope,
          query.actorId,
          query.operationName,
          query.idempotencyKey,
        ) as RawOperationRow | undefined
    }
    return this.db
      .prepare(
        `SELECT operation_id, workspace_id, project_id, actor_id, operation_name, operation_version,
                idempotency_key, input_hash, status, artifact_id, artifact_revision,
                result_json, error_json, created_at, completed_at
         FROM operations
         WHERE workspace_id = ?
           AND project_id = ?
           AND actor_id = ?
           AND operation_name = ?
           AND idempotency_key = ?`,
      )
      .get(
        this.workspaceId,
        effectiveScope,
        query.actorId,
        query.operationName,
        query.idempotencyKey,
      ) as RawOperationRow | undefined
  }

  private rowToOperationReceipt(
    row: RawOperationRow,
    replayed: boolean,
  ): OperationReceipt {
    return OperationReceiptSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      operationId: row.operation_id,
      operationName: row.operation_name,
      operationVersion: row.operation_version,
      workspaceId: row.workspace_id,
      projectId: row.project_id ?? row.scope_key ?? WORKSPACE_SCOPE_SENTINEL,
      actorId: row.actor_id,
      idempotencyKey: row.idempotency_key,
      inputHash: row.input_hash,
      status: row.status,
      artifactRef:
        row.artifact_id !== null && row.artifact_revision !== null
          ? { id: row.artifact_id, revision: row.artifact_revision }
          : null,
      result: row.result_json
        ? (JSON.parse(row.result_json) as Record<string, unknown>)
        : null,
      error: row.error_json
        ? (JSON.parse(row.error_json) as Record<string, unknown>)
        : null,
      replayed,
      createdAt: row.created_at,
      completedAt: row.completed_at,
    })
  }

  private resolveExistingReceipt(
    existing: RawOperationRow,
    incomingInputHash: string,
  ): PutRevisionResult {
    if (existing.input_hash !== incomingInputHash) {
      throw new CoreStoreError(
        "IDEMPOTENCY_CONFLICT",
        "Idempotency key was already committed with different canonical input.",
        {
          retryable: false,
          details: {
            operationName: existing.operation_name,
            idempotencyKey: existing.idempotency_key,
            existingOperationId: existing.operation_id,
            existingInputHash: existing.input_hash,
            incomingInputHash,
          },
          suggestions: [
            "Use a new idempotencyKey for a distinct input payload, or retry with the exact original input.",
          ],
        },
      )
    }

    const receipt = this.rowToOperationReceipt(existing, true)
    if (!receipt.artifactRef) {
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Stored idempotency receipt is missing an artifact reference.",
      )
    }
    const revision = this.getRevision(receipt.artifactRef)
    if (!revision) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Revision referenced by stored operation receipt could not be found.",
        { details: { artifactRef: receipt.artifactRef } },
      )
    }

    return { receipt, revision, replayed: true }
  }

  getOperationReceipt(query: {
    projectId: string
    actorId: string
    operationName: string
    idempotencyKey: string
  }): OperationReceipt | null {
    this.assertOpen()
    const row = this.findOperationReceiptRow(query)
    if (!row) return null
    return this.rowToOperationReceipt(row, false)
  }

  listOperationReceipts(filter?: {
    projectId?: string
    status?: OperationReceiptStatus
  }): OperationReceipt[] {
    this.assertOpen()
    const clauses: string[] = ["workspace_id = ?"]
    const params: string[] = [this.workspaceId]
    if (filter?.projectId) {
      clauses.push("project_id = ?")
      params.push(filter.projectId)
    }
    if (filter?.status) {
      clauses.push("status = ?")
      params.push(filter.status)
    }
    const rows = this.db
      .prepare(
        `SELECT operation_id, workspace_id, project_id, actor_id, operation_name, operation_version,
                idempotency_key, input_hash, status, artifact_id, artifact_revision,
                result_json, error_json, created_at, completed_at
         FROM operations
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at ASC, operation_id ASC`,
      )
      .all(...params) as unknown as RawOperationRow[]

    return rows.map((row) => this.rowToOperationReceipt(row, false))
  }

  private resolveDerivedObservationAsset(assetId: string): {
    asset: AssetRef
    projectId: string
    diskPath: string
    segmentIds: string[]
    commentGrantId: string | null
    runId: string | null
  } | null {
    const match = DERIVED_OBS_ASSET_ID_RE.exec(assetId)
    if (!match) return null
    const sha256 = match[2]
    const shard1 = sha256.slice(0, 2)
    const shard2 = sha256.slice(2, 4)
    const metaPath = resolveContainedPath(
      this.paths.rootDir,
      "cache",
      "derived",
      "observations",
      shard1,
      shard2,
      `${assetId}.meta.json`,
    )
    if (!existsSync(metaPath)) {
      // Fallback to retention-protected CAS asset promoted during run.archive (survives ephemeral cache clear)
      if (this.schemaUserVersion >= 8) {
        const pinnedRow = this.db
          .prepare(
            `SELECT rp.project_id, rp.run_id, a.sha256, a.media_type, a.byte_length
             FROM asset_retention_pins rp
             JOIN assets a ON a.asset_id = rp.asset_id
             WHERE rp.source_asset_id = ? AND rp.workspace_id = ?
             ORDER BY rp.created_at DESC
             LIMIT 1`,
          )
          .get(assetId, this.workspaceId) as
          | {
              project_id: string
              run_id: string | null
              sha256: string
              media_type: string
              byte_length: number
            }
          | undefined
        if (pinnedRow) {
          const casPath = assetDiskPath(this.paths.rootDir, pinnedRow.sha256)
          const asset = AssetRefSchema.parse({
            assetId,
            sha256: pinnedRow.sha256,
            mediaType: pinnedRow.media_type,
            byteLength: pinnedRow.byte_length,
          })
          return {
            asset,
            projectId: pinnedRow.project_id,
            diskPath: casPath,
            segmentIds: [],
            commentGrantId: null,
            runId: pinnedRow.run_id ?? null,
          }
        }
      }
      return null
    }
    let rawMeta: unknown
    try {
      rawMeta = JSON.parse(readFileSync(metaPath, "utf8"))
    } catch {
      return null
    }
    if (rawMeta === null || typeof rawMeta !== "object") return null
    const rec = rawMeta as Record<string, unknown>
    if (
      rec.assetId !== assetId ||
      rec.sha256 !== sha256 ||
      typeof rec.mediaType !== "string" ||
      typeof rec.byteLength !== "number" ||
      typeof rec.projectId !== "string" ||
      rec.projectId.length === 0
    ) {
      return null
    }
    const segmentIds = Array.isArray(rec.segmentIds)
      ? rec.segmentIds.filter((s): s is string => typeof s === "string" && s.length > 0)
      : []
    const commentGrantId =
      typeof rec.commentGrantId === "string" && rec.commentGrantId.trim().length > 0
        ? rec.commentGrantId.trim()
        : null
    const runId =
      typeof rec.runId === "string" && rec.runId.trim().length > 0
        ? rec.runId.trim()
        : null
    const diskPath = resolveContainedPath(
      this.paths.rootDir,
      "cache",
      "derived",
      "observations",
      shard1,
      shard2,
      `${assetId}.bin`,
    )
    const asset = AssetRefSchema.parse({
      assetId,
      sha256,
      mediaType: rec.mediaType,
      byteLength: rec.byteLength,
    })
    return {
      asset,
      projectId: rec.projectId,
      diskPath,
      segmentIds,
      commentGrantId,
      runId,
    }
  }

  getDerivedObservationAssetScope(assetId: string): {
    readonly projectId: string
    readonly segmentIds: readonly string[]
    readonly commentGrantId: string | null
    readonly runId: string | null
  } | null {
    this.assertOpen()
    const derived = this.resolveDerivedObservationAsset(assetId)
    if (!derived) return null
    return {
      projectId: derived.projectId,
      segmentIds: derived.segmentIds,
      commentGrantId: derived.commentGrantId,
      runId: derived.runId,
    }
  }

  putDerivedObservationAsset(input: {
    projectId: string
    sourcePath: string
    expectedSha256: string
    expectedByteLength: number
    mediaType: string
    segmentIds?: readonly string[]
    commentGrantId?: string | null
    runId?: string | null
  }): AssetRef {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    if (!this.getProject(projectId)) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Project "${projectId}" does not exist in workspace "${this.workspaceId}".`,
        { details: { projectId } },
      )
    }
    const mediaType = validateMediaType(input.mediaType)
    const sha256 = normalizeSha256(input.expectedSha256, "expectedSha256")
    if (!Number.isInteger(input.expectedByteLength) || input.expectedByteLength < 1) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Derived observation asset expectedByteLength must be a positive integer.",
      )
    }

    const normalizedSegmentIds = input.segmentIds
      ? [...new Set(input.segmentIds.map((s) => assertSafeSegment(s, "segmentId")))].sort()
      : []
    const normalizedGrantId =
      typeof input.commentGrantId === "string" && input.commentGrantId.trim().length > 0
        ? assertSafeSegment(input.commentGrantId.trim(), "commentGrantId")
        : null
    const normalizedRunId =
      typeof input.runId === "string" && input.runId.trim().length > 0
        ? assertSafeSegment(input.runId.trim(), "runId")
        : null

    const hasScopeIsolation =
      normalizedSegmentIds.length > 0 ||
      normalizedGrantId !== null ||
      normalizedRunId !== null
    const scopeHash12 = createHash("sha256")
      .update(
        hasScopeIsolation
          ? JSON.stringify({
              projectId,
              segmentIds: normalizedSegmentIds,
              commentGrantId: normalizedGrantId,
              runId: normalizedRunId,
            })
          : projectId,
        "utf8",
      )
      .digest("hex")
      .slice(0, 12)
    const assetId = `obs-${scopeHash12}-${sha256}`
    const shard1 = sha256.slice(0, 2)
    const shard2 = sha256.slice(2, 4)
    const shardDir = resolveContainedPath(
      this.paths.rootDir,
      "cache",
      "derived",
      "observations",
      shard1,
      shard2,
    )
    mkdirSync(shardDir, { recursive: true })

    const diskPath = resolveContainedPath(
      this.paths.rootDir,
      "cache",
      "derived",
      "observations",
      shard1,
      shard2,
      `${assetId}.bin`,
    )
    const metaPath = resolveContainedPath(
      this.paths.rootDir,
      "cache",
      "derived",
      "observations",
      shard1,
      shard2,
      `${assetId}.meta.json`,
    )

    const bytes = readFileSync(input.sourcePath)
    const actualSha256 = sha256Bytes(bytes)
    if (
      bytes.byteLength !== input.expectedByteLength ||
      actualSha256 !== sha256
    ) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Staged observation asset failed byte-length or SHA-256 verification.",
        {
          details: {
            expectedSha256: sha256,
            actualSha256,
            expectedByteLength: input.expectedByteLength,
            actualByteLength: bytes.byteLength,
          },
        },
      )
    }

    if (!existsSync(diskPath)) {
      const tmpBin = resolveContainedPath(
        this.paths.rootDir,
        "cache",
        "derived",
        "observations",
        shard1,
        shard2,
        `.${assetId}.${randomUUID().replaceAll("-", "").slice(0, 8)}.tmp`,
      )
      writeFileDurably(tmpBin, bytes)
      try {
        renameSync(tmpBin, diskPath)
      } catch (err) {
        try {
          if (existsSync(tmpBin)) unlinkSync(tmpBin)
        } catch {
          // ignore
        }
        if (!existsSync(diskPath)) throw err
      }
    }

    if (!existsSync(metaPath)) {
      const metaPayload = JSON.stringify({
        assetId,
        sha256,
        mediaType,
        byteLength: bytes.byteLength,
        projectId,
        segmentIds: normalizedSegmentIds,
        commentGrantId: normalizedGrantId,
        runId: normalizedRunId,
        createdAt: this.nowFn(),
      })
      const tmpMeta = resolveContainedPath(
        this.paths.rootDir,
        "cache",
        "derived",
        "observations",
        shard1,
        shard2,
        `.${assetId}.${randomUUID().replaceAll("-", "").slice(0, 8)}.meta.tmp`,
      )
      writeFileDurably(tmpMeta, Buffer.from(metaPayload, "utf8"))
      try {
        renameSync(tmpMeta, metaPath)
      } catch (err) {
        try {
          if (existsSync(tmpMeta)) unlinkSync(tmpMeta)
        } catch {
          // ignore
        }
        if (!existsSync(metaPath)) throw err
      }
    }

    return AssetRefSchema.parse({
      assetId,
      sha256,
      mediaType,
      byteLength: bytes.byteLength,
    })
  }

  private resolveExportAsset(assetId: string): {
    asset: AssetRef
    projectId: string
    exportId: string
    fileName: string
    segmentIds: string[]
    isProjectBundle: boolean
    isWorkspaceBackup: boolean
    diskPath: string
  } | null {
    const match = EXPORT_ASSET_ID_RE.exec(assetId)
    if (!match) return null
    const sha256 = match[2]
    const shard1 = sha256.slice(0, 2)
    const shard2 = sha256.slice(2, 4)
    const indexPath = resolveContainedPath(
      this.paths.rootDir,
      "exports",
      "_index",
      shard1,
      shard2,
      `${assetId}.json`,
    )
    if (!existsSync(indexPath)) return null
    let rawMeta: unknown
    try {
      rawMeta = JSON.parse(readFileSync(indexPath, "utf8"))
    } catch {
      return null
    }
    if (rawMeta === null || typeof rawMeta !== "object") return null
    const rec = rawMeta as Record<string, unknown>
    if (
      rec.assetId !== assetId ||
      rec.sha256 !== sha256 ||
      typeof rec.mediaType !== "string" ||
      typeof rec.byteLength !== "number" ||
      typeof rec.projectId !== "string" ||
      rec.projectId.length === 0 ||
      typeof rec.exportId !== "string" ||
      rec.exportId.length === 0 ||
      typeof rec.fileName !== "string" ||
      rec.fileName.length === 0 ||
      !Array.isArray(rec.segmentIds)
    ) {
      return null
    }
    const diskPath = resolveContainedPath(
      this.paths.rootDir,
      "exports",
      rec.exportId,
      rec.fileName,
    )
    const asset = AssetRefSchema.parse({
      assetId,
      sha256,
      mediaType: rec.mediaType,
      byteLength: rec.byteLength,
    })
    return {
      asset,
      projectId: rec.projectId,
      exportId: rec.exportId,
      fileName: rec.fileName,
      segmentIds: rec.segmentIds.filter(
        (v): v is string => typeof v === "string" && v.length > 0,
      ),
      isProjectBundle: rec.isProjectBundle === true,
      isWorkspaceBackup: rec.isWorkspaceBackup === true,
      diskPath,
    }
  }

  getExportAssetScope(assetId: string): {
    readonly projectId: string
    readonly exportId: string
    readonly segmentIds: readonly string[]
    readonly isProjectBundle: boolean
    readonly isWorkspaceBackup: boolean
  } | null {
    this.assertOpen()
    const exp = this.resolveExportAsset(assetId)
    if (!exp) return null
    return {
      projectId: exp.projectId,
      exportId: exp.exportId,
      segmentIds: exp.segmentIds,
      isProjectBundle: exp.isProjectBundle,
      isWorkspaceBackup: exp.isWorkspaceBackup,
    }
  }

  getWorkspaceBackupRecord(backupId: string): WorkspaceBackupRecord | null {
    this.assertOpen()
    const safeBackupId = assertSafeSegment(backupId, "backupId")
    const recordPath = resolveContainedPath(
      this.paths.rootDir,
      "exports",
      safeBackupId,
      "workspace-backup-record.json",
    )
    if (!existsSync(recordPath)) return null
    try {
      const raw = JSON.parse(readFileSync(recordPath, "utf8")) as unknown
      return WorkspaceBackupRecordSchema.parse(raw)
    } catch {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Workspace backup metadata for "${safeBackupId}" is corrupted.`,
        { details: { backupId: safeBackupId } },
      )
    }
  }

  getProjectExportRecord(exportId: string): ProjectExportBundleRecord | null {
    this.assertOpen()
    const safeExportId = assertSafeSegment(exportId, "exportId")
    const recordPath = resolveContainedPath(
      this.paths.rootDir,
      "exports",
      safeExportId,
      "project-export-record.json",
    )
    if (!existsSync(recordPath)) return null
    try {
      const raw = JSON.parse(readFileSync(recordPath, "utf8")) as unknown
      return ProjectExportBundleRecordSchema.parse(raw)
    } catch {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Project export bundle metadata for "${safeExportId}" is corrupted.`,
        { details: { exportId: safeExportId } },
      )
    }
  }

  getExportRecord(exportId: string): ExportBundleRecord | null {
    this.assertOpen()
    const safeExportId = assertSafeSegment(exportId, "exportId")
    const recordPath = resolveContainedPath(
      this.paths.rootDir,
      "exports",
      safeExportId,
      "bundle-record.json",
    )
    if (!existsSync(recordPath)) return null
    try {
      const raw = JSON.parse(readFileSync(recordPath, "utf8")) as unknown
      return ExportBundleRecordSchema.parse(raw)
    } catch {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Export bundle metadata for "${safeExportId}" is corrupted.`,
        { details: { exportId: safeExportId } },
      )
    }
  }

  getAssetProjectIds(assetId: string): string[] {
    this.assertOpen()
    const derived = this.resolveDerivedObservationAsset(assetId)
    if (derived) {
      return [derived.projectId]
    }
    const exp = this.resolveExportAsset(assetId)
    if (exp) {
      return exp.isWorkspaceBackup ? [] : [exp.projectId]
    }
    const rows = this.db
      .prepare(
        `SELECT DISTINCT r.project_id
         FROM revision_assets ra
         JOIN revisions r
           ON r.artifact_id = ra.artifact_id
          AND r.revision = ra.revision
         WHERE ra.asset_id = ?
         ORDER BY r.project_id ASC`,
      )
      .all(assetId) as Array<{ project_id: string }>
    return rows.map((row) => row.project_id)
  }

  getArtifact(artifactId: string): ArtifactRecord | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        `SELECT a.artifact_id, a.workspace_id, a.project_id, a.kind, a.name,
                a.latest_revision, a.created_at, a.updated_at,
                h.approved_revision
         FROM artifacts a
         LEFT JOIN approved_heads h ON h.artifact_id = a.artifact_id
         WHERE a.artifact_id = ?`,
      )
      .get(artifactId) as
      | {
          artifact_id: string
          workspace_id: string
          project_id: string
          kind: string
          name: string
          latest_revision: number
          created_at: string
          updated_at: string
          approved_revision: number | null
        }
      | undefined

    if (!row) return null
    return ArtifactRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      id: row.artifact_id,
      kind: row.kind,
      name: row.name,
      latestRevision: row.latest_revision,
      approvedRevision: row.approved_revision ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })
  }

  getApprovedHead(artifactId: string): ArtifactRef | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        "SELECT artifact_id, approved_revision FROM approved_heads WHERE artifact_id = ?",
      )
      .get(artifactId) as
      | { artifact_id: string; approved_revision: number }
      | undefined
    if (!row) return null
    return ArtifactRefSchema.parse({
      id: row.artifact_id,
      revision: row.approved_revision,
    })
  }

  getApprovedHeadRecord(artifactId: string): ApprovedHeadRecord | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        `SELECT artifact_id, approved_revision, review_id, approved_by, approved_at
         FROM approved_heads
         WHERE artifact_id = ? AND workspace_id = ?`,
      )
      .get(artifactId, this.workspaceId) as
      | {
          artifact_id: string
          approved_revision: number
          review_id: string | null
          approved_by: string
          approved_at: string
        }
      | undefined
    if (!row) return null
    return ApprovedHeadRecordSchema.parse({
      artifactRef: {
        id: row.artifact_id,
        revision: row.approved_revision,
      },
      reviewId: row.review_id,
      approvedBy: row.approved_by,
      approvedAt: row.approved_at,
    })
  }

  listArtifacts(filter?: {
    projectId?: string
    kind?: ArtifactKind
  }): ArtifactRecord[] {
    this.assertOpen()
    const clauses: string[] = []
    const params: string[] = []
    if (filter?.projectId) {
      clauses.push("a.project_id = ?")
      params.push(filter.projectId)
    }
    if (filter?.kind) {
      clauses.push("a.kind = ?")
      params.push(filter.kind)
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""
    const rows = this.db
      .prepare(
        `SELECT a.artifact_id, a.workspace_id, a.project_id, a.kind, a.name,
                a.latest_revision, a.created_at, a.updated_at,
                h.approved_revision
         FROM artifacts a
         LEFT JOIN approved_heads h ON h.artifact_id = a.artifact_id
         ${whereSql}
         ORDER BY a.created_at ASC, a.artifact_id ASC`,
      )
      .all(...params) as Array<{
      artifact_id: string
      workspace_id: string
      project_id: string
      kind: string
      name: string
      latest_revision: number
      created_at: string
      updated_at: string
      approved_revision: number | null
    }>

    return rows.map((row) =>
      ArtifactRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: row.workspace_id,
        projectId: row.project_id,
        id: row.artifact_id,
        kind: row.kind,
        name: row.name,
        latestRevision: row.latest_revision,
        approvedRevision: row.approved_revision ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }),
    )
  }

  listArtifactsPage(options?: ListArtifactsPageOptions): ListArtifactsPageResult {
    this.assertOpen()
    const limit = normalizePageLimit(options?.limit)
    const cursor = options?.cursor ? decodeKeysetCursor(options.cursor) : null
    const kind = options?.kind ? ArtifactKindSchema.parse(options.kind) : undefined

    if (options?.allowedProjectIds !== undefined) {
      if (options.allowedProjectIds.length === 0) {
        return { items: [], totalCount: 0, nextCursor: null }
      }
      if (
        options.projectId &&
        !options.allowedProjectIds.includes(options.projectId)
      ) {
        return { items: [], totalCount: 0, nextCursor: null }
      }
    }

    const baseClauses: string[] = ["a.workspace_id = ?"]
    const baseParams: Array<string | number> = [this.workspaceId]

    if (options?.projectId) {
      baseClauses.push("a.project_id = ?")
      baseParams.push(options.projectId)
    } else if (
      options?.allowedProjectIds &&
      options.allowedProjectIds.length > 0
    ) {
      const ph = options.allowedProjectIds.map(() => "?").join(", ")
      baseClauses.push(`a.project_id IN (${ph})`)
      baseParams.push(...options.allowedProjectIds)
    }

    if (kind) {
      baseClauses.push("a.kind = ?")
      baseParams.push(kind)
    }

    const baseWhereSql = `WHERE ${baseClauses.join(" AND ")}`
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM artifacts a ${baseWhereSql}`)
      .get(...baseParams) as { cnt?: number } | undefined
    const totalCount = countRow?.cnt ?? 0

    const pageClauses = [...baseClauses]
    const pageParams: Array<string | number> = [...baseParams]
    if (cursor) {
      pageClauses.push(
        "(a.created_at > ? OR (a.created_at = ? AND a.artifact_id > ?))",
      )
      pageParams.push(cursor.createdAt, cursor.createdAt, cursor.id)
    }

    const rows = this.db
      .prepare(
        `SELECT a.artifact_id, a.workspace_id, a.project_id, a.kind, a.name,
                a.latest_revision, a.created_at, a.updated_at,
                h.approved_revision
         FROM artifacts a
         LEFT JOIN approved_heads h ON h.artifact_id = a.artifact_id
         WHERE ${pageClauses.join(" AND ")}
         ORDER BY a.created_at ASC, a.artifact_id ASC
         LIMIT ?`,
      )
      .all(...pageParams, limit + 1) as Array<{
      artifact_id: string
      workspace_id: string
      project_id: string
      kind: string
      name: string
      latest_revision: number
      created_at: string
      updated_at: string
      approved_revision: number | null
    }>

    const hasMore = rows.length > limit
    const pageRows = hasMore ? rows.slice(0, limit) : rows
    const items = pageRows.map((row) =>
      ArtifactRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: row.workspace_id,
        projectId: row.project_id,
        id: row.artifact_id,
        kind: row.kind,
        name: row.name,
        latestRevision: row.latest_revision,
        approvedRevision: row.approved_revision ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }),
    )
    const last = pageRows[pageRows.length - 1]
    const nextCursor =
      hasMore && last
        ? encodeKeysetCursor(last.created_at, last.artifact_id)
        : null

    return { items, totalCount, nextCursor }
  }

  getArtifactRevisionDetail(query: {
    artifactId: string
    revision: number
  }): ArtifactRevisionDetailData | null {
    this.assertOpen()
    const validRef = ArtifactRefSchema.parse({
      id: query.artifactId,
      revision: query.revision,
    })
    const artifact = this.getArtifact(validRef.id)
    if (!artifact) return null
    const revision = this.getRevision(validRef)
    if (!revision) return null

    return ArtifactRevisionDetailDataSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      projectId: revision.projectId,
      artifactRef: validRef,
      artifact,
      revision,
      assets: revision.assets,
      sources: revision.sources,
      provenance: revision.provenance,
      payload: revision.payload,
    })
  }

  private hydrateRevisionRow(row: RawRevisionRow): RevisionRecord {
    const assetRows = this.db
      .prepare(
        `SELECT ra.role, ra.media_type, a.asset_id, a.sha256, a.byte_length
         FROM revision_assets ra
         JOIN assets a ON a.asset_id = ra.asset_id
         WHERE ra.artifact_id = ? AND ra.revision = ?
         ORDER BY ra.role ASC, a.asset_id ASC`,
      )
      .all(row.artifact_id, row.revision) as Array<{
      role: string
      media_type: string
      asset_id: string
      sha256: string
      byte_length: number
    }>

    const assetBindings: RevisionAssetBinding[] = assetRows.map((a) => ({
      role: a.role,
      asset: AssetRefSchema.parse({
        assetId: a.asset_id,
        sha256: a.sha256,
        mediaType: a.media_type,
        byteLength: a.byte_length,
      }),
    }))

    const sourceRows = this.db
      .prepare(
        `SELECT source_artifact_id, source_revision
         FROM source_edges
         WHERE artifact_id = ? AND revision = ?
         ORDER BY source_artifact_id ASC, source_revision ASC`,
      )
      .all(row.artifact_id, row.revision) as Array<{
      source_artifact_id: string
      source_revision: number
    }>

    const restoredFrom: ArtifactRef | null =
      row.restored_from_artifact_id && row.restored_from_revision
        ? {
            id: row.restored_from_artifact_id,
            revision: row.restored_from_revision,
          }
        : null

    return RevisionRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      id: row.artifact_id,
      revision: row.revision,
      kind: row.kind,
      name: row.name,
      parentRevision: row.parent_revision,
      restoredFrom,
      sources: sourceRows.map((s) => ({
        id: s.source_artifact_id,
        revision: s.source_revision,
      })),
      assets: assetBindings.map((b) => b.asset),
      assetBindings,
      ...(row.spatial_json
        ? { spatial: JSON.parse(row.spatial_json) as SpatialReference }
        : {}),
      provenance: JSON.parse(row.provenance_json) as Provenance,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
      contentSha256: row.content_sha256,
    })
  }

  getRevision(ref: ArtifactRef): RevisionRecord | null {
    this.assertOpen()
    const validRef = ArtifactRefSchema.parse(ref)
    const selectCols =
      this.schemaUserVersion >= 2
        ? `artifact_id, revision, workspace_id, project_id, kind, name,
           parent_revision, restored_from_artifact_id, restored_from_revision,
           spatial_json, payload_json, provenance_json, content_sha256, created_at`
        : `artifact_id, revision, workspace_id, project_id, kind, name,
           parent_revision, spatial_json, payload_json, provenance_json, content_sha256, created_at`

    const row = this.db
      .prepare(
        `SELECT ${selectCols} FROM revisions WHERE artifact_id = ? AND revision = ?`,
      )
      .get(validRef.id, validRef.revision) as RawRevisionRow | undefined

    if (!row) return null
    return this.hydrateRevisionRow(row)
  }

  listRevisions(artifactId: string): RevisionRecord[] {
    this.assertOpen()
    const selectCols =
      this.schemaUserVersion >= 2
        ? `artifact_id, revision, workspace_id, project_id, kind, name,
           parent_revision, restored_from_artifact_id, restored_from_revision,
           spatial_json, payload_json, provenance_json, content_sha256, created_at`
        : `artifact_id, revision, workspace_id, project_id, kind, name,
           parent_revision, spatial_json, payload_json, provenance_json, content_sha256, created_at`

    const rows = this.db
      .prepare(
        `SELECT ${selectCols} FROM revisions WHERE artifact_id = ? ORDER BY revision ASC`,
      )
      .all(artifactId) as unknown as RawRevisionRow[]

    return rows.map((row) => this.hydrateRevisionRow(row))
  }

  getAssetMetadata(assetId: string): AssetRef | null {
    this.assertOpen()
    const derived = this.resolveDerivedObservationAsset(assetId)
    if (derived) {
      return derived.asset
    }
    const exp = this.resolveExportAsset(assetId)
    if (exp) {
      return exp.asset
    }
    const row = this.db
      .prepare(
        "SELECT asset_id, sha256, media_type, byte_length FROM assets WHERE asset_id = ?",
      )
      .get(assetId) as
      | {
          asset_id: string
          sha256: string
          media_type: string
          byte_length: number
        }
      | undefined
    if (!row) return null
    return AssetRefSchema.parse({
      assetId: row.asset_id,
      sha256: row.sha256,
      mediaType: row.media_type,
      byteLength: row.byte_length,
    })
  }

  getAssetDiskPath(
    assetId: string,
  ): { asset: AssetRef; diskPath: string } | null {
    this.assertOpen()
    const derived = this.resolveDerivedObservationAsset(assetId)
    if (derived) {
      return { asset: derived.asset, diskPath: derived.diskPath }
    }
    const exp = this.resolveExportAsset(assetId)
    if (exp) {
      return { asset: exp.asset, diskPath: exp.diskPath }
    }
    const asset = this.getAssetMetadata(assetId)
    if (!asset) return null
    const diskPath = assetDiskPath(this.paths.rootDir, asset.sha256)
    return { asset, diskPath }
  }

  readAssetRange(
    assetId: string,
    start: number,
    end: number,
  ): ReadAssetRangeResult {
    this.assertOpen()
    const derived = this.resolveDerivedObservationAsset(assetId)
    const exp = derived ? null : this.resolveExportAsset(assetId)
    const asset = derived
      ? derived.asset
      : exp
        ? exp.asset
        : this.getAssetMetadata(assetId)
    if (!asset) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Asset "${assetId}" does not exist in workspace catalog.`,
        { details: { assetId } },
      )
    }
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end >= asset.byteLength
    ) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Requested byte range ${start}-${end} is out of bounds for asset length ${asset.byteLength}.`,
        {
          details: {
            assetId,
            start,
            end,
            totalByteLength: asset.byteLength,
          },
        },
      )
    }

    const diskPath = derived
      ? derived.diskPath
      : exp
        ? exp.diskPath
        : assetDiskPath(this.paths.rootDir, asset.sha256)
    if (!existsSync(diskPath)) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Referenced asset payload is missing from immutable storage.",
        {
          retryable: false,
          details: {
            assetId: asset.assetId,
            expectedSha256: asset.sha256,
            expectedByteLength: asset.byteLength,
            relativeRef: assetRelativeRef(asset.sha256),
            reason: "missing_file",
          },
        },
      )
    }

    const st = statSync(diskPath)
    if (st.size !== asset.byteLength) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Referenced asset byte length on disk disagrees with catalog metadata.",
        {
          retryable: false,
          details: {
            assetId: asset.assetId,
            expectedByteLength: asset.byteLength,
            actualByteLength: st.size,
            relativeRef: assetRelativeRef(asset.sha256),
          },
        },
      )
    }

    const length = end - start + 1
    const buf = Buffer.allocUnsafe(length)
    const fd = openSync(diskPath, "r")
    try {
      let offset = 0
      while (offset < length) {
        const nRead = readSync(fd, buf, offset, length - offset, start + offset)
        if (nRead <= 0) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            "Unexpected EOF while reading byte range from immutable asset.",
            { details: { assetId, start, end } },
          )
        }
        offset += nRead
      }
    } finally {
      closeSync(fd)
    }

    return {
      asset,
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      start,
      end,
      totalByteLength: asset.byteLength,
    }
  }

  readAsset(assetId: string): ReadAssetResult {
    this.assertOpen()
    const derived = this.resolveDerivedObservationAsset(assetId)
    if (derived) {
      if (!existsSync(derived.diskPath)) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          "Derived observation asset payload is missing from cache storage.",
          {
            retryable: true,
            details: {
              assetId: derived.asset.assetId,
              expectedSha256: derived.asset.sha256,
              reason: "missing_file",
            },
          },
        )
      }
      const rawBytes = readFileSync(derived.diskPath)
      const actualSha256 = sha256Bytes(rawBytes)
      if (
        rawBytes.byteLength !== derived.asset.byteLength ||
        actualSha256 !== derived.asset.sha256
      ) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          "Derived observation asset payload failed byte-length or SHA-256 verification.",
          {
            retryable: true,
            details: {
              assetId: derived.asset.assetId,
              expectedSha256: derived.asset.sha256,
              actualSha256,
              expectedByteLength: derived.asset.byteLength,
              actualByteLength: rawBytes.byteLength,
            },
          },
        )
      }
      return {
        asset: derived.asset,
        bytes: new Uint8Array(
          rawBytes.buffer,
          rawBytes.byteOffset,
          rawBytes.byteLength,
        ),
      }
    }

    const exp = this.resolveExportAsset(assetId)
    if (exp) {
      if (!existsSync(exp.diskPath)) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          "Export asset payload is missing from export storage.",
          {
            retryable: false,
            details: {
              assetId: exp.asset.assetId,
              expectedSha256: exp.asset.sha256,
              reason: "missing_file",
            },
          },
        )
      }
      const rawBytes = readFileSync(exp.diskPath)
      const actualSha256 = sha256Bytes(rawBytes)
      if (
        rawBytes.byteLength !== exp.asset.byteLength ||
        actualSha256 !== exp.asset.sha256
      ) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          "Export asset payload failed byte-length or SHA-256 verification.",
          {
            retryable: false,
            details: {
              assetId: exp.asset.assetId,
              expectedSha256: exp.asset.sha256,
              actualSha256,
              expectedByteLength: exp.asset.byteLength,
              actualByteLength: rawBytes.byteLength,
            },
          },
        )
      }
      return {
        asset: exp.asset,
        bytes: new Uint8Array(
          rawBytes.buffer,
          rawBytes.byteOffset,
          rawBytes.byteLength,
        ),
      }
    }

    const row = this.db
      .prepare(
        "SELECT asset_id, sha256, media_type, byte_length FROM assets WHERE asset_id = ?",
      )
      .get(assetId) as
      | {
          asset_id: string
          sha256: string
          media_type: string
          byte_length: number
        }
      | undefined

    if (!row) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Asset "${assetId}" does not exist in workspace catalog.`,
        { details: { assetId } },
      )
    }

    const diskPath = assetDiskPath(this.paths.rootDir, row.sha256)
    if (!existsSync(diskPath)) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Referenced asset payload is missing from immutable storage.",
        {
          retryable: false,
          details: {
            assetId: row.asset_id,
            expectedSha256: row.sha256,
            expectedByteLength: row.byte_length,
            relativeRef: assetRelativeRef(row.sha256),
            reason: "missing_file",
          },
          suggestions: [
            "Run workspace verification and restore the missing asset from a verified backup.",
          ],
        },
      )
    }

    const rawBytes = readFileSync(diskPath)
    const actualSha256 = sha256Bytes(rawBytes)
    if (
      rawBytes.byteLength !== row.byte_length ||
      actualSha256 !== row.sha256
    ) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Referenced asset payload failed byte-length or SHA-256 verification.",
        {
          retryable: false,
          details: {
            assetId: row.asset_id,
            expectedSha256: row.sha256,
            actualSha256,
            expectedByteLength: row.byte_length,
            actualByteLength: rawBytes.byteLength,
            relativeRef: assetRelativeRef(row.sha256),
            reason:
              rawBytes.byteLength !== row.byte_length
                ? "byte_length_mismatch"
                : "checksum_mismatch",
          },
          suggestions: [
            "Do not use this corrupted payload; restore the asset from a verified backup.",
          ],
        },
      )
    }

    return {
      asset: AssetRefSchema.parse({
        assetId: row.asset_id,
        sha256: row.sha256,
        mediaType: row.media_type,
        byteLength: row.byte_length,
      }),
      bytes: new Uint8Array(
        rawBytes.buffer,
        rawBytes.byteOffset,
        rawBytes.byteLength,
      ),
    }
  }

  readRevisionAsset(ref: ArtifactRef, role?: string): ReadAssetResult {
    this.assertOpen()
    const revision = this.getRevision(ref)
    if (!revision) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Revision ${ref.id}@${ref.revision} does not exist.`,
        { details: { artifactRef: ref } },
      )
    }

    const binding = role
      ? revision.assetBindings.find((b) => b.role === role)
      : revision.assetBindings[0]
    if (!binding) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        role
          ? `Revision ${ref.id}@${ref.revision} has no asset with role "${role}".`
          : `Revision ${ref.id}@${ref.revision} has no bound assets.`,
        { details: { artifactRef: ref, ...(role ? { role } : {}) } },
      )
    }

    const result = this.readAsset(binding.asset.assetId)
    return {
      asset: binding.asset,
      bytes: result.bytes,
    }
  }

  listEvents(options?: {
    projectId?: string
    afterSequence?: number
    limit?: number
  }): WorkspaceEvent[] {
    this.assertOpen()
    const clauses: string[] = ["workspace_id = ?"]
    const params: Array<string | number> = [this.workspaceId]

    if (options?.projectId) {
      clauses.push("project_id = ?")
      params.push(options.projectId)
    }
    if (options?.afterSequence !== undefined) {
      clauses.push("sequence > ?")
      params.push(options.afterSequence)
    }

    const limitSql =
      options?.limit !== undefined ? `LIMIT ${Math.max(1, Math.trunc(options.limit))}` : ""

    const rows = this.db
      .prepare(
        `SELECT sequence, workspace_id, project_id, event_type, operation_id,
                artifact_id, artifact_revision, actor_id, payload_json, created_at
         FROM events
         WHERE ${clauses.join(" AND ")}
         ORDER BY sequence ASC
         ${limitSql}`,
      )
      .all(...params) as Array<{
      sequence: number
      workspace_id: string
      project_id: string | null
      event_type: string
      operation_id: string | null
      artifact_id: string | null
      artifact_revision: number | null
      actor_id: string
      payload_json: string
      created_at: string
    }>

    return rows.map((row) =>
      WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: row.sequence,
        workspaceId: row.workspace_id,
        projectId: row.project_id,
        eventType: row.event_type,
        operationId: row.operation_id,
        artifactRef:
          row.artifact_id !== null && row.artifact_revision !== null
            ? { id: row.artifact_id, revision: row.artifact_revision }
            : null,
        actorId: row.actor_id,
        payload: JSON.parse(row.payload_json) as Record<string, unknown>,
        createdAt: row.created_at,
      }),
    )
  }

  subscribeEvents(listener: (event: WorkspaceEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  subscribeRunEvents(
    runId: string,
    listener: (event: ResearchRunEventRecord) => void,
  ): () => void {
    let set = this.runEventListeners.get(runId)
    if (!set) {
      set = new Set()
      this.runEventListeners.set(runId, set)
    }
    set.add(listener)
    return () => {
      const current = this.runEventListeners.get(runId)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) {
        this.runEventListeners.delete(runId)
      }
    }
  }

  private emitRunEventToListeners(event: ResearchRunEventRecord): void {
    const listeners = this.runEventListeners.get(event.runId)
    if (!listeners || listeners.size === 0) return
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
        // isolate subscriber callback failures from store commits
      }
    }
  }

  private emitEventToListeners(event: WorkspaceEvent): void {
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event)
      } catch {
        // isolate subscriber callback failures from store commits
      }
    }
  }

  private insertEventRowInTx(input: {
    projectId?: string | null
    eventType: string
    operationId?: string | null
    artifactRef?: ArtifactRef | null
    actorId: string
    payload: Record<string, unknown>
    createdAt: string
  }): WorkspaceEvent {
    const res = this.db
      .prepare(
        `INSERT INTO events (
          workspace_id, project_id, event_type, operation_id,
          artifact_id, artifact_revision, actor_id, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.workspaceId,
        input.projectId ?? null,
        input.eventType,
        input.operationId ?? null,
        input.artifactRef?.id ?? null,
        input.artifactRef?.revision ?? null,
        input.actorId,
        JSON.stringify(input.payload),
        input.createdAt,
      )

    return WorkspaceEventSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      sequence: Number(res.lastInsertRowid),
      workspaceId: this.workspaceId,
      projectId: input.projectId ?? null,
      eventType: input.eventType,
      operationId: input.operationId ?? null,
      artifactRef: input.artifactRef ?? null,
      actorId: input.actorId,
      payload: input.payload,
      createdAt: input.createdAt,
    })
  }

  appendEvent(input: {
    projectId?: string | null
    eventType: string
    operationId?: string | null
    artifactRef?: ArtifactRef | null
    actorId: string
    payload: Record<string, unknown>
  }): WorkspaceEvent {
    this.assertOpen()
    const createdAt = this.nowFn()
    let evt!: WorkspaceEvent
    this.db.exec("BEGIN IMMEDIATE;")
    try {
      evt = this.insertEventRowInTx({
        ...input,
        createdAt,
      })
      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      throw err
    }
    this.emitEventToListeners(evt)
    return evt
  }

  getLatestEventSequence(): number {
    this.assertOpen()
    const row = this.db
      .prepare(
        "SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM events WHERE workspace_id = ?",
      )
      .get(this.workspaceId) as { max_seq?: number } | undefined
    return row?.max_seq ?? 0
  }

  getEventSequenceWindow(retentionLimit?: number): {
    earliestRetainedSeq: number
    latestSeq: number
    totalCount: number
  } {
    this.assertOpen()
    const stats = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt, COALESCE(MIN(sequence), 0) AS min_seq, COALESCE(MAX(sequence), 0) AS max_seq FROM events WHERE workspace_id = ?",
      )
      .get(this.workspaceId) as
      | { cnt?: number; min_seq?: number; max_seq?: number }
      | undefined
    const totalCount = stats?.cnt ?? 0
    const latestSeq = stats?.max_seq ?? 0
    if (totalCount === 0) {
      return { earliestRetainedSeq: 0, latestSeq: 0, totalCount: 0 }
    }
    if (
      retentionLimit !== undefined &&
      Number.isInteger(retentionLimit) &&
      retentionLimit > 0 &&
      totalCount > retentionLimit
    ) {
      const offset = totalCount - retentionLimit
      const row = this.db
        .prepare(
          "SELECT sequence FROM events WHERE workspace_id = ? ORDER BY sequence ASC LIMIT 1 OFFSET ?",
        )
        .get(this.workspaceId, offset) as { sequence?: number } | undefined
      return {
        earliestRetainedSeq: row?.sequence ?? stats?.min_seq ?? 1,
        latestSeq,
        totalCount,
      }
    }
    return {
      earliestRetainedSeq: stats?.min_seq ?? 1,
      latestSeq,
      totalCount,
    }
  }

  getArtifactLatestRevision(artifactId: string): number {
    this.assertOpen()
    const row = this.db
      .prepare(
        "SELECT latest_revision FROM artifacts WHERE artifact_id = ? AND workspace_id = ?",
      )
      .get(artifactId, this.workspaceId) as { latest_revision?: number } | undefined
    return row?.latest_revision ?? 0
  }

  findOperationReceipt(key: {
    scopeKey?: string
    projectId?: string
    actorId: string
    operationName: string
    idempotencyKey: string
  }): OperationReceipt | null {
    this.assertOpen()
    const row = this.findOperationReceiptRow(key)
    if (!row) return null
    return this.rowToOperationReceipt(row, false)
  }

  recordSyncOperationReceipt(input: {
    scopeKey?: string
    projectId: string | null
    actorId: string
    operationName: string
    operationVersion: string
    idempotencyKey: string
    inputHash: string
    result: Record<string, unknown>
  }): { receipt: OperationReceipt; replayed: boolean } {
    this.assertOpen()
    const projectId =
      input.projectId !== null
        ? assertSafeSegment(input.projectId, "projectId")
        : null
    const rawScopeKey = input.scopeKey ?? projectId ?? WORKSPACE_SCOPE_SENTINEL
    const scopeKey =
      rawScopeKey === WORKSPACE_SCOPE_SENTINEL
        ? WORKSPACE_SCOPE_SENTINEL
        : assertSafeSegment(rawScopeKey, "scopeKey")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const now = this.nowFn()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existing = this.findOperationReceiptRow({
        scopeKey,
        projectId: projectId ?? undefined,
        actorId,
        operationName: input.operationName,
        idempotencyKey: input.idempotencyKey,
      })
      if (existing) {
        this.db.exec("ROLLBACK;")
        if (existing.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${input.idempotencyKey}" was already used with different canonical input parameters.`,
            {
              retryable: false,
              details: {
                operationName: input.operationName,
                idempotencyKey: input.idempotencyKey,
                existingOperationId: existing.operation_id,
              },
              suggestions: [
                "Use a new idempotencyKey for modified inputs, or retry with the exact original input payload.",
              ],
            },
          )
        }
        return {
          receipt: this.rowToOperationReceipt(existing, true),
          replayed: true,
        }
      }

      if (projectId !== null) {
        const projectRow = this.db
          .prepare("SELECT project_id FROM projects WHERE project_id = ?")
          .get(projectId) as { project_id: string } | undefined
        if (!projectRow) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Project "${projectId}" does not exist in workspace "${this.workspaceId}".`,
            {
              details: { workspaceId: this.workspaceId, projectId },
              suggestions: [
                "Create the project before recording operation receipts into it.",
              ],
            },
          )
        }
      }

      this.insertOperationRowInTx({
        operationId,
        scopeKey,
        projectId,
        actorId,
        operationName: input.operationName,
        operationVersion: input.operationVersion,
        idempotencyKey: input.idempotencyKey,
        inputHash: input.inputHash,
        artifactId: null,
        artifactRevision: null,
        resultJson: JSON.stringify(input.result),
        createdAt: now,
        completedAt: now,
      })

      this.db.exec("COMMIT;")

      const receipt = OperationReceiptSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        operationId,
        operationName: input.operationName,
        operationVersion: input.operationVersion,
        workspaceId: this.workspaceId,
        projectId: projectId ?? scopeKey,
        actorId,
        idempotencyKey: input.idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: null,
        result: input.result,
        error: null,
        replayed: false,
        createdAt: now,
        completedAt: now,
      })
      return { receipt, replayed: false }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to record synchronous operation receipt.",
        { cause: err },
      )
    }
  }

  private getJobSelectColumns(): string {
    if (this.schemaUserVersion >= 12) {
      return `job_id, workspace_id, scope_key, project_id, operation_name, status, staging_op_id,
         pinned_assets_json, input_json, result_json, error_json, created_at, updated_at,
         actor_id, operation_version, idempotency_key, input_hash, progress_json,
         operation_id, receipt_json, completed_at`
    }
    return this.schemaUserVersion >= 3
      ? `job_id, workspace_id, project_id, operation_name, status, staging_op_id,
         pinned_assets_json, input_json, result_json, error_json, created_at, updated_at,
         actor_id, operation_version, idempotency_key, input_hash, progress_json,
         operation_id, receipt_json, completed_at`
      : `job_id, workspace_id, project_id, operation_name, status, staging_op_id,
         pinned_assets_json, input_json, result_json, error_json, created_at, updated_at`
  }

  private hydrateJobRow(row: RawJobRow): JobRecord {
    const progress = row.progress_json
      ? JobProgressSchema.parse(JSON.parse(row.progress_json))
      : null
    const receipt = row.receipt_json
      ? OperationReceiptSchema.parse(JSON.parse(row.receipt_json))
      : null
    const result = row.result_json
      ? (JSON.parse(row.result_json) as Record<string, unknown>)
      : null
    const error = row.error_json
      ? (JSON.parse(row.error_json) as Record<string, unknown>)
      : null

    return JobRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      jobId: row.job_id,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      actorId: row.actor_id || "system",
      operationId: row.operation_name,
      operationName: row.operation_name,
      operationVersion: row.operation_version || "1.0.0",
      idempotencyKey: row.idempotency_key ?? null,
      inputHash: row.input_hash ?? null,
      status: JobStatusSchema.parse(row.status),
      progress,
      result,
      receipt,
      error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at ?? null,
    })
  }

  private selectJobRow(jobId: string): RawJobRow | undefined {
    return this.db
      .prepare(`SELECT ${this.getJobSelectColumns()} FROM jobs WHERE job_id = ?`)
      .get(jobId) as RawJobRow | undefined
  }

  getJob(jobId: string): JobRecord | null {
    this.assertOpen()
    const row = this.selectJobRow(jobId)
    return row ? this.hydrateJobRow(row) : null
  }

  listJobs(options?: {
    projectId?: string
    projectIds?: readonly string[]
    statuses?: JobStatus[]
    limit?: number
  }): JobRecord[] {
    this.assertOpen()
    if (options?.projectIds !== undefined && options.projectIds.length === 0) {
      return []
    }
    const clauses: string[] = ["workspace_id = ?"]
    const params: Array<string | number> = [this.workspaceId]
    if (options?.projectId) {
      clauses.push("project_id = ?")
      params.push(options.projectId)
    } else if (options?.projectIds && options.projectIds.length > 0) {
      const ph = options.projectIds.map(() => "?").join(", ")
      clauses.push(`project_id IN (${ph})`)
      params.push(...options.projectIds)
    }
    if (options?.statuses && options.statuses.length > 0) {
      const ph = options.statuses.map(() => "?").join(", ")
      clauses.push(`status IN (${ph})`)
      params.push(...options.statuses)
    }
    const limitSql =
      options?.limit !== undefined
        ? `LIMIT ${Math.max(1, Math.trunc(options.limit))}`
        : ""
    const rows = this.db
      .prepare(
        `SELECT ${this.getJobSelectColumns()}
         FROM jobs
         WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC, job_id DESC
         ${limitSql}`,
      )
      .all(...params) as unknown as RawJobRow[]
    return rows.map((r) => this.hydrateJobRow(r))
  }

  enqueueOperationJob(
    input: EnqueueOperationJobInput,
  ): { job: JobRecord; replayed: boolean; stagingOpId: string } {
    this.assertOpen()
    if (this.schemaUserVersion < 3) {
      throw new CoreStoreError(
        "UNSUPPORTED_OPERATION",
        "Operation job lifecycle requires workspace schema version >= 3.",
      )
    }
    const projectId =
      input.projectId !== null
        ? assertSafeSegment(input.projectId, "projectId")
        : null
    if (projectId === null && this.schemaUserVersion < 12) {
      throw new CoreStoreError(
        "UNSUPPORTED_OPERATION",
        "Workspace-scoped async jobs require workspace schema version >= 12.",
      )
    }
    const scopeKey = projectId ?? WORKSPACE_SCOPE_SENTINEL
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const jobId = input.jobId
      ? assertSafeSegment(input.jobId, "jobId")
      : `job-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    const stagingOpId = input.stagingOpId
      ? assertSafeSegment(input.stagingOpId, "stagingOpId")
      : `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const pinnedAssetIds = [...new Set(input.pinnedAssetIds ?? [])]
    const now = this.nowFn()
    const initialProgress: JobProgress = JobProgressSchema.parse({
      percent: 0,
      phase: "queued",
      message: "Job accepted and queued for execution.",
      updatedAt: now,
    })

    let emittedEvent: WorkspaceEvent | null = null
    let resultJob!: JobRecord
    let replayed = false
    let effectiveStagingOpId = stagingOpId
    let retryJobId: string | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      // D03 step 2: check existing idempotent job BEFORE checking expectedLatestRevision!
      if (input.idempotencyKey) {
        const existingJobRow = (
          this.schemaUserVersion >= 12
            ? this.db
                .prepare(
                  `SELECT ${this.getJobSelectColumns()}
                   FROM jobs
                   WHERE workspace_id = ?
                     AND scope_key = ?
                     AND actor_id = ?
                     AND operation_name = ?
                     AND idempotency_key = ?`,
                )
                .get(
                  this.workspaceId,
                  scopeKey,
                  actorId,
                  input.operationId,
                  input.idempotencyKey,
                )
            : this.db
                .prepare(
                  `SELECT ${this.getJobSelectColumns()}
                   FROM jobs
                   WHERE workspace_id = ?
                     AND project_id = ?
                     AND actor_id = ?
                     AND operation_name = ?
                     AND idempotency_key = ?`,
                )
                .get(
                  this.workspaceId,
                  projectId!,
                  actorId,
                  input.operationId,
                  input.idempotencyKey,
                )
        ) as RawJobRow | undefined

        if (existingJobRow) {
          if (
            input.inputHash &&
            existingJobRow.input_hash &&
            existingJobRow.input_hash !== input.inputHash
          ) {
            this.db.exec("ROLLBACK;")
            throw new CoreStoreError(
              "IDEMPOTENCY_CONFLICT",
              `Idempotency key "${input.idempotencyKey}" for operation "${input.operationId}" was already used with different input parameters.`,
              {
                retryable: false,
                details: {
                  operationId: input.operationId,
                  idempotencyKey: input.idempotencyKey,
                  existingJobId: existingJobRow.job_id,
                },
                suggestions: [
                  "Use a new idempotencyKey for modified inputs, or retry with the exact original input.",
                ],
              },
            )
          }

          let parsedErrRetryable = false
          if (existingJobRow.error_json) {
            try {
              const errObj = JSON.parse(existingJobRow.error_json) as {
                retryable?: unknown
              }
              parsedErrRetryable = errObj?.retryable === true
            } catch {
              parsedErrRetryable = false
            }
          }

          const existingReceipt = this.findOperationReceiptRow({
            scopeKey,
            projectId: projectId ?? undefined,
            actorId,
            operationName: input.operationId,
            idempotencyKey: input.idempotencyKey,
          })

          const canRetryInterrupted =
            !existingReceipt &&
            (existingJobRow.status === "cancelled" ||
              (existingJobRow.status === "failed" && parsedErrRetryable))

          if (!canRetryInterrupted) {
            this.db.exec("ROLLBACK;")
            return {
              job: this.hydrateJobRow(existingJobRow),
              replayed: true,
              stagingOpId: existingJobRow.staging_op_id ?? stagingOpId,
            }
          }

          retryJobId = existingJobRow.job_id
        }
      }

      if (projectId !== null) {
        const projectRow = this.db
          .prepare("SELECT project_id FROM projects WHERE project_id = ?")
          .get(projectId) as { project_id: string } | undefined
        if (!projectRow) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Project "${projectId}" does not exist in workspace "${this.workspaceId}".`,
            {
              details: { workspaceId: this.workspaceId, projectId },
              suggestions: ["Create the project before submitting jobs into it."],
            },
          )
        }
      }

      // D03 step 3: validate new-request revision preconditions ONLY for genuinely new submissions
      if (
        input.expectedLatestRevision !== undefined &&
        input.targetArtifactId
      ) {
        const artifactRow = this.db
          .prepare(
            "SELECT latest_revision FROM artifacts WHERE artifact_id = ? AND workspace_id = ?",
          )
          .get(input.targetArtifactId, this.workspaceId) as
          | { latest_revision: number }
          | undefined
        const actualLatest = artifactRow?.latest_revision ?? 0
        if (actualLatest !== input.expectedLatestRevision) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Artifact "${input.targetArtifactId}" is at revision ${actualLatest}, expected ${input.expectedLatestRevision}.`,
            {
              retryable: false,
              details: {
                artifactId: input.targetArtifactId,
                expectedLatestRevision: input.expectedLatestRevision,
                actualLatestRevision: actualLatest,
              },
              suggestions: [
                "Inspect the latest artifact revision and resubmit with an updated expectedLatestRevision.",
              ],
            },
          )
        }
      }

      // D03 step 3b: validate operation-specific preconditions ONLY for genuinely new submissions
      input.beforeEnqueue?.()

      const activeJobId = retryJobId ?? jobId
      if (retryJobId) {
        this.db
          .prepare(
            `UPDATE jobs
             SET status = 'queued',
                 staging_op_id = ?,
                 pinned_assets_json = ?,
                 input_json = ?,
                 result_json = NULL,
                 error_json = NULL,
                 receipt_json = NULL,
                 progress_json = ?,
                 operation_id = ?,
                 completed_at = NULL,
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(
            stagingOpId,
            JSON.stringify(pinnedAssetIds),
            input.input ? JSON.stringify(input.input) : null,
            JSON.stringify(initialProgress),
            stagingOpId,
            now,
            activeJobId,
          )
        this.db
          .prepare("DELETE FROM job_asset_pins WHERE job_id = ?")
          .run(activeJobId)
      } else if (this.schemaUserVersion >= 12) {
        this.db
          .prepare(
            `INSERT INTO jobs (
              job_id, workspace_id, scope_key, project_id, operation_name, status,
              staging_op_id, pinned_assets_json, input_json, created_at, updated_at,
              actor_id, operation_version, idempotency_key, input_hash, progress_json,
              operation_id, receipt_json, completed_at
            ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
          )
          .run(
            activeJobId,
            this.workspaceId,
            scopeKey,
            projectId,
            input.operationId,
            stagingOpId,
            JSON.stringify(pinnedAssetIds),
            input.input ? JSON.stringify(input.input) : null,
            now,
            now,
            actorId,
            input.operationVersion,
            input.idempotencyKey ?? null,
            input.inputHash ?? null,
            JSON.stringify(initialProgress),
            stagingOpId,
          )
      } else {
        this.db
          .prepare(
            `INSERT INTO jobs (
              job_id, workspace_id, project_id, operation_name, status,
              staging_op_id, pinned_assets_json, input_json, created_at, updated_at,
              actor_id, operation_version, idempotency_key, input_hash, progress_json,
              operation_id, receipt_json, completed_at
            ) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
          )
          .run(
            activeJobId,
            this.workspaceId,
            projectId!,
            input.operationId,
            stagingOpId,
            JSON.stringify(pinnedAssetIds),
            input.input ? JSON.stringify(input.input) : null,
            now,
            now,
            actorId,
            input.operationVersion,
            input.idempotencyKey ?? null,
            input.inputHash ?? null,
            JSON.stringify(initialProgress),
            stagingOpId,
          )
      }

      const pinStmt = this.db.prepare(
        "INSERT OR IGNORE INTO job_asset_pins (job_id, asset_id) VALUES (?, ?)",
      )
      for (const assetId of pinnedAssetIds) {
        pinStmt.run(activeJobId, assetId)
      }

      emittedEvent = this.insertEventRowInTx({
        projectId,
        eventType: "job.queued",
        operationId: input.operationId,
        actorId,
        payload: {
          jobId: activeJobId,
          operationId: input.operationId,
          operationVersion: input.operationVersion,
          status: "queued",
          progress: initialProgress,
          ...(retryJobId ? { retried: true } : {}),
        },
        createdAt: now,
      })

      const inserted = this.selectJobRow(activeJobId)!
      resultJob = this.hydrateJobRow(inserted)
      effectiveStagingOpId = stagingOpId
      replayed = false

      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to persist queued operation job.",
        { cause: err },
      )
    }

    if (emittedEvent) {
      this.emitEventToListeners(emittedEvent)
    }

    return { job: resultJob, replayed, stagingOpId: effectiveStagingOpId }
  }

  transitionJobState(
    jobId: string,
    expectedFrom: readonly JobStatus[],
    nextStatus: JobStatus,
    options?: {
      progress?: JobProgress
      eventType?: string
      actorId?: string
      eventPayload?: Record<string, unknown>
    },
  ): { transitioned: boolean; job: JobRecord } {
    this.assertOpen()
    const validNext = JobStatusSchema.parse(nextStatus)
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null
    let transitioned = false
    let job!: JobRecord

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existing = this.selectJobRow(jobId)
      if (!existing) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Job "${jobId}" does not exist.`,
          { details: { jobId } },
        )
      }
      const currentStatus = JobStatusSchema.parse(existing.status)
      if (expectedFrom.includes(currentStatus)) {
        const progressJson = options?.progress
          ? JSON.stringify(JobProgressSchema.parse(options.progress))
          : existing.progress_json ?? null
        this.db
          .prepare(
            "UPDATE jobs SET status = ?, progress_json = ?, updated_at = ? WHERE job_id = ?",
          )
          .run(validNext, progressJson, now, jobId)
        transitioned = true
        if (options?.eventType) {
          emittedEvent = this.insertEventRowInTx({
            projectId: existing.project_id,
            eventType: options.eventType,
            operationId: existing.operation_name,
            actorId: options.actorId ?? existing.actor_id ?? "system",
            payload: {
              jobId,
              operationId: existing.operation_name,
              status: validNext,
              ...(options.progress ? { progress: options.progress } : {}),
              ...(options.eventPayload ?? {}),
            },
            createdAt: now,
          })
        }
      }
      job = this.hydrateJobRow(this.selectJobRow(jobId)!)
      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      throw err
    }

    if (emittedEvent) {
      this.emitEventToListeners(emittedEvent)
    }

    return { transitioned, job }
  }

  updateJobProgress(
    jobId: string,
    progressInput: Omit<JobProgress, "updatedAt"> & { updatedAt?: string },
    actorId?: string,
  ): JobRecord | null {
    this.assertOpen()
    const now = progressInput.updatedAt ?? this.nowFn()
    const progress = JobProgressSchema.parse({
      ...progressInput,
      updatedAt: now,
    })
    let emittedEvent: WorkspaceEvent | null = null
    let updatedJob: JobRecord | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existing = this.selectJobRow(jobId)
      if (!existing) {
        this.db.exec("ROLLBACK;")
        return null
      }
      const status = JobStatusSchema.parse(existing.status)
      if (
        status === "queued" ||
        status === "running" ||
        status === "validating"
      ) {
        this.db
          .prepare(
            "UPDATE jobs SET progress_json = ?, updated_at = ? WHERE job_id = ?",
          )
          .run(JSON.stringify(progress), now, jobId)
        emittedEvent = this.insertEventRowInTx({
          projectId: existing.project_id,
          eventType: "job.progress",
          operationId: existing.operation_name,
          actorId: actorId ?? existing.actor_id ?? "system",
          payload: {
            jobId,
            operationId: existing.operation_name,
            status,
            progress,
          },
          createdAt: now,
        })
      }
      updatedJob = this.hydrateJobRow(this.selectJobRow(jobId)!)
      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      throw err
    }

    if (emittedEvent) {
      this.emitEventToListeners(emittedEvent)
    }
    return updatedJob
  }

  pinJobAssets(jobId: string, assetIds: readonly string[]): void {
    this.assertOpen()
    const uniqueIds = [...new Set(assetIds.filter((id) => id.trim().length > 0))]
    if (uniqueIds.length === 0) return

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existing = this.selectJobRow(jobId)
      if (!existing) {
        this.db.exec("ROLLBACK;")
        return
      }
      if (
        existing.status === "succeeded" ||
        existing.status === "failed" ||
        existing.status === "cancelled"
      ) {
        this.db.exec("ROLLBACK;")
        return
      }
      const insertPin = this.db.prepare(
        "INSERT OR IGNORE INTO job_asset_pins (job_id, asset_id) VALUES (?, ?)",
      )
      for (const assetId of uniqueIds) {
        insertPin.run(jobId, assetId)
      }
      const existingPinned = this.getJobPinnedAssetIdsInTx(jobId)
      this.db
        .prepare("UPDATE jobs SET pinned_assets_json = ? WHERE job_id = ?")
        .run(JSON.stringify(existingPinned), jobId)
      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      throw err
    }
  }

  private getJobPinnedAssetIdsInTx(jobId: string): string[] {
    const rows = this.db
      .prepare(
        "SELECT asset_id FROM job_asset_pins WHERE job_id = ? ORDER BY asset_id ASC",
      )
      .all(jobId) as Array<{ asset_id: string }>
    return rows.map((r) => r.asset_id)
  }

  getJobPinnedAssetIds(jobId: string): string[] {
    this.assertOpen()
    return this.getJobPinnedAssetIdsInTx(jobId)
  }

  requestJobCancellation(
    jobId: string,
    actorId: string,
    options?: {
      reason?: string
      message?: string
      details?: Record<string, unknown>
    },
  ): { job: JobRecord; previousStatus: JobStatus } {
    this.assertOpen()
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null
    let previousStatus!: JobStatus
    let resultJob!: JobRecord
    let stagingToClean: string | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existing = this.selectJobRow(jobId)
      if (!existing) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Job "${jobId}" does not exist.`,
          { details: { jobId } },
        )
      }
      previousStatus = JobStatusSchema.parse(existing.status)

      // Cancellation-vs-commit rule: if already succeeded, return committed receipt untouched!
      if (
        previousStatus === "succeeded" ||
        previousStatus === "failed" ||
        previousStatus === "cancelled" ||
        previousStatus === "cancelling"
      ) {
        resultJob = this.hydrateJobRow(existing)
        this.db.exec("COMMIT;")
        return { job: resultJob, previousStatus }
      }

      if (previousStatus === "queued") {
        const cancelError: ApiError = {
          code: "CANCELLED",
          message:
            options?.message ?? "Job was cancelled before execution started.",
          details: {
            jobId,
            ...(options?.reason ? { reason: options.reason } : {}),
            ...(options?.details ?? {}),
          },
          retryable: false,
        }
        this.db
          .prepare(
            "UPDATE jobs SET status = 'cancelled', error_json = ?, completed_at = ?, updated_at = ? WHERE job_id = ?",
          )
          .run(JSON.stringify(cancelError), now, now, jobId)
        this.db
          .prepare("DELETE FROM job_asset_pins WHERE job_id = ?")
          .run(jobId)
        emittedEvent = this.insertEventRowInTx({
          projectId: existing.project_id,
          eventType: "job.cancelled",
          operationId: existing.operation_name,
          actorId,
          payload: {
            jobId,
            operationId: existing.operation_name,
            status: "cancelled",
            ...(options?.reason ? { reason: options.reason } : {}),
            ...(options?.details ?? {}),
          },
          createdAt: now,
        })
        stagingToClean = existing.staging_op_id
      } else {
        this.db
          .prepare(
            "UPDATE jobs SET status = 'cancelling', updated_at = ? WHERE job_id = ?",
          )
          .run(now, jobId)
        emittedEvent = this.insertEventRowInTx({
          projectId: existing.project_id,
          eventType: "job.cancelling",
          operationId: existing.operation_name,
          actorId,
          payload: {
            jobId,
            operationId: existing.operation_name,
            status: "cancelling",
            ...(options?.reason ? { reason: options.reason } : {}),
          },
          createdAt: now,
        })
      }

      resultJob = this.hydrateJobRow(this.selectJobRow(jobId)!)
      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      throw err
    }

    if (stagingToClean) {
      tryRemoveDir(stagingDirPath(this.paths.rootDir, stagingToClean))
    }
    if (emittedEvent) {
      this.emitEventToListeners(emittedEvent)
    }
    if (resultJob.status === "cancelled") {
      this.tryFinalizeCancellingRunsForJob(jobId, actorId)
    }

    return { job: resultJob, previousStatus }
  }

  finalizeJobCancelled(
    jobId: string,
    actorId: string,
    options?: {
      reason?: string
      message?: string
      details?: Record<string, unknown>
    },
  ): JobRecord {
    this.assertOpen()
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null
    let resultJob!: JobRecord
    let stagingToClean: string | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existing = this.selectJobRow(jobId)
      if (!existing) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Job "${jobId}" does not exist.`,
          { details: { jobId } },
        )
      }
      const status = JobStatusSchema.parse(existing.status)
      if (status === "succeeded" || status === "failed" || status === "cancelled") {
        resultJob = this.hydrateJobRow(existing)
        this.db.exec("COMMIT;")
        return resultJob
      }

      const cancelError: ApiError = {
        code: "CANCELLED",
        message:
          options?.message ??
          "Job was cancelled before commit; no artifacts were published.",
        details: {
          jobId,
          ...(options?.reason ? { reason: options.reason } : {}),
          ...(options?.details ?? {}),
        },
        retryable: false,
      }
      this.db
        .prepare(
          "UPDATE jobs SET status = 'cancelled', error_json = ?, completed_at = ?, updated_at = ? WHERE job_id = ?",
        )
        .run(JSON.stringify(cancelError), now, now, jobId)
      this.db
        .prepare("DELETE FROM job_asset_pins WHERE job_id = ?")
        .run(jobId)
      emittedEvent = this.insertEventRowInTx({
        projectId: existing.project_id,
        eventType: "job.cancelled",
        operationId: existing.operation_name,
        actorId,
        payload: {
          jobId,
          operationId: existing.operation_name,
          status: "cancelled",
          ...(options?.reason ? { reason: options.reason } : {}),
          ...(options?.details ?? {}),
        },
        createdAt: now,
      })
      stagingToClean = existing.staging_op_id
      resultJob = this.hydrateJobRow(this.selectJobRow(jobId)!)
      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      throw err
    }

    if (stagingToClean) {
      tryRemoveDir(stagingDirPath(this.paths.rootDir, stagingToClean))
    }
    if (emittedEvent) {
      this.emitEventToListeners(emittedEvent)
    }
    if (resultJob.status === "cancelled") {
      this.tryFinalizeCancellingRunsForJob(jobId, actorId)
    }
    return resultJob
  }

  failJob(jobId: string, error: ApiError, actorId: string): JobRecord {
    this.assertOpen()
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null
    let resultJob!: JobRecord
    let stagingToClean: string | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existing = this.selectJobRow(jobId)
      if (!existing) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Job "${jobId}" does not exist.`,
          { details: { jobId } },
        )
      }
      const status = JobStatusSchema.parse(existing.status)
      if (status === "succeeded" || status === "failed" || status === "cancelled") {
        resultJob = this.hydrateJobRow(existing)
        this.db.exec("COMMIT;")
        return resultJob
      }
      if (status === "cancelling") {
        this.db.exec("ROLLBACK;")
        return this.finalizeJobCancelled(jobId, actorId)
      }

      this.db
        .prepare(
          "UPDATE jobs SET status = 'failed', error_json = ?, completed_at = ?, updated_at = ? WHERE job_id = ?",
        )
        .run(JSON.stringify(error), now, now, jobId)
      this.db
        .prepare("DELETE FROM job_asset_pins WHERE job_id = ?")
        .run(jobId)
      emittedEvent = this.insertEventRowInTx({
        projectId: existing.project_id,
        eventType: "job.failed",
        operationId: existing.operation_name,
        actorId,
        payload: {
          jobId,
          operationId: existing.operation_name,
          status: "failed",
          error,
        },
        createdAt: now,
      })
      stagingToClean = existing.staging_op_id
      resultJob = this.hydrateJobRow(this.selectJobRow(jobId)!)
      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      throw err
    }

    if (stagingToClean) {
      tryRemoveDir(stagingDirPath(this.paths.rootDir, stagingToClean))
    }
    if (emittedEvent) {
      this.emitEventToListeners(emittedEvent)
    }
    if (resultJob.status === "failed") {
      this.tryFinalizeCancellingRunsForJob(jobId, actorId)
    }
    return resultJob
  }

  completeJobWithStagedArtifact(
    input: CompleteJobWithStagedArtifactInput,
  ): { committed: boolean; job: JobRecord; revision?: RevisionRecord } {
    this.assertOpen()
    const stagingOpId = assertSafeSegment(input.stagingOpId, "stagingOpId")
    const stagedFileName = assertSafeSegment(input.stagedFileName, "stagedFileName")
    const expectedSha256 = normalizeSha256(input.expectedSha256, "expectedSha256")
    const mediaType = validateMediaType(input.mediaType)
    const assetRole = assertSafeSegment(input.assetRole ?? "primary", "assetRole")
    const kind = ArtifactKindSchema.parse(input.kind)

    const stageDir = stagingDirPath(this.paths.rootDir, stagingOpId)
    const stagedPath = resolveContainedPath(
      this.paths.rootDir,
      "staging",
      stagingOpId,
      stagedFileName,
    )

    // Pre-check cancellation before touching immutable asset directory
    const preJob = this.selectJobRow(input.jobId)
    if (!preJob) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Job "${input.jobId}" does not exist.`,
        { details: { jobId: input.jobId } },
      )
    }
    if (preJob.status === "cancelling" || preJob.status === "cancelled") {
      tryRemoveDir(stageDir)
      return {
        committed: false,
        job: this.finalizeJobCancelled(input.jobId, input.actorId),
      }
    }

    // Re-verify live authorization BEFORE moving staged bytes into immutable storage
    if (input.assertPublishAuthorized) {
      try {
        input.assertPublishAuthorized()
      } catch (err) {
        tryRemoveDir(stageDir)
        throw err
      }
    }

    if (!existsSync(stagedPath)) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Worker did not produce the declared staged output artifact.",
        { details: { jobId: input.jobId, stagedFileName } },
      )
    }

    const stagedStat = statSync(stagedPath)
    const stagedBytes = readFileSync(stagedPath)
    const actualSha256 = sha256Bytes(stagedBytes)
    if (
      stagedStat.size !== input.expectedByteLength ||
      stagedBytes.byteLength !== input.expectedByteLength ||
      actualSha256 !== expectedSha256
    ) {
      tryRemoveDir(stageDir)
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Staged worker output failed independent byte-length or SHA-256 verification.",
        {
          details: {
            jobId: input.jobId,
            expectedSha256,
            actualSha256,
            expectedByteLength: input.expectedByteLength,
            actualByteLength: stagedBytes.byteLength,
          },
        },
      )
    }

    // Move or deduplicate staged file into immutable assets/sha256/<ab>/<cd>/<sha256>
    const targetAssetPath = assetDiskPath(this.paths.rootDir, actualSha256)
    const targetParentDir = resolveContainedPath(
      this.paths.rootDir,
      "assets",
      "sha256",
      actualSha256.slice(0, 2),
      actualSha256.slice(2, 4),
    )
    mkdirSync(targetParentDir, { recursive: true })
    let createdNewPhysicalFile = false
    if (existsSync(targetAssetPath)) {
      const existingBytes = readFileSync(targetAssetPath)
      if (
        existingBytes.byteLength !== stagedBytes.byteLength ||
        sha256Bytes(existingBytes) !== actualSha256
      ) {
        tryRemoveDir(stageDir)
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          "Existing content-addressed asset failed checksum during job publish.",
        )
      }
      unlinkSync(stagedPath)
    } else {
      renameSync(stagedPath, targetAssetPath)
      createdNewPhysicalFile = true
    }

    const committedAt = this.nowFn()
    const emittedEvents: WorkspaceEvent[] = []
    let committedJob!: JobRecord
    let committedRevision: RevisionRecord | undefined
    let committed = false

    input.faults?.onBeforeCommitTransaction?.()

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const jobRow = this.selectJobRow(input.jobId)
      if (!jobRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Job "${input.jobId}" does not exist.`,
          { details: { jobId: input.jobId } },
        )
      }

      // Atomic cancellation-vs-commit check inside commit transaction!
      if (jobRow.status === "cancelling" || jobRow.status === "cancelled") {
        const cancelError: ApiError = {
          code: "CANCELLED",
          message: "Job cancellation raced with commit; publication aborted cleanly.",
          details: { jobId: input.jobId },
          retryable: false,
        }
        this.db
          .prepare(
            "UPDATE jobs SET status = 'cancelled', error_json = ?, completed_at = ?, updated_at = ? WHERE job_id = ?",
          )
          .run(JSON.stringify(cancelError), committedAt, committedAt, input.jobId)
        this.db
          .prepare("DELETE FROM job_asset_pins WHERE job_id = ?")
          .run(input.jobId)
        emittedEvents.push(
          this.insertEventRowInTx({
            projectId: jobRow.project_id,
            eventType: "job.cancelled",
            operationId: jobRow.operation_name,
            actorId: input.actorId,
            payload: {
              jobId: input.jobId,
              operationId: jobRow.operation_name,
              status: "cancelled",
            },
            createdAt: committedAt,
          }),
        )
        committedJob = this.hydrateJobRow(this.selectJobRow(input.jobId)!)
        this.db.exec("COMMIT;")
        committed = false
      } else {
        // Re-verify live authorization inside the atomic commit transaction
        input.assertPublishAuthorized?.()

        const projectId = jobRow.project_id
        if (!projectId) {
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            `Staged artifact job "${input.jobId}" is missing a required projectId.`,
          )
        }
        const operationId =
          jobRow.operation_id || `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
        const operationName = jobRow.operation_name
        const operationVersion = jobRow.operation_version || "1.0.0"
        const idempotencyKey = jobRow.idempotency_key || input.jobId
        const inputHash =
          jobRow.input_hash || sha256CanonicalJson({ jobId: input.jobId })
        const actorId = jobRow.actor_id || input.actorId

        const artifactId = input.artifactId
          ? assertSafeSegment(input.artifactId, "artifactId")
          : `art-${randomUUID().replaceAll("-", "").slice(0, 12)}`
        const existingArtifact = this.db
          .prepare(
            "SELECT artifact_id, project_id, latest_revision FROM artifacts WHERE artifact_id = ?",
          )
          .get(artifactId) as
          | { artifact_id: string; project_id: string; latest_revision: number }
          | undefined

        // Atomic publish-time expectedLatestRevision check (D03) inside BEGIN IMMEDIATE!
        const actualLatest = existingArtifact?.latest_revision ?? 0
        if (
          input.expectedLatestRevision !== undefined &&
          actualLatest !== input.expectedLatestRevision
        ) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Artifact "${artifactId}" is at revision ${actualLatest}, expected ${input.expectedLatestRevision}.`,
            {
              retryable: false,
              details: {
                artifactId,
                expectedLatestRevision: input.expectedLatestRevision,
                actualLatestRevision: actualLatest,
              },
              suggestions: [
                "Inspect the latest artifact revision and resubmit with an updated expectedLatestRevision.",
              ],
            },
          )
        }

        const assetId = assetIdFromSha256(actualSha256)
        const existingAsset = this.db
          .prepare("SELECT asset_id FROM assets WHERE sha256 = ?")
          .get(actualSha256) as { asset_id: string } | undefined
        const canonicalAssetId = existingAsset?.asset_id ?? assetId
        if (!existingAsset) {
          this.db
            .prepare(
              "INSERT INTO assets (asset_id, sha256, media_type, byte_length, created_at, verified_at) VALUES (?, ?, ?, ?, ?, ?)",
            )
            .run(
              canonicalAssetId,
              actualSha256,
              mediaType,
              stagedBytes.byteLength,
              committedAt,
              committedAt,
            )
        }

        let revisionNumber = 1
        let parentRevision: number | null = null
        if (existingArtifact) {
          if (existingArtifact.project_id !== projectId) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Artifact "${artifactId}" belongs to a different project.`,
            )
          }
          parentRevision = existingArtifact.latest_revision
          revisionNumber = existingArtifact.latest_revision + 1
          this.db
            .prepare(
              "UPDATE artifacts SET latest_revision = ?, name = ?, updated_at = ? WHERE artifact_id = ?",
            )
            .run(revisionNumber, input.name, committedAt, artifactId)
        } else {
          this.db
            .prepare(
              "INSERT INTO artifacts (artifact_id, workspace_id, project_id, kind, name, latest_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              artifactId,
              this.workspaceId,
              projectId,
              kind,
              input.name,
              revisionNumber,
              committedAt,
              committedAt,
            )
        }

        const provenance = ProvenanceSchema.parse({
          operationId,
          operationVersion,
          engineVersion: CORE_ENGINE_VERSION,
          parametersHash: inputHash,
          actorId,
          createdAt: committedAt,
        })
        const assetRef = AssetRefSchema.parse({
          assetId: canonicalAssetId,
          sha256: actualSha256,
          mediaType,
          byteLength: stagedBytes.byteLength,
        })
        const contentSha256 = sha256CanonicalJson({
          kind,
          payload: input.payload,
          assets: [
            {
              role: assetRole,
              sha256: actualSha256,
              byteLength: stagedBytes.byteLength,
              mediaType,
            },
          ],
        })

        this.db
          .prepare(
            `INSERT INTO revisions (
              artifact_id, revision, workspace_id, project_id, kind, name,
              parent_revision, restored_from_artifact_id, restored_from_revision,
              spatial_json, payload_json, provenance_json, content_sha256, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?)`,
          )
          .run(
            artifactId,
            revisionNumber,
            this.workspaceId,
            projectId,
            kind,
            input.name,
            parentRevision,
            JSON.stringify(input.payload),
            JSON.stringify(provenance),
            contentSha256,
            committedAt,
          )

        this.db
          .prepare(
            "INSERT INTO revision_assets (artifact_id, revision, role, asset_id, media_type) VALUES (?, ?, ?, ?, ?)",
          )
          .run(artifactId, revisionNumber, assetRole, canonicalAssetId, mediaType)

        const artifactRef: ArtifactRef = { id: artifactId, revision: revisionNumber }
        const revision = RevisionRecordSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: this.workspaceId,
          projectId,
          id: artifactId,
          revision: revisionNumber,
          kind,
          name: input.name,
          parentRevision,
          restoredFrom: null,
          sources: [],
          assets: [assetRef],
          assetBindings: [{ role: assetRole, asset: assetRef }],
          provenance,
          payload: input.payload,
          contentSha256,
        })

        const finalResult = input.buildResult({
          artifactRef,
          asset: assetRef,
          revision,
        })

        this.insertOperationRowInTx({
          operationId,
          scopeKey: projectId,
          projectId,
          actorId,
          operationName,
          operationVersion,
          idempotencyKey,
          inputHash,
          artifactId,
          artifactRevision: revisionNumber,
          resultJson: JSON.stringify(finalResult),
          createdAt: jobRow.created_at,
          completedAt: committedAt,
          replace: true,
        })

        const receipt = OperationReceiptSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          operationId,
          operationName,
          operationVersion,
          workspaceId: this.workspaceId,
          projectId,
          actorId,
          idempotencyKey,
          inputHash,
          status: "succeeded",
          artifactRef,
          result: finalResult,
          error: null,
          replayed: false,
          createdAt: jobRow.created_at,
          completedAt: committedAt,
        })

        const doneProgress = JobProgressSchema.parse({
          percent: 100,
          phase: "succeeded",
          message: "Verified output committed.",
          updatedAt: committedAt,
        })

        this.db
          .prepare(
            `UPDATE jobs
             SET status = 'succeeded',
                 progress_json = ?,
                 result_json = ?,
                 receipt_json = ?,
                 error_json = NULL,
                 completed_at = ?,
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(
            JSON.stringify(doneProgress),
            JSON.stringify(finalResult),
            JSON.stringify(receipt),
            committedAt,
            committedAt,
            input.jobId,
          )
        this.db
          .prepare("DELETE FROM job_asset_pins WHERE job_id = ?")
          .run(input.jobId)

        emittedEvents.push(
          this.insertEventRowInTx({
            projectId,
            eventType: "artifact.revision.committed",
            operationId,
            artifactRef,
            actorId,
            payload: {
              kind,
              jobId: input.jobId,
              assetId: canonicalAssetId,
              assetSha256: actualSha256,
              contentSha256,
            },
            createdAt: committedAt,
          }),
        )
        emittedEvents.push(
          this.insertEventRowInTx({
            projectId,
            eventType: "job.succeeded",
            operationId: operationName,
            artifactRef,
            actorId,
            payload: {
              jobId: input.jobId,
              operationId: operationName,
              status: "succeeded",
              artifactRef,
              progress: doneProgress,
            },
            createdAt: committedAt,
          }),
        )

        committedJob = this.hydrateJobRow(this.selectJobRow(input.jobId)!)
        committedRevision = revision
        committed = true
        this.db.exec("COMMIT;")
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      tryRemoveDir(stageDir)
      if (createdNewPhysicalFile && existsSync(targetAssetPath)) {
        const refRow = this.db
          .prepare("SELECT asset_id FROM assets WHERE sha256 = ?")
          .get(actualSha256)
        if (!refRow) {
          try {
            unlinkSync(targetAssetPath)
            pruneEmptyParentShardDirs(this.paths.assetsRootDir, targetAssetPath)
          } catch {
            // best effort
          }
        }
      }
      throw err
    }

    tryRemoveDir(stageDir)
    if (!committed && createdNewPhysicalFile && existsSync(targetAssetPath)) {
      const refRow = this.db
        .prepare("SELECT asset_id FROM assets WHERE sha256 = ?")
        .get(actualSha256)
      if (!refRow) {
        try {
          unlinkSync(targetAssetPath)
          pruneEmptyParentShardDirs(this.paths.assetsRootDir, targetAssetPath)
        } catch {
          // best effort
        }
      }
    }

    for (const evt of emittedEvents) {
      this.emitEventToListeners(evt)
    }
    this.tryFinalizeCancellingRunsForJob(input.jobId, input.actorId)

    return { committed, job: committedJob, revision: committedRevision }
  }

  /**
   * Streams multiple source files through staging/<stagingOpId>/, independently verifies
   * every file's SHA-256 and byteLength, deduplicates and atomically renames into
   * assets/sha256/<ab>/<cd>/<sha256>, and commits ALL artifacts, revisions, asset bindings,
   * source edges, idempotency receipt, job state, and events in ONE atomic SQLite transaction.
   *
   * On any failure (ENOSPC, hash mismatch, auth revocation, cancellation race, SQLite error),
   * rolls back the transaction, cleans staging, and deletes any newly created unreferenced CAS
   * files so ZERO partial studies or volumes are ever published.
   */
  completeJobWithStagedArtifacts(
    input: CompleteJobWithStagedArtifactsInput,
  ): {
    committed: boolean
    job: JobRecord
    revisionsByKey: Record<string, RevisionRecord>
  } {
    this.assertOpen()
    const stageDir = stagingDirPath(this.paths.rootDir, input.stagingOpId)
    const createdPhysicalFiles: Array<{ sha256: string; path: string }> = []

    // Pre-check cancellation BEFORE touching immutable asset storage
    const preJob = this.selectJobRow(input.jobId)
    if (!preJob) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Job "${input.jobId}" does not exist.`,
        { details: { jobId: input.jobId } },
      )
    }
    if (preJob.status === "cancelling" || preJob.status === "cancelled") {
      tryRemoveDir(stageDir)
      return {
        committed: false,
        job: this.finalizeJobCancelled(input.jobId, input.actorId),
        revisionsByKey: {},
      }
    }

    const cleanupUnreferencedCreatedFiles = (): void => {
      for (const created of createdPhysicalFiles) {
        if (!existsSync(created.path)) continue
        try {
          const refRow = this.db
            .prepare("SELECT asset_id FROM assets WHERE sha256 = ?")
            .get(created.sha256)
          if (!refRow) {
            unlinkSync(created.path)
            pruneEmptyParentShardDirs(this.paths.assetsRootDir, created.path)
          }
        } catch {
          // best-effort cleanup
        }
      }
    }

    const stagedFilesByKey = new Map<
      string,
      {
        key: string
        assetId: string
        sha256: string
        byteLength: number
        mediaType: string
        role: string
      }
    >()

    try {
      mkdirSync(stageDir, { recursive: true })
      const seenShaInBatch = new Set<string>()

      for (let i = 0; i < input.files.length; i += 1) {
        const fileSpec = input.files[i]
        const expectedSha256 = normalizeSha256(
          fileSpec.expectedSha256,
          "expectedSha256",
        )
        const mediaType = validateMediaType(fileSpec.mediaType)
        const role = assertSafeSegment(fileSpec.role, "assetRole")

        if (!existsSync(fileSpec.sourcePath)) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Staged source file for "${fileSpec.key}" is missing.`,
            { details: { jobId: input.jobId, fileKey: fileSpec.key } },
          )
        }

        let stagedPathToRename: string
        let actualSha256: string
        let actualByteLength: number

        if (fileSpec.moveSource) {
          if (input.faults?.simulateEnospc) {
            throw new CoreStoreError(
              "LIMIT_EXCEEDED",
              "Storage write failed during staging: insufficient disk space (ENOSPC).",
              {
                retryable: true,
                details: { errno: "ENOSPC", stage: "staging" },
                suggestions: [
                  "Free disk space or run store GC to reclaim unreferenced files, then retry.",
                ],
              },
            )
          }
          const verified = hashFileStreamingSync(fileSpec.sourcePath)
          actualSha256 = verified.sha256
          actualByteLength = verified.byteLength
          stagedPathToRename = fileSpec.sourcePath
        } else {
          const tempName = `cas-${i}-${randomUUID().replaceAll("-", "").slice(0, 12)}.tmp`
          const tempPath = resolveContainedPath(
            this.paths.rootDir,
            "staging",
            input.stagingOpId,
            tempName,
          )
          try {
            const copied = streamCopyAndHashSync(
              fileSpec.sourcePath,
              tempPath,
              input.faults,
            )
            actualSha256 = copied.sha256
            actualByteLength = copied.byteLength
            stagedPathToRename = tempPath
          } catch (copyErr) {
            if (existsSync(tempPath)) {
              try {
                unlinkSync(tempPath)
              } catch {
                // ignore
              }
            }
            if (isErrnoException(copyErr) && copyErr.code === "ENOSPC") {
              throw new CoreStoreError(
                "LIMIT_EXCEEDED",
                "Storage write failed during staging: insufficient disk space (ENOSPC).",
                {
                  retryable: true,
                  details: { errno: "ENOSPC", stage: "staging" },
                  suggestions: [
                    "Free disk space or run store GC to reclaim unreferenced files, then retry.",
                  ],
                  cause: copyErr,
                },
              )
            }
            throw new CoreStoreError(
              "INTERNAL_ERROR",
              `Failed to stage source file "${fileSpec.key}" into workspace staging.`,
              { retryable: true, cause: copyErr },
            )
          }
        }

        if (
          actualByteLength !== fileSpec.expectedByteLength ||
          actualSha256 !== expectedSha256
        ) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Staged file "${fileSpec.key}" failed independent byte-length or SHA-256 verification.`,
            {
              details: {
                jobId: input.jobId,
                fileKey: fileSpec.key,
                expectedSha256,
                actualSha256,
                expectedByteLength: fileSpec.expectedByteLength,
                actualByteLength,
              },
            },
          )
        }

        if (input.faults?.failAfterStage) {
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            "Injected failure after staging prior to atomic asset promotion.",
            { retryable: true, details: { stage: "after-stage" } },
          )
        }

        const targetAssetPath = assetDiskPath(this.paths.rootDir, actualSha256)
        const targetParentDir = resolveContainedPath(
          this.paths.rootDir,
          "assets",
          "sha256",
          actualSha256.slice(0, 2),
          actualSha256.slice(2, 4),
        )
        mkdirSync(targetParentDir, { recursive: true })

        if (existsSync(targetAssetPath)) {
          if (!seenShaInBatch.has(actualSha256)) {
            const existing = hashFileStreamingSync(targetAssetPath)
            if (
              existing.byteLength !== actualByteLength ||
              existing.sha256 !== actualSha256
            ) {
              throw new CoreStoreError(
                "CORRUPT_ASSET",
                "Existing content-addressed asset on disk failed integrity check during deduplication.",
                {
                  details: {
                    expectedSha256: actualSha256,
                    actualSha256: existing.sha256,
                  },
                },
              )
            }
          }
          if (existsSync(stagedPathToRename)) {
            unlinkSync(stagedPathToRename)
          }
        } else {
          try {
            renameSync(stagedPathToRename, targetAssetPath)
            createdPhysicalFiles.push({
              sha256: actualSha256,
              path: targetAssetPath,
            })
          } catch (renameErr) {
            if (existsSync(targetAssetPath)) {
              const existing = hashFileStreamingSync(targetAssetPath)
              if (
                existing.byteLength === actualByteLength &&
                existing.sha256 === actualSha256
              ) {
                if (existsSync(stagedPathToRename)) {
                  unlinkSync(stagedPathToRename)
                }
              } else {
                throw new CoreStoreError(
                  "CORRUPT_ASSET",
                  "Existing content-addressed asset failed checksum after concurrent rename.",
                  { cause: renameErr },
                )
              }
            } else {
              throw new CoreStoreError(
                "INTERNAL_ERROR",
                "Atomic rename from staging into content-addressed asset store failed.",
                { retryable: true, cause: renameErr },
              )
            }
          }
        }

        seenShaInBatch.add(actualSha256)
        stagedFilesByKey.set(fileSpec.key, {
          key: fileSpec.key,
          assetId: assetIdFromSha256(actualSha256),
          sha256: actualSha256,
          byteLength: actualByteLength,
          mediaType,
          role,
        })
      }

      if (input.faults?.failAfterRename) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Injected failure after atomic asset rename prior to SQLite commit.",
          { retryable: true, details: { stage: "after-rename" } },
        )
      }
    } catch (err) {
      tryRemoveDir(stageDir)
      cleanupUnreferencedCreatedFiles()
      throw err
    }

    const committedAt = this.nowFn()
    const emittedEvents: WorkspaceEvent[] = []
    let committedJob!: JobRecord
    const revisionsByKey: Record<string, RevisionRecord> = {}
    let committed = false

    input.faults?.onBeforeCommitTransaction?.()

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const jobRow = this.selectJobRow(input.jobId)
      if (!jobRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Job "${input.jobId}" does not exist.`,
          { details: { jobId: input.jobId } },
        )
      }

      if (jobRow.status === "cancelling" || jobRow.status === "cancelled") {
        const cancelError: ApiError = {
          code: "CANCELLED",
          message:
            "Job cancellation raced with commit; publication aborted cleanly.",
          details: { jobId: input.jobId },
          retryable: false,
        }
        this.db
          .prepare(
            "UPDATE jobs SET status = 'cancelled', error_json = ?, completed_at = ?, updated_at = ? WHERE job_id = ?",
          )
          .run(JSON.stringify(cancelError), committedAt, committedAt, input.jobId)
        this.db
          .prepare("DELETE FROM job_asset_pins WHERE job_id = ?")
          .run(input.jobId)
        emittedEvents.push(
          this.insertEventRowInTx({
            projectId: jobRow.project_id,
            eventType: "job.cancelled",
            operationId: jobRow.operation_name,
            actorId: input.actorId,
            payload: {
              jobId: input.jobId,
              operationId: jobRow.operation_name,
              status: "cancelled",
            },
            createdAt: committedAt,
          }),
        )
        committedJob = this.hydrateJobRow(this.selectJobRow(input.jobId)!)
        this.db.exec("COMMIT;")
        committed = false
      } else {
        // Re-verify live authorization inside the atomic commit transaction (D03)
        input.assertPublishAuthorized?.()

        const projectId = jobRow.project_id
        if (!projectId) {
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            `Staged multi-artifact job "${input.jobId}" is missing a required projectId.`,
          )
        }
        const operationId =
          jobRow.operation_id ||
          `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
        const operationName = jobRow.operation_name
        const operationVersion = jobRow.operation_version || "1.0.0"
        const idempotencyKey = jobRow.idempotency_key || input.jobId
        const inputHash =
          jobRow.input_hash || sha256CanonicalJson({ jobId: input.jobId })
        const actorId = jobRow.actor_id || input.actorId

        // If advancing an existing draft, verify ownership, open status, and expectedHead atomically!
        let validatedDraftAdvanceId: string | null = null
        if (input.draftAdvance) {
          const advDraftId = assertSafeSegment(
            input.draftAdvance.draftId,
            "draftId",
          )
          const advExpected = ArtifactRefSchema.parse(
            input.draftAdvance.expectedHead,
          )
          const draftRow = this.selectDraftRow(advDraftId)
          if (!draftRow) {
            throw new CoreStoreError(
              "RESOURCE_NOT_FOUND",
              `Draft "${advDraftId}" does not exist.`,
              { details: { draftId: advDraftId } },
            )
          }
          if (draftRow.project_id !== projectId) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Draft "${advDraftId}" does not belong to project "${projectId}".`,
              { details: { draftId: advDraftId, projectId } },
            )
          }
          if (draftRow.status !== "open") {
            throw new CoreStoreError(
              "REVISION_CONFLICT",
              `Draft "${advDraftId}" has status "${draftRow.status}" and is no longer open for edits.`,
              {
                details: {
                  reason: "DRAFT_NOT_OPEN",
                  draftId: advDraftId,
                  status: draftRow.status,
                },
              },
            )
          }
          if (
            draftRow.artifact_id !== advExpected.id ||
            draftRow.head_revision !== advExpected.revision
          ) {
            throw new CoreStoreError(
              "REVISION_CONFLICT",
              `Draft "${advDraftId}" head is ${draftRow.artifact_id}@${draftRow.head_revision}, expected ${advExpected.id}@${advExpected.revision}.`,
              {
                details: {
                  reason: "STALE_DRAFT_HEAD",
                  draftId: advDraftId,
                  artifactId: draftRow.artifact_id,
                  expectedRevision: advExpected.revision,
                  currentHeadRevision: draftRow.head_revision,
                },
                suggestions: [
                  "Inspect the current draft head via draft.inspect and re-submit against the latest revision, or open a new draft.",
                ],
              },
            )
          }
          validatedDraftAdvanceId = advDraftId
        }

        // Deduplicate & insert all assets in SQLite
        const assetsByKey: Record<string, AssetRef> = {}
        for (const [key, staged] of stagedFilesByKey.entries()) {
          const existingAsset = this.db
            .prepare("SELECT asset_id, byte_length FROM assets WHERE sha256 = ?")
            .get(staged.sha256) as
            | { asset_id: string; byte_length: number }
            | undefined
          const canonicalAssetId = existingAsset?.asset_id ?? staged.assetId
          if (existingAsset) {
            if (existingAsset.byte_length !== staged.byteLength) {
              throw new CoreStoreError(
                "CORRUPT_ASSET",
                "Deduplicated asset metadata byteLength disagrees with verified bytes.",
                {
                  details: {
                    assetId: existingAsset.asset_id,
                    recordedByteLength: existingAsset.byte_length,
                    verifiedByteLength: staged.byteLength,
                  },
                },
              )
            }
          } else {
            this.db
              .prepare(
                "INSERT INTO assets (asset_id, sha256, media_type, byte_length, created_at, verified_at) VALUES (?, ?, ?, ?, ?, ?)",
              )
              .run(
                canonicalAssetId,
                staged.sha256,
                staged.mediaType,
                staged.byteLength,
                committedAt,
                committedAt,
              )
          }
          assetsByKey[key] = AssetRefSchema.parse({
            assetId: canonicalAssetId,
            sha256: staged.sha256,
            mediaType: staged.mediaType,
            byteLength: staged.byteLength,
          })
        }

        const refsByKey: Record<string, ArtifactRef> = {}
        const provenance = ProvenanceSchema.parse({
          operationId,
          operationVersion,
          engineVersion: CORE_ENGINE_VERSION,
          parametersHash: inputHash,
          actorId,
          createdAt: committedAt,
        })

        for (const entry of input.artifacts) {
          const kind = ArtifactKindSchema.parse(entry.kind)
          const name = entry.name.trim()
          if (!name) {
            throw new CoreStoreError(
              "INVALID_ARGUMENT",
              `Artifact "${entry.key}" name must be non-empty.`,
            )
          }
          const artifactId = entry.artifactId
            ? assertSafeSegment(entry.artifactId, "artifactId")
            : `${kind.slice(0, 3)}-${randomUUID().replaceAll("-", "").slice(0, 12)}`

          const existingArtifact = this.db
            .prepare(
              "SELECT artifact_id, project_id, kind, latest_revision FROM artifacts WHERE artifact_id = ?",
            )
            .get(artifactId) as
            | {
                artifact_id: string
                project_id: string
                kind: string
                latest_revision: number
              }
            | undefined

          const checkExpectedRev =
            input.expectedLatestRevision !== undefined &&
            (input.expectedRevisionArtifactKey ?? input.primaryArtifactKey) ===
              entry.key
          if (checkExpectedRev) {
            const actualLatest = existingArtifact?.latest_revision ?? 0
            if (actualLatest !== input.expectedLatestRevision) {
              throw new CoreStoreError(
                "REVISION_CONFLICT",
                `Artifact "${artifactId}" is at revision ${actualLatest}, expected ${input.expectedLatestRevision}.`,
                {
                  retryable: false,
                  details: {
                    artifactId,
                    expectedLatestRevision: input.expectedLatestRevision,
                    actualLatestRevision: actualLatest,
                  },
                },
              )
            }
          }

          let revisionNumber = 1
          let parentRevision: number | null = null
          if (existingArtifact) {
            if (existingArtifact.project_id !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Artifact "${artifactId}" belongs to a different project.`,
              )
            }
            if (existingArtifact.kind !== kind) {
              throw new CoreStoreError(
                "INVALID_ARGUMENT",
                `Artifact "${artifactId}" has kind "${existingArtifact.kind}", cannot commit "${kind}".`,
              )
            }
            parentRevision =
              entry.parentRevisionOverride !== undefined
                ? entry.parentRevisionOverride
                : existingArtifact.latest_revision
            revisionNumber = existingArtifact.latest_revision + 1
            this.db
              .prepare(
                "UPDATE artifacts SET latest_revision = ?, name = ?, updated_at = ? WHERE artifact_id = ?",
              )
              .run(revisionNumber, name, committedAt, artifactId)
          } else {
            this.db
              .prepare(
                "INSERT INTO artifacts (artifact_id, workspace_id, project_id, kind, name, latest_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
              )
              .run(
                artifactId,
                this.workspaceId,
                projectId,
                kind,
                name,
                revisionNumber,
                committedAt,
                committedAt,
              )
          }

          const sources: ArtifactRef[] = []
          for (const srcKey of entry.sourceKeys ?? []) {
            const resolvedRef = refsByKey[srcKey]
            if (!resolvedRef) {
              throw new CoreStoreError(
                "INTERNAL_ERROR",
                `Source artifact key "${srcKey}" was not committed before "${entry.key}".`,
              )
            }
            sources.push(resolvedRef)
          }
          for (const extSrc of entry.externalSources ?? []) {
            sources.push(ArtifactRefSchema.parse(extSrc))
          }

          const spatial = entry.spatial
            ? SpatialReferenceSchema.parse(entry.spatial)
            : undefined
          const payload = entry.buildPayload({ refsByKey, assetsByKey })

          const bindings: RevisionAssetBinding[] = []
          const assetRefs: AssetRef[] = []
          const seenBindingKey = new Set<string>()
          for (const assetKey of entry.assetKeys) {
            const staged = stagedFilesByKey.get(assetKey)
            const assetRef = assetsByKey[assetKey]
            if (!staged || !assetRef) {
              throw new CoreStoreError(
                "INTERNAL_ERROR",
                `Missing staged asset "${assetKey}" for artifact "${entry.key}".`,
              )
            }
            const dedupKey = `${staged.role}\0${assetRef.assetId}`
            if (!seenBindingKey.has(dedupKey)) {
              seenBindingKey.add(dedupKey)
              bindings.push({ role: staged.role, asset: assetRef })
              assetRefs.push(assetRef)
            }
          }
          for (const existing of entry.existingAssets ?? []) {
            const existingRef = AssetRefSchema.parse(existing.asset)
            const dedupKey = `${existing.role}\0${existingRef.assetId}`
            if (!seenBindingKey.has(dedupKey)) {
              seenBindingKey.add(dedupKey)
              bindings.push({ role: existing.role, asset: existingRef })
              assetRefs.push(existingRef)
            }
          }

          const contentSha256 = sha256CanonicalJson({
            kind,
            payload,
            sources,
            spatial: spatial ?? null,
            assets: bindings.map((b) => ({
              role: b.role,
              sha256: b.asset.sha256,
              byteLength: b.asset.byteLength,
              mediaType: b.asset.mediaType,
            })),
          })

          this.db
            .prepare(
              `INSERT INTO revisions (
                artifact_id, revision, workspace_id, project_id, kind, name,
                parent_revision, restored_from_artifact_id, restored_from_revision,
                spatial_json, payload_json, provenance_json, content_sha256, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
            )
            .run(
              artifactId,
              revisionNumber,
              this.workspaceId,
              projectId,
              kind,
              name,
              parentRevision,
              spatial ? JSON.stringify(spatial) : null,
              JSON.stringify(payload),
              JSON.stringify(provenance),
              contentSha256,
              committedAt,
            )

          const insertRevAsset = this.db.prepare(
            "INSERT OR IGNORE INTO revision_assets (artifact_id, revision, role, asset_id, media_type) VALUES (?, ?, ?, ?, ?)",
          )
          for (const binding of bindings) {
            insertRevAsset.run(
              artifactId,
              revisionNumber,
              binding.role,
              binding.asset.assetId,
              binding.asset.mediaType,
            )
          }

          const insertSourceEdge = this.db.prepare(
            "INSERT OR IGNORE INTO source_edges (artifact_id, revision, source_artifact_id, source_revision, relation) VALUES (?, ?, ?, ?, 'derived-from')",
          )
          for (const src of sources) {
            insertSourceEdge.run(artifactId, revisionNumber, src.id, src.revision)
          }

          const artifactRef: ArtifactRef = {
            id: artifactId,
            revision: revisionNumber,
          }
          refsByKey[entry.key] = artifactRef
          revisionsByKey[entry.key] = RevisionRecordSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: this.workspaceId,
            projectId,
            id: artifactId,
            revision: revisionNumber,
            kind,
            name,
            parentRevision,
            restoredFrom: null,
            sources,
            assets: assetRefs,
            assetBindings: bindings,
            ...(spatial ? { spatial } : {}),
            provenance,
            payload,
            contentSha256,
          })

          emittedEvents.push(
            this.insertEventRowInTx({
              projectId,
              eventType: "artifact.revision.committed",
              operationId,
              artifactRef,
              actorId,
              payload: {
                kind,
                jobId: input.jobId,
                assetCount: assetRefs.length,
                contentSha256,
              },
              createdAt: committedAt,
            }),
          )
        }

        let committedDraft: DraftRecord | null = null
        if (input.draftAdvance && validatedDraftAdvanceId) {
          const advancedRef = refsByKey[input.draftAdvance.artifactKey]
          if (!advancedRef) {
            throw new CoreStoreError(
              "INTERNAL_ERROR",
              `Draft advance artifact key "${input.draftAdvance.artifactKey}" was not committed.`,
            )
          }
          this.db
            .prepare(
              "UPDATE drafts SET head_revision = ?, updated_at = ? WHERE draft_id = ?",
            )
            .run(advancedRef.revision, committedAt, validatedDraftAdvanceId)
          const updatedRow = this.selectDraftRow(validatedDraftAdvanceId)
          if (!updatedRow) {
            throw new CoreStoreError(
              "INTERNAL_ERROR",
              `Draft "${validatedDraftAdvanceId}" vanished during commit.`,
            )
          }
          committedDraft = this.hydrateDraftRow(updatedRow)
          emittedEvents.push(
            this.insertEventRowInTx({
              projectId,
              eventType: "draft.head.advanced",
              operationId,
              artifactRef: advancedRef,
              actorId,
              payload: {
                draftId: committedDraft.draftId,
                previousHead: input.draftAdvance.expectedHead,
                head: advancedRef,
                jobId: input.jobId,
              },
              createdAt: committedAt,
            }),
          )
        } else if (input.draftCreate) {
          const baseRef = refsByKey[input.draftCreate.artifactKey]
          if (!baseRef) {
            throw new CoreStoreError(
              "INTERNAL_ERROR",
              `Draft create artifact key "${input.draftCreate.artifactKey}" was not committed.`,
            )
          }
          const newDraftId = input.draftCreate.draftId
            ? assertSafeSegment(input.draftCreate.draftId, "draftId")
            : `draft-${randomUUID().replaceAll("-", "").slice(0, 14)}`
          const existingDraft = this.selectDraftRow(newDraftId)
          if (existingDraft) {
            throw new CoreStoreError(
              "REVISION_CONFLICT",
              `Draft "${newDraftId}" already exists.`,
              { details: { draftId: newDraftId } },
            )
          }
          const approvedRow = this.db
            .prepare(
              "SELECT approved_revision FROM approved_heads WHERE artifact_id = ?",
            )
            .get(baseRef.id) as { approved_revision: number } | undefined
          const baseApprovedRev = approvedRow?.approved_revision ?? null
          this.db
            .prepare(
              `INSERT INTO drafts (
                draft_id, workspace_id, project_id, artifact_id,
                base_revision, base_approved_revision, head_revision,
                author_id, status, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
            )
            .run(
              newDraftId,
              this.workspaceId,
              projectId,
              baseRef.id,
              baseRef.revision,
              baseApprovedRev,
              baseRef.revision,
              actorId,
              committedAt,
              committedAt,
            )
          committedDraft = DraftRecordSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            draftId: newDraftId,
            workspaceId: this.workspaceId,
            projectId,
            artifactId: baseRef.id,
            base: baseRef,
            baseApproved:
              baseApprovedRev !== null
                ? { id: baseRef.id, revision: baseApprovedRev }
                : null,
            head: baseRef,
            authorId: actorId,
            status: "open",
            createdAt: committedAt,
            updatedAt: committedAt,
          })
          emittedEvents.push(
            this.insertEventRowInTx({
              projectId,
              eventType: "draft.created",
              operationId,
              artifactRef: baseRef,
              actorId,
              payload: {
                draftId: committedDraft.draftId,
                base: committedDraft.base,
                baseApproved: committedDraft.baseApproved,
                head: committedDraft.head,
                jobId: input.jobId,
              },
              createdAt: committedAt,
            }),
          )
        }

        const primaryRef = refsByKey[input.primaryArtifactKey]
        if (!primaryRef) {
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            `Primary artifact key "${input.primaryArtifactKey}" was not committed.`,
          )
        }

        const finalResult = input.buildResult({
          refsByKey,
          revisionsByKey,
          assetsByKey,
          draft: committedDraft,
        })

        this.insertOperationRowInTx({
          operationId,
          scopeKey: projectId,
          projectId,
          actorId,
          operationName,
          operationVersion,
          idempotencyKey,
          inputHash,
          artifactId: primaryRef.id,
          artifactRevision: primaryRef.revision,
          resultJson: JSON.stringify(finalResult),
          createdAt: jobRow.created_at,
          completedAt: committedAt,
          replace: true,
        })

        const receipt = OperationReceiptSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          operationId,
          operationName,
          operationVersion,
          workspaceId: this.workspaceId,
          projectId,
          actorId,
          idempotencyKey,
          inputHash,
          status: "succeeded",
          artifactRef: primaryRef,
          result: finalResult,
          error: null,
          replayed: false,
          createdAt: jobRow.created_at,
          completedAt: committedAt,
        })

        const doneProgress = JobProgressSchema.parse({
          percent: 100,
          phase: "succeeded",
          message: "Verified artifacts committed.",
          updatedAt: committedAt,
        })

        this.db
          .prepare(
            `UPDATE jobs
             SET status = 'succeeded',
                 progress_json = ?,
                 result_json = ?,
                 receipt_json = ?,
                 error_json = NULL,
                 completed_at = ?,
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(
            JSON.stringify(doneProgress),
            JSON.stringify(finalResult),
            JSON.stringify(receipt),
            committedAt,
            committedAt,
            input.jobId,
          )
        this.db
          .prepare("DELETE FROM job_asset_pins WHERE job_id = ?")
          .run(input.jobId)

        emittedEvents.push(
          this.insertEventRowInTx({
            projectId,
            eventType: "job.succeeded",
            operationId: operationName,
            artifactRef: primaryRef,
            actorId,
            payload: {
              jobId: input.jobId,
              operationId: operationName,
              status: "succeeded",
              artifactRef: primaryRef,
              progress: doneProgress,
            },
            createdAt: committedAt,
          }),
        )

        committedJob = this.hydrateJobRow(this.selectJobRow(input.jobId)!)
        committed = true
        this.db.exec("COMMIT;")
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      tryRemoveDir(stageDir)
      cleanupUnreferencedCreatedFiles()
      throw err
    }

    tryRemoveDir(stageDir)
    if (!committed) {
      cleanupUnreferencedCreatedFiles()
    }

    for (const evt of emittedEvents) {
      this.emitEventToListeners(evt)
    }
    this.tryFinalizeCancellingRunsForJob(input.jobId, input.actorId)

    return { committed, job: committedJob, revisionsByKey }
  }

  completeJobResult(
    input: CompleteJobResultInput,
  ): { committed: boolean; job: JobRecord } {
    this.assertOpen()
    const committedAt = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null
    let committedJob!: JobRecord
    let committed = false
    let stagingToClean: string | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const jobRow = this.selectJobRow(input.jobId)
      if (!jobRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Job "${input.jobId}" does not exist.`,
          { details: { jobId: input.jobId } },
        )
      }
      stagingToClean = jobRow.staging_op_id

      if (jobRow.status === "cancelling" || jobRow.status === "cancelled") {
        const cancelError: ApiError = {
          code: "CANCELLED",
          message: "Job cancellation raced with commit; publication aborted cleanly.",
          details: { jobId: input.jobId },
          retryable: false,
        }
        this.db
          .prepare(
            "UPDATE jobs SET status = 'cancelled', error_json = ?, completed_at = ?, updated_at = ? WHERE job_id = ?",
          )
          .run(JSON.stringify(cancelError), committedAt, committedAt, input.jobId)
        this.db
          .prepare("DELETE FROM job_asset_pins WHERE job_id = ?")
          .run(input.jobId)
        emittedEvent = this.insertEventRowInTx({
          projectId: jobRow.project_id,
          eventType: "job.cancelled",
          operationId: jobRow.operation_name,
          actorId: input.actorId,
          payload: {
            jobId: input.jobId,
            operationId: jobRow.operation_name,
            status: "cancelled",
          },
          createdAt: committedAt,
        })
        committedJob = this.hydrateJobRow(this.selectJobRow(input.jobId)!)
        this.db.exec("COMMIT;")
        committed = false
      } else {
        // Re-verify live authorization inside the atomic commit transaction
        input.assertPublishAuthorized?.()

        let receiptArtifactId: string | null = null
        let receiptArtifactRevision: number | null = null

        if (input.draftNoOpCas) {
          const cas = input.draftNoOpCas
          const safeDraftId = assertSafeSegment(cas.draftId, "draftId")
          const expectedHead = ArtifactRefSchema.parse(cas.expectedHead)
          const draftRow = this.selectDraftRow(safeDraftId)
          if (!draftRow) {
            throw new CoreStoreError(
              "RESOURCE_NOT_FOUND",
              `Draft "${safeDraftId}" does not exist.`,
              { details: { draftId: safeDraftId } },
            )
          }
          if (draftRow.project_id !== jobRow.project_id) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Draft "${safeDraftId}" does not belong to project "${jobRow.project_id}".`,
              { details: { draftId: safeDraftId, projectId: jobRow.project_id } },
            )
          }
          if (draftRow.status !== "open") {
            throw new CoreStoreError(
              "REVISION_CONFLICT",
              `Draft "${safeDraftId}" has status "${draftRow.status}" and is no longer open for edits.`,
              {
                details: {
                  reason: "DRAFT_NOT_OPEN",
                  draftId: safeDraftId,
                  status: draftRow.status,
                },
              },
            )
          }
          if (
            draftRow.artifact_id !== expectedHead.id ||
            draftRow.head_revision !== expectedHead.revision
          ) {
            throw new CoreStoreError(
              "REVISION_CONFLICT",
              `Draft "${safeDraftId}" head is ${draftRow.artifact_id}@${draftRow.head_revision}, expected ${expectedHead.id}@${expectedHead.revision}.`,
              {
                details: {
                  reason: "STALE_DRAFT_HEAD",
                  draftId: safeDraftId,
                  artifactId: draftRow.artifact_id,
                  expectedRevision: expectedHead.revision,
                  currentHeadRevision: draftRow.head_revision,
                },
              },
            )
          }
          if (input.expectedLatestRevision !== undefined) {
            const latestRow = this.db
              .prepare(
                "SELECT latest_revision FROM artifacts WHERE artifact_id = ?",
              )
              .get(expectedHead.id) as { latest_revision: number } | undefined
            const actualLatest = latestRow?.latest_revision ?? 0
            if (actualLatest !== input.expectedLatestRevision) {
              throw new CoreStoreError(
                "REVISION_CONFLICT",
                `Artifact "${expectedHead.id}" is at revision ${actualLatest}, expected ${input.expectedLatestRevision}.`,
                {
                  details: {
                    artifactId: expectedHead.id,
                    expectedLatestRevision: input.expectedLatestRevision,
                    actualLatestRevision: actualLatest,
                  },
                },
              )
            }
          }
          const grantId =
            cas.commentGrantId?.trim() || draftRow.comment_grant_id?.trim() || null
          if (grantId) {
            const grant = this.getCommentGrant(grantId)
            if (!grant || grant.status !== "active") {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Comment grant "${grantId}" is no longer active.`,
                {
                  details: {
                    reason: "COMMENT_GRANT_INACTIVE",
                    grantId,
                    status: grant?.status ?? "missing",
                  },
                },
              )
            }
            if (grant.target) {
              const liveApproved = this.getApprovedHead(grant.target.id)
              const expectedApprovedRev =
                grant.baseApprovedAtGrant?.revision ?? null
              const liveApprovedRev = liveApproved?.revision ?? null
              if (liveApprovedRev !== expectedApprovedRev) {
                throw new CoreStoreError(
                  "REVISION_CONFLICT",
                  `Comment edit grant "${grantId}" is stale: approvedHead for "${grant.target.id}" changed before commit.`,
                  {
                    details: {
                      reason: "STALE_COMMENT_BASELINE",
                      grantId,
                      pinnedTarget: grant.target,
                      baseApprovedAtGrant: grant.baseApprovedAtGrant,
                      currentApprovedHead: liveApproved,
                    },
                  },
                )
              }
            }
          }
          receiptArtifactId = expectedHead.id
          receiptArtifactRevision = expectedHead.revision
        }

        const operationId =
          jobRow.operation_id || `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
        const operationName = jobRow.operation_name
        const operationVersion = jobRow.operation_version || "1.0.0"
        const idempotencyKey = jobRow.idempotency_key || input.jobId
        const inputHash =
          jobRow.input_hash || sha256CanonicalJson({ jobId: input.jobId })
        const actorId = jobRow.actor_id || input.actorId

        this.insertOperationRowInTx({
          operationId,
          scopeKey: jobRow.project_id ?? WORKSPACE_SCOPE_SENTINEL,
          projectId: jobRow.project_id,
          actorId,
          operationName,
          operationVersion,
          idempotencyKey,
          inputHash,
          artifactId: receiptArtifactId,
          artifactRevision: receiptArtifactRevision,
          resultJson: JSON.stringify(input.result),
          createdAt: jobRow.created_at,
          completedAt: committedAt,
          replace: true,
        })

        const receipt = OperationReceiptSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          operationId,
          operationName,
          operationVersion,
          workspaceId: this.workspaceId,
          projectId: jobRow.project_id,
          actorId,
          idempotencyKey,
          inputHash,
          status: "succeeded",
          artifactRef:
            receiptArtifactId !== null && receiptArtifactRevision !== null
              ? { id: receiptArtifactId, revision: receiptArtifactRevision }
              : null,
          result: input.result,
          error: null,
          replayed: false,
          createdAt: jobRow.created_at,
          completedAt: committedAt,
        })
        const doneProgress = JobProgressSchema.parse({
          percent: 100,
          phase: "succeeded",
          message: "Operation completed.",
          updatedAt: committedAt,
        })

        this.db
          .prepare(
            `UPDATE jobs
             SET status = 'succeeded',
                 progress_json = ?,
                 result_json = ?,
                 receipt_json = ?,
                 error_json = NULL,
                 completed_at = ?,
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(
            JSON.stringify(doneProgress),
            JSON.stringify(input.result),
            JSON.stringify(receipt),
            committedAt,
            committedAt,
            input.jobId,
          )
        this.db
          .prepare("DELETE FROM job_asset_pins WHERE job_id = ?")
          .run(input.jobId)

        emittedEvent = this.insertEventRowInTx({
          projectId: jobRow.project_id,
          eventType: "job.succeeded",
          operationId: operationName,
          actorId,
          payload: {
            jobId: input.jobId,
            operationId: operationName,
            status: "succeeded",
            progress: doneProgress,
          },
          createdAt: committedAt,
        })
        committedJob = this.hydrateJobRow(this.selectJobRow(input.jobId)!)
        this.db.exec("COMMIT;")
        committed = true
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      throw err
    }

    if (stagingToClean) {
      tryRemoveDir(stagingDirPath(this.paths.rootDir, stagingToClean))
    }
    if (emittedEvent) {
      this.emitEventToListeners(emittedEvent)
    }
    this.tryFinalizeCancellingRunsForJob(input.jobId, input.actorId)
    return { committed, job: committedJob }
  }

  completeJobWithStagedExport(
    input: CompleteJobWithStagedExportInput,
  ): { committed: boolean; job: JobRecord } {
    this.assertOpen()
    const committedAt = this.nowFn()
    const safeExportId = assertSafeSegment(input.exportId, "exportId")
    const faults = input.faults
    let emittedEvent: WorkspaceEvent | null = null
    let committedJob!: JobRecord
    let committed = false
    let stagingToClean: string | null = input.stagingOpId

    const tmpBundleDirName = `.tmp-${safeExportId}-${randomUUID().replaceAll("-", "").slice(0, 12)}`
    const tmpBundleDir = resolveContainedPath(
      this.paths.rootDir,
      "exports",
      tmpBundleDirName,
    )
    const finalBundleDir = resolveContainedPath(
      this.paths.rootDir,
      "exports",
      safeExportId,
    )
    const writtenIndexPaths: string[] = []
    let renamedToFinal = false

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const jobRow = this.selectJobRow(input.jobId)
      if (!jobRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Job "${input.jobId}" does not exist.`,
          { details: { jobId: input.jobId } },
        )
      }
      stagingToClean = jobRow.staging_op_id ?? input.stagingOpId

      if (jobRow.status === "cancelling" || jobRow.status === "cancelled") {
        const cancelError: ApiError = {
          code: "CANCELLED",
          message: "Export job cancellation raced with publish; zero files were published.",
          details: { jobId: input.jobId, exportId: safeExportId },
          retryable: false,
        }
        this.db
          .prepare(
            "UPDATE jobs SET status = 'cancelled', error_json = ?, completed_at = ?, updated_at = ? WHERE job_id = ?",
          )
          .run(JSON.stringify(cancelError), committedAt, committedAt, input.jobId)
        this.db
          .prepare("DELETE FROM job_asset_pins WHERE job_id = ?")
          .run(input.jobId)
        emittedEvent = this.insertEventRowInTx({
          projectId: jobRow.project_id,
          eventType: "job.cancelled",
          operationId: jobRow.operation_name,
          actorId: input.actorId,
          payload: {
            jobId: input.jobId,
            operationId: jobRow.operation_name,
            exportId: safeExportId,
            status: "cancelled",
          },
          createdAt: committedAt,
        })
        committedJob = this.hydrateJobRow(this.selectJobRow(input.jobId)!)
        this.db.exec("COMMIT;")
        committed = false
      } else {
        // 1. Re-verify live authorization BEFORE staging or publishing any export file!
        input.assertPublishAuthorized?.()

        if (faults?.simulateEnospc) {
          throw new CoreStoreError(
            "LIMIT_EXCEEDED",
            "Simulated disk full (ENOSPC) before export publish; zero files were published.",
            {
              retryable: true,
              details: { reason: "DISK_FULL", exportId: safeExportId },
            },
          )
        }

        if (existsSync(finalBundleDir)) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Export bundle "${safeExportId}" already exists.`,
            { details: { exportId: safeExportId, reason: "EXPORT_ID_ALREADY_EXISTS" } },
          )
        }

        if (input.files.length === 0) {
          throw new CoreStoreError(
            "WORKER_FAILED",
            "Export produced zero staged files.",
            { details: { exportId: safeExportId } },
          )
        }

        // 2. Verify every staged file (exists, byte length, streaming SHA-256) BEFORE moving!
        const stagingRoot = stagingDirPath(this.paths.rootDir, input.stagingOpId)

        const verifiedFiles: Array<{
          readonly spec: StagedExportFileInput
          readonly stagedPath: string
          readonly asset: AssetRef
          readonly fileEntry: ExportFileEntry
        }> = []

        for (const spec of input.files) {
          const safeFileName = assertSafeSegment(spec.fileName, "fileName")
          const mediaType = validateMediaType(spec.mediaType)
          const expectedSha = normalizeSha256(spec.expectedSha256, "expectedSha256")
          if (!Number.isInteger(spec.expectedByteLength) || spec.expectedByteLength < 1) {
            throw new CoreStoreError(
              "CORRUPT_ASSET",
              `Export file "${safeFileName}" has invalid byte length.`,
              { details: { exportId: safeExportId, fileName: safeFileName } },
            )
          }
          const stagedPath = resolveContainedPath(stagingRoot, safeFileName)
          if (!existsSync(stagedPath)) {
            throw new CoreStoreError(
              "CORRUPT_ASSET",
              `Staged export file "${safeFileName}" is missing before publish.`,
              { details: { exportId: safeExportId, fileName: safeFileName, reason: "MISSING_STAGED_FILE" } },
            )
          }
          const hashed = hashFileStreamingSync(stagedPath)
          const actualSha = hashed.sha256
          if (hashed.byteLength !== spec.expectedByteLength || actualSha !== expectedSha) {
            throw new CoreStoreError(
              "CORRUPT_ASSET",
              `Staged export file "${safeFileName}" failed byte-length or SHA-256 verification before publish.`,
              {
                details: {
                  exportId: safeExportId,
                  fileName: safeFileName,
                  expectedSha256: expectedSha,
                  actualSha256: actualSha,
                  expectedByteLength: spec.expectedByteLength,
                  actualByteLength: hashed.byteLength,
                },
              },
            )
          }
          const scopeHash12 = createHash("sha256")
            .update(`${jobRow.project_id}:${safeExportId}:${safeFileName}`, "utf8")
            .digest("hex")
            .slice(0, 12)
          const assetId = `exp-${scopeHash12}-${expectedSha}`
          const asset = AssetRefSchema.parse({
            assetId,
            sha256: expectedSha,
            mediaType,
            byteLength: hashed.byteLength,
          })
          const fileEntry = ExportFileEntrySchema.parse({
            fileName: safeFileName,
            role: spec.role,
            asset,
            ...(spec.segmentId ? { segmentId: spec.segmentId } : {}),
            ...(spec.segmentNumber !== undefined ? { segmentNumber: spec.segmentNumber } : {}),
          })
          verifiedFiles.push({ spec, stagedPath, asset, fileEntry })
        }

        if (faults?.failAfterStage) {
          throw new CoreStoreError(
            "WORKER_FAILED",
            "Simulated failure after export staging; zero export files were published.",
            { retryable: true, details: { reason: "FAIL_AFTER_STAGE", exportId: safeExportId } },
          )
        }

        const manifestMatch = verifiedFiles.find(
          (f) => f.fileEntry.fileName === input.manifestFileName,
        )
        if (!manifestMatch) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Export manifest file "${input.manifestFileName}" was not found among staged export files.`,
            { details: { exportId: safeExportId, manifestFileName: input.manifestFileName } },
          )
        }

        const projectId = jobRow.project_id
        if (!projectId) {
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            `Staged export job "${input.jobId}" is missing a required projectId.`,
          )
        }
        const fileEntries = verifiedFiles.map((v) => v.fileEntry)
        const exportRecord = ExportBundleRecordSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: this.workspaceId,
          projectId,
          exportId: safeExportId,
          format: input.format,
          actorId: jobRow.actor_id || input.actorId,
          sourceArtifact: input.sourceArtifact,
          sourceSegmentation: input.sourceSegmentation,
          segmentIds: [...input.segmentIds],
          manifestFileName: input.manifestFileName,
          manifestAsset: manifestMatch.asset,
          files: fileEntries,
          approvalStatus: input.approvalStatus,
          nonClinicalNotice: input.nonClinicalNotice,
          manifest: input.manifest,
          exportedAt: committedAt,
        })

        const finalResult = input.buildResult({
          exportRecord,
          files: fileEntries,
          manifestAsset: manifestMatch.asset,
          exportedAt: committedAt,
        })

        // 3. Stage bundle inside workspace/exports/.tmp-<exportId>/ before atomic rename
        mkdirSync(tmpBundleDir, { recursive: true })
        for (const vf of verifiedFiles) {
          const destPath = resolveContainedPath(tmpBundleDir, vf.fileEntry.fileName)
          copyFileSync(vf.stagedPath, destPath)
        }
        const recordPath = resolveContainedPath(tmpBundleDir, "bundle-record.json")
        writeFileSync(
          recordPath,
          `${JSON.stringify(exportRecord, null, 2)}\n`,
          "utf8",
        )

        faults?.onBeforeCommitTransaction?.()

        // 4. Atomic rename of bundle directory & index metadata before SQLite COMMIT
        renameSync(tmpBundleDir, finalBundleDir)
        renamedToFinal = true

        if (faults?.failAfterRename) {
          throw new CoreStoreError(
            "WORKER_FAILED",
            "Simulated failure after export directory rename; rolling back published bundle.",
            { retryable: true, details: { reason: "FAIL_AFTER_RENAME", exportId: safeExportId } },
          )
        }

        for (const vf of verifiedFiles) {
          const shard1 = vf.asset.sha256.slice(0, 2)
          const shard2 = vf.asset.sha256.slice(2, 4)
          const shardDir = resolveContainedPath(
            this.paths.rootDir,
            "exports",
            "_index",
            shard1,
            shard2,
          )
          mkdirSync(shardDir, { recursive: true })
          const idxPath = resolveContainedPath(
            this.paths.rootDir,
            "exports",
            "_index",
            shard1,
            shard2,
            `${vf.asset.assetId}.json`,
          )
          const idxTmpPath = resolveContainedPath(
            this.paths.rootDir,
            "exports",
            "_index",
            shard1,
            shard2,
            `.${vf.asset.assetId}.${randomUUID().slice(0, 8)}.tmp`,
          )
          const idxPayload = {
            assetId: vf.asset.assetId,
            projectId: jobRow.project_id,
            exportId: safeExportId,
            fileName: vf.fileEntry.fileName,
            sha256: vf.asset.sha256,
            byteLength: vf.asset.byteLength,
            mediaType: vf.asset.mediaType,
            segmentIds: vf.fileEntry.segmentId
              ? [vf.fileEntry.segmentId]
              : [...input.segmentIds],
          }
          writeFileSync(idxTmpPath, `${JSON.stringify(idxPayload)}\n`, "utf8")
          renameSync(idxTmpPath, idxPath)
          writtenIndexPaths.push(idxPath)
        }

        // 5. Commit SQLite receipt, job state, and event
        const operationId =
          jobRow.operation_id || `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
        const operationName = jobRow.operation_name
        const operationVersion = jobRow.operation_version || "1.0.0"
        const idempotencyKey = jobRow.idempotency_key || input.jobId
        const inputHash =
          jobRow.input_hash || sha256CanonicalJson({ jobId: input.jobId })
        const actorId = jobRow.actor_id || input.actorId

        this.insertOperationRowInTx({
          operationId,
          scopeKey: projectId,
          projectId,
          actorId,
          operationName,
          operationVersion,
          idempotencyKey,
          inputHash,
          artifactId: null,
          artifactRevision: null,
          resultJson: JSON.stringify(finalResult),
          createdAt: jobRow.created_at,
          completedAt: committedAt,
          replace: true,
        })

        const receipt = OperationReceiptSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          operationId,
          operationName,
          operationVersion,
          workspaceId: this.workspaceId,
          projectId: jobRow.project_id,
          actorId,
          idempotencyKey,
          inputHash,
          status: "succeeded",
          artifactRef: null,
          result: finalResult,
          error: null,
          replayed: false,
          createdAt: jobRow.created_at,
          completedAt: committedAt,
        })
        const doneProgress = JobProgressSchema.parse({
          percent: 100,
          phase: "succeeded",
          message: `Export ${safeExportId} published and verified.`,
          updatedAt: committedAt,
        })

        this.db
          .prepare(
            `UPDATE jobs
             SET status = 'succeeded',
                 progress_json = ?,
                 result_json = ?,
                 receipt_json = ?,
                 error_json = NULL,
                 completed_at = ?,
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(
            JSON.stringify(doneProgress),
            JSON.stringify(finalResult),
            JSON.stringify(receipt),
            committedAt,
            committedAt,
            input.jobId,
          )
        this.db
          .prepare("DELETE FROM job_asset_pins WHERE job_id = ?")
          .run(input.jobId)

        emittedEvent = this.insertEventRowInTx({
          projectId: jobRow.project_id,
          eventType: "export.published",
          operationId: operationName,
          actorId,
          payload: {
            jobId: input.jobId,
            operationId: operationName,
            exportId: safeExportId,
            format: input.format,
            fileCount: fileEntries.length,
            status: "succeeded",
          },
          createdAt: committedAt,
        })
        committedJob = this.hydrateJobRow(this.selectJobRow(input.jobId)!)
        this.db.exec("COMMIT;")
        committed = true
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      // Clean up ANY temporary or partially published export files on failure!
      tryRemoveDir(tmpBundleDir)
      if (renamedToFinal) {
        tryRemoveDir(finalBundleDir)
      }
      for (const idxPath of writtenIndexPaths) {
        try {
          if (existsSync(idxPath)) unlinkSync(idxPath)
        } catch {
          // ignore cleanup error
        }
      }
      throw err
    }

    if (stagingToClean) {
      tryRemoveDir(stagingDirPath(this.paths.rootDir, stagingToClean))
    }
    if (emittedEvent) {
      this.emitEventToListeners(emittedEvent)
    }
    this.tryFinalizeCancellingRunsForJob(input.jobId, input.actorId)
    return { committed, job: committedJob }
  }

  captureProjectExportSnapshot(input: {
    readonly projectId: string
    readonly exportId: string
  }): CapturedProjectExportSnapshot {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const safeExportId = assertSafeSegment(input.exportId, "exportId")
    const retentionPinPolicy = `export-snapshot:${safeExportId}`
    const capturedAt = this.nowFn()

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const project = this.getProject(projectId)
      if (!project) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Project "${projectId}" does not exist in workspace "${this.workspaceId}".`,
          { details: { workspaceId: this.workspaceId, projectId } },
        )
      }

      const entrySceneRef = this.getProjectEntrySceneRef(projectId)
      const seqRow = this.db
        .prepare(
          "SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM events WHERE workspace_id = ?",
        )
        .get(this.workspaceId) as { max_seq?: number } | undefined
      const latestWorkspaceEventSeq = seqRow?.max_seq ?? 0

      const activeJobRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM jobs
           WHERE workspace_id = ? AND project_id = ?
             AND status IN ('queued', 'running', 'validating', 'cancelling')`,
        )
        .get(this.workspaceId, projectId) as { cnt?: number } | undefined
      const strippedActiveJobCount = activeJobRow?.cnt ?? 0

      const grantCountRow =
        this.schemaUserVersion >= 5
          ? (this.db
              .prepare(
                "SELECT COUNT(*) AS cnt FROM comment_grants WHERE workspace_id = ? AND project_id = ?",
              )
              .get(this.workspaceId, projectId) as { cnt?: number } | undefined)
          : undefined
      const strippedDeliveryGrantCount = grantCountRow?.cnt ?? 0

      const artifactRows = this.db
        .prepare(
          `SELECT a.artifact_id, a.workspace_id, a.project_id, a.kind, a.name,
                  a.latest_revision, a.created_at, a.updated_at,
                  h.approved_revision
           FROM artifacts a
           LEFT JOIN approved_heads h ON h.artifact_id = a.artifact_id
           WHERE a.workspace_id = ? AND a.project_id = ?
           ORDER BY a.created_at ASC, a.artifact_id ASC`,
        )
        .all(this.workspaceId, projectId) as Array<{
        artifact_id: string
        workspace_id: string
        project_id: string
        kind: string
        name: string
        latest_revision: number
        created_at: string
        updated_at: string
        approved_revision: number | null
      }>

      const artifacts: ArtifactRecord[] = artifactRows.map((row) =>
        ArtifactRecordSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: row.workspace_id,
          projectId: row.project_id,
          id: row.artifact_id,
          kind: row.kind,
          name: row.name,
          latestRevision: row.latest_revision,
          approvedRevision: row.approved_revision ?? null,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }),
      )

      const revRows = this.db
        .prepare(
          `SELECT artifact_id, revision, workspace_id, project_id, kind, name,
                  parent_revision, restored_from_artifact_id, restored_from_revision,
                  spatial_json, payload_json, provenance_json, content_sha256, created_at
           FROM revisions
           WHERE workspace_id = ? AND project_id = ?
           ORDER BY artifact_id ASC, revision ASC`,
        )
        .all(this.workspaceId, projectId) as unknown as RawRevisionRow[]

      const revisions = revRows.map((row) => this.hydrateRevisionRow(row))

      const sourceEdgeRows = this.db
        .prepare(
          `SELECT se.artifact_id, se.revision, se.source_artifact_id, se.source_revision, se.relation
           FROM source_edges se
           JOIN revisions r
             ON r.artifact_id = se.artifact_id AND r.revision = se.revision
           WHERE r.workspace_id = ? AND r.project_id = ?
           ORDER BY se.artifact_id ASC, se.revision ASC, se.source_artifact_id ASC, se.source_revision ASC, se.relation ASC`,
        )
        .all(this.workspaceId, projectId) as Array<{
        artifact_id: string
        revision: number
        source_artifact_id: string
        source_revision: number
        relation: string
      }>

      const sourceEdges = sourceEdgeRows.map((row) => ({
        artifactId: row.artifact_id,
        revision: row.revision,
        sourceArtifactId: row.source_artifact_id,
        sourceRevision: row.source_revision,
        relation: row.relation,
      }))

      const revAssetRows = this.db
        .prepare(
          `SELECT ra.artifact_id, ra.revision, ra.role, a.asset_id, a.sha256, ra.media_type, a.byte_length
           FROM revision_assets ra
           JOIN revisions r
             ON r.artifact_id = ra.artifact_id AND r.revision = ra.revision
           JOIN assets a
             ON a.asset_id = ra.asset_id
           WHERE r.workspace_id = ? AND r.project_id = ?
           ORDER BY ra.artifact_id ASC, ra.revision ASC, ra.role ASC, a.asset_id ASC`,
        )
        .all(this.workspaceId, projectId) as Array<{
        artifact_id: string
        revision: number
        role: string
        asset_id: string
        sha256: string
        media_type: string
        byte_length: number
      }>

      const revisionAssets = revAssetRows.map((row) => ({
        artifactId: row.artifact_id,
        revision: row.revision,
        role: row.role,
        assetId: row.asset_id,
        sha256: row.sha256,
        mediaType: row.media_type,
        byteLength: row.byte_length,
      }))

      const approvedHeadRows = this.db
        .prepare(
          `SELECT artifact_id, approved_revision, review_id, approved_by, approved_at
           FROM approved_heads
           WHERE workspace_id = ? AND project_id = ?
           ORDER BY artifact_id ASC`,
        )
        .all(this.workspaceId, projectId) as Array<{
        artifact_id: string
        approved_revision: number
        review_id: string | null
        approved_by: string
        approved_at: string
      }>

      const approvedHeads = approvedHeadRows.map((row) => ({
        artifactId: row.artifact_id,
        approvedRevision: row.approved_revision,
        reviewId: row.review_id,
        approvedBy: row.approved_by,
        approvedAt: row.approved_at,
      }))

      const draftRows = this.db
        .prepare(
          `SELECT * FROM drafts
           WHERE workspace_id = ? AND project_id = ?
           ORDER BY created_at ASC, draft_id ASC`,
        )
        .all(this.workspaceId, projectId) as unknown as RawDraftRow[]

      const drafts = draftRows.map((row) => ({
        draft: this.hydrateDraftRow(row),
        provenanceBlob: this.getWorkspaceMetaJson<Record<string, unknown>>(
          this.draftProvenanceMetaKey(row.draft_id),
        ),
        commentId: row.comment_id ?? null,
      }))

      const reviewRows = this.db
        .prepare(
          `SELECT * FROM review_requests
           WHERE workspace_id = ? AND project_id = ?
           ORDER BY created_at ASC, review_id ASC`,
        )
        .all(this.workspaceId, projectId) as unknown as RawReviewRequestRow[]

      const validationIds = new Set<string>()
      const reviewRequests = reviewRows.map((row) => {
        validationIds.add(row.validation_id)
        const detailBlob = this.getWorkspaceMetaJson<Record<string, unknown>>(
          this.reviewDetailMetaKey(row.review_id),
        )
        return {
          review: this.hydrateReviewRequestRow(row),
          detailBlob,
        }
      })

      const reviewEventRows = this.db
        .prepare(
          `SELECT re.*
           FROM review_events re
           JOIN review_requests rr ON rr.review_id = re.review_id
           WHERE rr.workspace_id = ? AND rr.project_id = ?
           ORDER BY re.created_at ASC, re.event_id ASC`,
        )
        .all(this.workspaceId, projectId) as unknown as RawReviewEventRow[]

      const reviewEvents = reviewEventRows.map((row) => {
        if (row.validation_id) validationIds.add(row.validation_id)
        return this.hydrateReviewEventRow(row)
      })

      const validationReports: Array<{
        readonly validationId: string
        readonly report: ValidationReport
      }> = []
      for (const validationId of [...validationIds].sort()) {
        const report = this.getValidationReport(validationId)
        if (report) {
          validationReports.push({ validationId, report })
        }
      }

      const comments: SpatialCommentRecord[] =
        this.schemaUserVersion >= 5
          ? (
              this.db
                .prepare(
                  `SELECT * FROM comments
                   WHERE workspace_id = ? AND project_id = ?
                   ORDER BY created_at ASC, comment_id ASC`,
                )
                .all(this.workspaceId, projectId) as unknown as RawCommentRow[]
            ).map((row) => this.hydrateCommentRow(row))
          : []

      const commentReplies: CommentReplyRecord[] =
        this.schemaUserVersion >= 5
          ? (
              this.db
                .prepare(
                  `SELECT * FROM comment_replies
                   WHERE workspace_id = ? AND project_id = ?
                   ORDER BY created_at ASC, reply_id ASC`,
                )
                .all(this.workspaceId, projectId) as unknown as RawCommentReplyRow[]
            ).map((row) => this.hydrateCommentReplyRow(row))
          : []

      const researchRuns: Array<{
        readonly run: ResearchRunRecord
        readonly derivedFromRunId: string | null
        readonly latestArchiveRef: ArtifactRef | null
      }> = []
      if (this.schemaUserVersion >= 7) {
        const runRows = this.db
          .prepare(
            `SELECT * FROM research_runs
             WHERE workspace_id = ? AND project_id = ?
             ORDER BY created_at ASC, run_id ASC`,
          )
          .all(this.workspaceId, projectId) as Array<Record<string, unknown>>
        for (const raw of runRows) {
          const run = this.hydrateResearchRunRow(
            raw as Parameters<WorkspaceStore["hydrateResearchRunRow"]>[0],
          )
          const derivedFromRunId =
            typeof raw.derived_from_run_id === "string"
              ? raw.derived_from_run_id
              : null
          const latestArchiveArtifactId =
            typeof raw.latest_archive_artifact_id === "string"
              ? raw.latest_archive_artifact_id
              : null
          const latestArchiveRevision =
            typeof raw.latest_archive_revision === "number"
              ? raw.latest_archive_revision
              : null
          researchRuns.push({
            run,
            derivedFromRunId,
            latestArchiveRef:
              latestArchiveArtifactId && latestArchiveRevision !== null
                ? { id: latestArchiveArtifactId, revision: latestArchiveRevision }
                : null,
          })
        }
      }

      const researchRunArchives =
        this.schemaUserVersion >= 8
          ? (
              this.db
                .prepare(
                  `SELECT run_id, manifest_artifact_id, manifest_revision,
                          from_sequence, to_sequence, manifest_sha256,
                          archived_by, reason, created_at
                   FROM research_run_archives
                   WHERE workspace_id = ? AND project_id = ?
                   ORDER BY run_id ASC, manifest_revision ASC`,
                )
                .all(this.workspaceId, projectId) as Array<{
                run_id: string
                manifest_artifact_id: string
                manifest_revision: number
                from_sequence: number
                to_sequence: number
                manifest_sha256: string
                archived_by: string
                reason: string | null
                created_at: string
              }>
            ).map((row) => ({
              runId: row.run_id,
              manifestArtifactId: row.manifest_artifact_id,
              manifestRevision: row.manifest_revision,
              fromSequence: row.from_sequence,
              toSequence: row.to_sequence,
              manifestSha256: row.manifest_sha256,
              archivedBy: row.archived_by,
              reason: row.reason,
              createdAt: row.created_at,
            }))
          : []

      const researchRunReviews =
        this.schemaUserVersion >= 7
          ? (
              this.db
                .prepare(
                  `SELECT run_id, review_id
                   FROM research_run_reviews
                   WHERE workspace_id = ? AND project_id = ?
                   ORDER BY run_id ASC, linked_at_seq ASC, review_id ASC`,
                )
                .all(this.workspaceId, projectId) as Array<{
                run_id: string
                review_id: string
              }>
            ).map((row) => ({
              runId: row.run_id,
              reviewId: row.review_id,
            }))
          : []

      const retentionPinAssets =
        this.schemaUserVersion >= 8
          ? (
              this.db
                .prepare(
                  `SELECT rp.run_id, rp.manifest_artifact_id, rp.manifest_revision,
                          rp.asset_id, rp.source_asset_id, rp.retention_policy,
                          a.sha256, a.media_type, a.byte_length
                   FROM asset_retention_pins rp
                   JOIN assets a ON a.asset_id = rp.asset_id
                   WHERE rp.workspace_id = ? AND rp.project_id = ?
                     AND rp.retention_policy NOT LIKE 'export-snapshot:%'
                   ORDER BY rp.pin_id ASC`,
                )
                .all(this.workspaceId, projectId) as Array<{
                run_id: string | null
                manifest_artifact_id: string
                manifest_revision: number
                asset_id: string
                source_asset_id: string | null
                retention_policy: string
                sha256: string
                media_type: string
                byte_length: number
              }>
            ).map((row) => ({
              runId: row.run_id,
              manifestArtifactId: row.manifest_artifact_id,
              manifestRevision: row.manifest_revision,
              assetId: row.asset_id,
              sourceAssetId: row.source_asset_id,
              sha256: row.sha256,
              mediaType: row.media_type,
              byteLength: row.byte_length,
              retentionPolicy: row.retention_policy,
            }))
          : []

      // Atomically pin ALL CAS assets referenced by this snapshot in asset_retention_pins
      // so concurrent store.gc() CANNOT delete any in-use asset while export streams!
      const ownerByAssetId = new Map<
        string,
        { readonly artifactId: string; readonly revision: number }
      >()
      for (const ra of revisionAssets) {
        if (!ownerByAssetId.has(ra.assetId)) {
          ownerByAssetId.set(ra.assetId, {
            artifactId: ra.artifactId,
            revision: ra.revision,
          })
        }
      }
      for (const rp of retentionPinAssets) {
        if (!ownerByAssetId.has(rp.assetId)) {
          ownerByAssetId.set(rp.assetId, {
            artifactId: rp.manifestArtifactId,
            revision: rp.manifestRevision,
          })
        }
      }

      const pinnedAssetIds: string[] = []
      if (this.schemaUserVersion >= 8 && ownerByAssetId.size > 0) {
        const insertPin = this.db.prepare(
          `INSERT OR REPLACE INTO asset_retention_pins (
            pin_id, workspace_id, project_id, run_id,
            manifest_artifact_id, manifest_revision, asset_id, source_asset_id,
            retention_policy, created_at
          ) VALUES (?, ?, ?, NULL, ?, ?, ?, NULL, ?, ?)`,
        )
        let idx = 0
        for (const [assetId, owner] of ownerByAssetId.entries()) {
          idx += 1
          const pinId = `exppin-${safeExportId}-${idx}-${randomUUID().replaceAll("-", "").slice(0, 8)}`
          insertPin.run(
            pinId,
            this.workspaceId,
            projectId,
            owner.artifactId,
            owner.revision,
            assetId,
            retentionPinPolicy,
            capturedAt,
          )
          pinnedAssetIds.push(assetId)
        }
      }

      let sourceProvenanceChain: ProjectImportProvenanceHop[] | undefined
      if (this.schemaUserVersion >= 10) {
        const importRow = this.db
          .prepare(
            `SELECT source_provenance_chain_json
             FROM project_imports
             WHERE workspace_id = ? AND project_id = ?`,
          )
          .get(this.workspaceId, projectId) as
          | { source_provenance_chain_json: string }
          | undefined
        if (importRow) {
          try {
            const parsed = JSON.parse(importRow.source_provenance_chain_json) as unknown
            if (Array.isArray(parsed)) {
              sourceProvenanceChain = parsed.map((hop) =>
                ProjectImportProvenanceHopSchema.parse(hop),
              )
            }
          } catch {
            // ignore malformed historical chain json
          }
        }
      }

      this.db.exec("COMMIT;")

      return {
        capturedAt,
        workspaceId: this.workspaceId,
        project,
        entrySceneRef,
        latestWorkspaceEventSeq,
        retentionPinPolicy,
        pinnedAssetIds,
        strippedActiveJobCount,
        strippedDeliveryGrantCount,
        artifacts,
        revisions,
        sourceEdges,
        revisionAssets,
        approvedHeads,
        drafts,
        reviewRequests,
        reviewEvents,
        validationReports,
        comments,
        commentReplies,
        researchRuns,
        researchRunArchives,
        researchRunReviews,
        retentionPinAssets,
        ...(sourceProvenanceChain && sourceProvenanceChain.length > 0
          ? { sourceProvenanceChain }
          : {}),
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to capture consistent SQLite project export snapshot.",
        { cause: err, details: { projectId, exportId: safeExportId } },
      )
    }
  }

  releaseProjectExportPins(exportId: string): number {
    if (this.closed || this.schemaUserVersion < 8) return 0
    const safeExportId = assertSafeSegment(exportId, "exportId")
    const policy = `export-snapshot:${safeExportId}`
    const res = this.db
      .prepare(
        "DELETE FROM asset_retention_pins WHERE workspace_id = ? AND retention_policy = ?",
      )
      .run(this.workspaceId, policy)
    return Number(res.changes ?? 0)
  }

  private collectProtectedAssetsFromDb(
    db: DatabaseSync,
    schemaVersion: number,
    nowIso: string,
  ): Array<{
    readonly asset_id: string
    readonly sha256: string
    readonly media_type: string
    readonly byte_length: number
  }> {
    const revRows = db
      .prepare(
        `SELECT DISTINCT a.asset_id, a.sha256, a.media_type, a.byte_length
         FROM revision_assets ra
         JOIN assets a ON a.asset_id = ra.asset_id`,
      )
      .all() as Array<{
      asset_id: string
      sha256: string
      media_type: string
      byte_length: number
    }>

    const placeholders = ACTIVE_JOB_STATUSES.map(() => "?").join(", ")
    const jobPinRows = db
      .prepare(
        `SELECT DISTINCT a.asset_id, a.sha256, a.media_type, a.byte_length
         FROM job_asset_pins jp
         JOIN jobs j ON j.job_id = jp.job_id
         JOIN assets a ON a.asset_id = jp.asset_id
         WHERE j.status IN (${placeholders})`,
      )
      .all(...ACTIVE_JOB_STATUSES) as Array<{
      asset_id: string
      sha256: string
      media_type: string
      byte_length: number
    }>

    const activeJobs = db
      .prepare(
        `SELECT pinned_assets_json
         FROM jobs
         WHERE status IN (${placeholders})`,
      )
      .all(...ACTIVE_JOB_STATUSES) as Array<{ pinned_assets_json: string }>

    const extraJobRows: Array<{
      asset_id: string
      sha256: string
      media_type: string
      byte_length: number
    }> = []
    for (const job of activeJobs) {
      try {
        const parsed = JSON.parse(job.pinned_assets_json) as unknown
        if (!Array.isArray(parsed)) continue
        for (const item of parsed) {
          if (typeof item !== "string" || item.length === 0) continue
          const row = SHA256_RE.test(item)
            ? (db
                .prepare(
                  "SELECT asset_id, sha256, media_type, byte_length FROM assets WHERE sha256 = ?",
                )
                .get(item) as
                | {
                    asset_id: string
                    sha256: string
                    media_type: string
                    byte_length: number
                  }
                | undefined)
            : (db
                .prepare(
                  "SELECT asset_id, sha256, media_type, byte_length FROM assets WHERE asset_id = ?",
                )
                .get(item) as
                | {
                    asset_id: string
                    sha256: string
                    media_type: string
                    byte_length: number
                  }
                | undefined)
          if (row) extraJobRows.push(row)
        }
      } catch {
        // ignore malformed pinned_assets_json
      }
    }

    const backupRows =
      schemaVersion >= 2
        ? (db
            .prepare(
              `SELECT DISTINCT a.asset_id, a.sha256, a.media_type, a.byte_length
               FROM backup_pins bp
               JOIN assets a ON a.asset_id = bp.asset_id
               WHERE bp.expires_at IS NULL OR bp.expires_at > ?`,
            )
            .all(nowIso) as Array<{
            asset_id: string
            sha256: string
            media_type: string
            byte_length: number
          }>)
        : []

    const retentionRows =
      schemaVersion >= 8
        ? (db
            .prepare(
              `SELECT DISTINCT a.asset_id, a.sha256, a.media_type, a.byte_length
               FROM asset_retention_pins rp
               JOIN assets a ON a.asset_id = rp.asset_id`,
            )
            .all() as Array<{
            asset_id: string
            sha256: string
            media_type: string
            byte_length: number
          }>)
        : []

    const byAssetId = new Map<
      string,
      {
        asset_id: string
        sha256: string
        media_type: string
        byte_length: number
      }
    >()
    for (const r of [
      ...revRows,
      ...jobPinRows,
      ...extraJobRows,
      ...backupRows,
      ...retentionRows,
    ]) {
      byAssetId.set(r.asset_id, r)
    }
    return [...byAssetId.values()]
  }

  private collectInventorySummaryFromDb(
    db: DatabaseSync,
    schemaVersion: number,
    assetCount: number,
    totalAssetBytes: number,
  ): WorkspaceBackupInventorySummary {
    const countQuery = (sql: string, ...args: (string | number)[]): number => {
      const row = db.prepare(sql).get(...args) as { cnt?: number } | undefined
      return Number(row?.cnt ?? 0)
    }

    const activePlaceholders = ACTIVE_JOB_STATUSES.map(() => "?").join(", ")
    const seqRow = db
      .prepare(
        "SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM events WHERE workspace_id = ?",
      )
      .get(this.workspaceId) as { max_seq?: number } | undefined

    return WorkspaceBackupInventorySummarySchema.parse({
      projects: countQuery("SELECT COUNT(*) AS cnt FROM projects"),
      projectImports:
        schemaVersion >= 10
          ? countQuery(
              "SELECT COUNT(*) AS cnt FROM project_imports WHERE workspace_id = ?",
              this.workspaceId,
            )
          : 0,
      artifacts: countQuery(
        "SELECT COUNT(*) AS cnt FROM artifacts WHERE workspace_id = ?",
        this.workspaceId,
      ),
      revisions: countQuery(
        "SELECT COUNT(*) AS cnt FROM revisions WHERE workspace_id = ?",
        this.workspaceId,
      ),
      assets: assetCount,
      totalAssetBytes,
      approvedHeads: countQuery(
        "SELECT COUNT(*) AS cnt FROM approved_heads WHERE workspace_id = ?",
        this.workspaceId,
      ),
      scenes: countQuery(
        "SELECT COUNT(*) AS cnt FROM artifacts WHERE workspace_id = ? AND kind = 'scene'",
        this.workspaceId,
      ),
      drafts: countQuery(
        "SELECT COUNT(*) AS cnt FROM drafts WHERE workspace_id = ?",
        this.workspaceId,
      ),
      reviewRequests: countQuery(
        "SELECT COUNT(*) AS cnt FROM review_requests WHERE workspace_id = ?",
        this.workspaceId,
      ),
      reviewEvents: countQuery("SELECT COUNT(*) AS cnt FROM review_events"),
      comments:
        schemaVersion >= 5
          ? countQuery(
              "SELECT COUNT(*) AS cnt FROM comments WHERE workspace_id = ?",
              this.workspaceId,
            )
          : 0,
      commentReplies:
        schemaVersion >= 5
          ? countQuery(
              "SELECT COUNT(*) AS cnt FROM comment_replies WHERE workspace_id = ?",
              this.workspaceId,
            )
          : 0,
      commentGrants:
        schemaVersion >= 5
          ? countQuery(
              "SELECT COUNT(*) AS cnt FROM comment_grants WHERE workspace_id = ?",
              this.workspaceId,
            )
          : 0,
      researchRuns:
        schemaVersion >= 7
          ? countQuery(
              "SELECT COUNT(*) AS cnt FROM research_runs WHERE workspace_id = ?",
              this.workspaceId,
            )
          : 0,
      archivedRuns:
        schemaVersion >= 8
          ? countQuery(
              "SELECT COUNT(*) AS cnt FROM research_run_archives WHERE workspace_id = ?",
              this.workspaceId,
            )
          : 0,
      execAuthorizations:
        schemaVersion >= 9
          ? countQuery(
              "SELECT COUNT(*) AS cnt FROM research_exec_authorizations WHERE workspace_id = ?",
              this.workspaceId,
            )
          : 0,
      execReceipts:
        schemaVersion >= 9
          ? countQuery(
              "SELECT COUNT(*) AS cnt FROM research_exec_receipts WHERE workspace_id = ?",
              this.workspaceId,
            )
          : 0,
      operations: countQuery(
        "SELECT COUNT(*) AS cnt FROM operations WHERE workspace_id = ?",
        this.workspaceId,
      ),
      events: countQuery(
        "SELECT COUNT(*) AS cnt FROM events WHERE workspace_id = ?",
        this.workspaceId,
      ),
      totalJobs: countQuery(
        "SELECT COUNT(*) AS cnt FROM jobs WHERE workspace_id = ?",
        this.workspaceId,
      ),
      activeJobsAtBackupTime: countQuery(
        `SELECT COUNT(*) AS cnt FROM jobs WHERE workspace_id = ? AND status IN (${activePlaceholders})`,
        this.workspaceId,
        ...ACTIVE_JOB_STATUSES,
      ),
      latestWorkspaceEventSeq: Number(seqRow?.max_seq ?? 0),
    })
  }

  getWorkspaceInventorySummary(): WorkspaceBackupInventorySummary {
    this.assertOpen()
    const nowIso = this.nowFn()
    const protectedRows = this.collectProtectedAssetsFromDb(
      this.db,
      this.schemaUserVersion,
      nowIso,
    )
    const uniqueBySha = new Map<string, number>()
    for (const row of protectedRows) {
      if (!uniqueBySha.has(row.sha256)) {
        uniqueBySha.set(row.sha256, row.byte_length)
      }
    }
    let totalBytes = 0
    for (const b of uniqueBySha.values()) {
      totalBytes += b
    }
    return this.collectInventorySummaryFromDb(
      this.db,
      this.schemaUserVersion,
      uniqueBySha.size,
      totalBytes,
    )
  }

  private pinAssetsForWorkspaceBackupInTx(params: {
    readonly backupId: string
    readonly retentionPinPolicy: string
    readonly assetIds: readonly string[]
    readonly capturedAt: string
  }): string[] {
    const pinned: string[] = []
    if (params.assetIds.length === 0) return pinned

    const insertBackupPin =
      this.schemaUserVersion >= 2
        ? this.db.prepare(
            `INSERT OR IGNORE INTO backup_pins (pin_id, workspace_id, backup_id, asset_id, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, NULL)`,
          )
        : null

    const findRevOwner = this.db.prepare(
      `SELECT r.project_id, ra.artifact_id, ra.revision
       FROM revision_assets ra
       JOIN revisions r
         ON r.artifact_id = ra.artifact_id
        AND r.revision = ra.revision
       WHERE ra.asset_id = ?
       LIMIT 1`,
    )
    const insertRetentionPin =
      this.schemaUserVersion >= 8
        ? this.db.prepare(
            `INSERT OR IGNORE INTO asset_retention_pins (
              pin_id, workspace_id, project_id, run_id,
              manifest_artifact_id, manifest_revision, asset_id, source_asset_id,
              retention_policy, created_at
            ) VALUES (?, ?, ?, NULL, ?, ?, ?, NULL, ?, ?)`,
          )
        : null

    for (const assetId of params.assetIds) {
      const shortHash = createHash("sha256")
        .update(`${params.backupId}:${assetId}`, "utf8")
        .digest("hex")
        .slice(0, 16)

      if (insertBackupPin) {
        const bkpPinId = `wsbkp-pin-${shortHash}`
        insertBackupPin.run(
          bkpPinId,
          this.workspaceId,
          params.backupId,
          assetId,
          params.capturedAt,
        )
      }
      if (insertRetentionPin) {
        const owner = findRevOwner.get(assetId) as
          | { project_id: string; artifact_id: string; revision: number }
          | undefined
        if (owner) {
          const retPinId = `wsbkp-ret-${shortHash}`
          insertRetentionPin.run(
            retPinId,
            this.workspaceId,
            owner.project_id,
            owner.artifact_id,
            owner.revision,
            assetId,
            params.retentionPinPolicy,
            params.capturedAt,
          )
        }
      }
      pinned.push(assetId)
    }

    return pinned
  }

  /**
   * Takes an atomic point-in-time SQLite snapshot (`VACUUM INTO`) while pinning all
   * referenced immutable CAS assets against concurrent `store.gc()`.
   *
   * Concurrent writes on other connections after `VACUUM INTO` completes do NOT
   * leak into the snapshot, and concurrent `store.gc()` cannot delete any asset
   * referenced by the snapshot until `releaseWorkspaceBackupPins(backupId)` runs.
   */
  captureWorkspaceBackupSnapshot(input: {
    readonly backupId: string
    readonly stagedSnapshotPath: string
  }): CapturedWorkspaceBackupSnapshot {
    this.assertOpen()
    const safeBackupId = assertSafeSegment(input.backupId, "backupId")
    const capturedAt = this.nowFn()
    const retentionPinPolicy = `workspace-backup:${safeBackupId}`
    const prePinnedAssetIds = new Set<string>()

    try {
      // 1. Pin all currently referenced CAS assets in the live DB BEFORE VACUUM INTO
      this.db.exec("BEGIN IMMEDIATE;")
      try {
        const preProtected = this.collectProtectedAssetsFromDb(
          this.db,
          this.schemaUserVersion,
          capturedAt,
        )
        const preIds = preProtected.map((r) => r.asset_id)
        this.pinAssetsForWorkspaceBackupInTx({
          backupId: safeBackupId,
          retentionPinPolicy,
          assetIds: preIds,
          capturedAt,
        })
        for (const id of preIds) prePinnedAssetIds.add(id)
        this.db.exec("COMMIT;")
      } catch (err) {
        try {
          this.db.exec("ROLLBACK;")
        } catch {
          // ignore rollback error
        }
        throw err
      }

      if (existsSync(input.stagedSnapshotPath)) {
        rmSync(input.stagedSnapshotPath, { force: true })
      }

      // 2. Take atomic point-in-time online SQLite snapshot via VACUUM INTO
      this.db.prepare("VACUUM INTO ?").run(input.stagedSnapshotPath)

      // 3. Open the private staged snapshot, strip ONLY our transient pins for this backupId,
      //    verify SQLite integrity + FKs, and extract the exact point-in-time asset & inventory sets.
      let snapSchemaVersion = this.schemaUserVersion
      let snapAssetRows: Array<{
        readonly asset_id: string
        readonly sha256: string
        readonly media_type: string
        readonly byte_length: number
      }> = []
      let inventorySummary!: WorkspaceBackupInventorySummary

      let snapDb: DatabaseSync | undefined
      try {
        snapDb = new DatabaseSync(input.stagedSnapshotPath)
        snapDb.exec("PRAGMA foreign_keys = ON;")
        const uvRow = snapDb.prepare("PRAGMA user_version").get() as
          | { user_version?: number }
          | undefined
        snapSchemaVersion = Number(uvRow?.user_version ?? this.schemaUserVersion)

        snapDb.exec("BEGIN IMMEDIATE;")
        try {
          if (snapSchemaVersion >= 2) {
            snapDb
              .prepare(
                "DELETE FROM backup_pins WHERE workspace_id = ? AND backup_id = ?",
              )
              .run(this.workspaceId, safeBackupId)
          }
          if (snapSchemaVersion >= 8) {
            snapDb
              .prepare(
                "DELETE FROM asset_retention_pins WHERE workspace_id = ? AND retention_policy = ?",
              )
              .run(this.workspaceId, retentionPinPolicy)
          }
          snapDb.exec("COMMIT;")
        } catch (err) {
          try {
            snapDb.exec("ROLLBACK;")
          } catch {
            // ignore
          }
          throw err
        }

        const integrityRows = snapDb
          .prepare("PRAGMA integrity_check")
          .all() as Array<{ integrity_check?: string }>
        if (
          integrityRows.length !== 1 ||
          integrityRows[0]?.integrity_check !== "ok"
        ) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            "Staged SQLite workspace backup snapshot failed PRAGMA integrity_check.",
            { details: { backupId: safeBackupId } },
          )
        }

        const fkRows = snapDb.prepare("PRAGMA foreign_key_check").all() as unknown[]
        if (fkRows.length > 0) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Staged SQLite workspace backup snapshot failed PRAGMA foreign_key_check (${fkRows.length} violation(s)).`,
            { details: { backupId: safeBackupId, violationCount: fkRows.length } },
          )
        }

        snapAssetRows = this.collectProtectedAssetsFromDb(
          snapDb,
          snapSchemaVersion,
          capturedAt,
        )

        const uniqueBySha = new Map<string, number>()
        for (const r of snapAssetRows) {
          if (!uniqueBySha.has(r.sha256)) {
            uniqueBySha.set(r.sha256, r.byte_length)
          }
        }
        let totalAssetBytes = 0
        for (const b of uniqueBySha.values()) totalAssetBytes += b

        inventorySummary = this.collectInventorySummaryFromDb(
          snapDb,
          snapSchemaVersion,
          uniqueBySha.size,
          totalAssetBytes,
        )
      } finally {
        try {
          snapDb?.close()
        } catch {
          // ignore close error
        }
      }

      // 4. Ensure any asset committed by a concurrent writer between Step 1 & Step 2 is ALSO pinned in live DB
      const newlySeenIds = snapAssetRows
        .map((r) => r.asset_id)
        .filter((id) => !prePinnedAssetIds.has(id))
      if (newlySeenIds.length > 0) {
        this.db.exec("BEGIN IMMEDIATE;")
        try {
          this.pinAssetsForWorkspaceBackupInTx({
            backupId: safeBackupId,
            retentionPinPolicy,
            assetIds: newlySeenIds,
            capturedAt,
          })
          for (const id of newlySeenIds) prePinnedAssetIds.add(id)
          this.db.exec("COMMIT;")
        } catch (err) {
          try {
            this.db.exec("ROLLBACK;")
          } catch {
            // ignore
          }
          throw err
        }
      }

      // 5. Deduplicate snapshot assets by SHA-256 and verify presence & size on disk
      const assetBySha = new Map<
        string,
        {
          assetId: string
          sourceAssetIds: Set<string>
          sha256: string
          byteLength: number
          mediaType: string
          archivePath: string
          diskPath: string
        }
      >()
      for (const row of snapAssetRows) {
        const normalizedSha = row.sha256.toLowerCase()
        const diskPath = assetDiskPath(this.paths.rootDir, normalizedSha)
        if (!existsSync(diskPath)) {
          throw new CoreStoreError(
            "MISSING_EXPORT_DEPENDENCY",
            `Referenced workspace asset "${row.asset_id}" (${normalizedSha.slice(0, 12)}...) is missing on disk during backup.`,
            { details: { backupId: safeBackupId, assetId: row.asset_id, sha256: normalizedSha } },
          )
        }
        const st = statSync(diskPath)
        if (st.size !== row.byte_length) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Workspace asset "${row.asset_id}" byteLength mismatch on disk (expected ${row.byte_length}, actual ${st.size}).`,
            {
              details: {
                backupId: safeBackupId,
                assetId: row.asset_id,
                expectedByteLength: row.byte_length,
                actualByteLength: st.size,
              },
            },
          )
        }
        const existing = assetBySha.get(normalizedSha)
        if (existing) {
          if (existing.byteLength !== row.byte_length) {
            throw new CoreStoreError(
              "CORRUPT_ASSET",
              `Conflicting byteLength for content-addressed asset ${normalizedSha}.`,
              { details: { backupId: safeBackupId, sha256: normalizedSha } },
            )
          }
          existing.sourceAssetIds.add(row.asset_id)
          continue
        }
        assetBySha.set(normalizedSha, {
          assetId: row.asset_id,
          sourceAssetIds: new Set([row.asset_id]),
          sha256: normalizedSha,
          byteLength: row.byte_length,
          mediaType: row.media_type,
          archivePath: assetRelativeRef(normalizedSha),
          diskPath,
        })
      }

      const assets: CapturedWorkspaceBackupAsset[] = [...assetBySha.values()]
        .sort((a, b) => a.sha256.localeCompare(b.sha256))
        .map((a) => ({
          assetId: a.assetId,
          sourceAssetIds: [...a.sourceAssetIds].sort(),
          sha256: a.sha256,
          byteLength: a.byteLength,
          mediaType: a.mediaType,
          archivePath: a.archivePath,
          diskPath: a.diskPath,
        }))

      const hashedSnapshot = hashFileStreamingSync(input.stagedSnapshotPath)

      return {
        capturedAt,
        workspaceId: this.workspaceId,
        backupId: safeBackupId,
        sqliteSchemaVersion: snapSchemaVersion,
        minCompatibleSchemaVersion: WORKSPACE_BACKUP_MIN_COMPATIBLE_SCHEMA_VERSION,
        stagedSnapshotPath: input.stagedSnapshotPath,
        sqliteSnapshotSha256: hashedSnapshot.sha256,
        sqliteSnapshotBytes: hashedSnapshot.byteLength,
        assets,
        pinnedAssetIds: [...prePinnedAssetIds].sort(),
        retentionPinPolicy,
        inventorySummary,
      }
    } catch (err) {
      this.releaseWorkspaceBackupPins(safeBackupId)
      try {
        if (existsSync(input.stagedSnapshotPath)) {
          rmSync(input.stagedSnapshotPath, { force: true })
        }
      } catch {
        // best-effort cleanup
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to capture consistent SQLite workspace backup snapshot.",
        { cause: err, details: { backupId: safeBackupId } },
      )
    }
  }

  releaseWorkspaceBackupPins(backupId: string): number {
    if (this.closed) return 0
    const safeBackupId = assertSafeSegment(backupId, "backupId")
    const policy = `workspace-backup:${safeBackupId}`
    let totalRemoved = 0
    if (this.schemaUserVersion >= 8) {
      const r1 = this.db
        .prepare(
          "DELETE FROM asset_retention_pins WHERE workspace_id = ? AND retention_policy = ?",
        )
        .run(this.workspaceId, policy)
      totalRemoved += Number(r1.changes ?? 0)
    }
    if (this.schemaUserVersion >= 2) {
      const r2 = this.db
        .prepare(
          "DELETE FROM backup_pins WHERE workspace_id = ? AND backup_id = ?",
        )
        .run(this.workspaceId, safeBackupId)
      totalRemoved += Number(r2.changes ?? 0)
    }
    return totalRemoved
  }

  commitStagedWorkspaceBackup(
    input: CommitStagedWorkspaceBackupInput,
  ): CommitStagedWorkspaceBackupResult {
    this.assertOpen()
    const committedAt = this.nowFn()
    const safeBackupId = assertSafeSegment(input.backupId, "backupId")
    const faults = input.faults
    const tmpBundleDirName = `.tmp-${safeBackupId}-${randomUUID().replaceAll("-", "").slice(0, 12)}`
    const tmpBundleDir = resolveContainedPath(
      this.paths.rootDir,
      "exports",
      tmpBundleDirName,
    )
    const finalBundleDir = resolveContainedPath(
      this.paths.rootDir,
      "exports",
      safeBackupId,
    )
    const writtenIndexPaths: string[] = []
    let renamedToFinal = false
    let emittedEvent: WorkspaceEvent | null = null
    let result!: CommitStagedWorkspaceBackupResult

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      // Idempotency check inside transaction
      const existingOp = this.findOperationReceipt({
        scopeKey: WORKSPACE_SCOPE_SENTINEL,
        actorId: input.actorId,
        operationName: input.operationName,
        idempotencyKey: input.idempotencyKey,
      })
      if (existingOp) {
        if (existingOp.inputHash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${input.idempotencyKey}" was already used for "${input.operationName}" with different input parameters.`,
            {
              details: {
                operationName: input.operationName,
                idempotencyKey: input.idempotencyKey,
              },
            },
          )
        }
        const replayedOutput = existingOp.result ?? {}
        const replayedBackupId =
          typeof replayedOutput.backupId === "string"
            ? replayedOutput.backupId
            : safeBackupId
        const existingRecord =
          this.getWorkspaceBackupRecord(replayedBackupId) ??
          WorkspaceBackupRecordSchema.parse({
            ...replayedOutput,
            actorId: input.actorId,
            manifest: input.manifest,
          })
        this.db.exec("COMMIT;")
        tryRemoveDir(stagingDirPath(this.paths.rootDir, input.stagingOpId))
        return {
          backupRecord: existingRecord,
          output: replayedOutput,
          receipt: { ...existingOp, replayed: true },
          replayed: true,
        }
      }

      input.assertPublishAuthorized?.()

      if (faults?.simulateEnospc) {
        throw new CoreStoreError(
          "INSUFFICIENT_EXPORT_CAPACITY",
          "Simulated disk full (ENOSPC) before workspace backup publish; zero files were published.",
          { retryable: true, details: { reason: "DISK_FULL", backupId: safeBackupId } },
        )
      }

      if (existsSync(finalBundleDir)) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Workspace backup "${safeBackupId}" already exists.`,
          { details: { backupId: safeBackupId, reason: "BACKUP_ID_ALREADY_EXISTS" } },
        )
      }

      const stagingRoot = stagingDirPath(this.paths.rootDir, input.stagingOpId)
      const verifyStaged = (
        fileName: string,
        expectedSha256: string,
        expectedByteLength: number,
        mediaType: string,
      ): { stagedPath: string; safeFileName: string; asset: AssetRef } => {
        const safeFileName = assertSafeSegment(fileName, "fileName")
        const normalizedMediaType = validateMediaType(mediaType)
        const normalizedSha = normalizeSha256(expectedSha256, "expectedSha256")
        const stagedPath = resolveContainedPath(stagingRoot, safeFileName)
        if (!existsSync(stagedPath)) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Staged workspace backup file "${safeFileName}" is missing before publish.`,
            { details: { backupId: safeBackupId, fileName: safeFileName } },
          )
        }
        const hashed = hashFileStreamingSync(stagedPath)
        if (
          hashed.byteLength !== expectedByteLength ||
          hashed.sha256 !== normalizedSha
        ) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Staged workspace backup file "${safeFileName}" failed byte-length or SHA-256 verification before publish.`,
            {
              details: {
                backupId: safeBackupId,
                fileName: safeFileName,
                expectedSha256: normalizedSha,
                actualSha256: hashed.sha256,
                expectedByteLength,
                actualByteLength: hashed.byteLength,
              },
            },
          )
        }
        const scopeHash12 = createHash("sha256")
          .update(`${WORKSPACE_SCOPE_SENTINEL}:${safeBackupId}:${safeFileName}`, "utf8")
          .digest("hex")
          .slice(0, 12)
        const assetId = `exp-${scopeHash12}-${normalizedSha}`
        return {
          stagedPath,
          safeFileName,
          asset: AssetRefSchema.parse({
            assetId,
            sha256: normalizedSha,
            mediaType: normalizedMediaType,
            byteLength: hashed.byteLength,
          }),
        }
      }

      const verifiedPkg = verifyStaged(
        input.packageFileName,
        input.packageExpectedSha256,
        input.packageExpectedByteLength,
        input.packageMediaType,
      )
      const verifiedManifest = verifyStaged(
        input.manifestFileName,
        input.manifestExpectedSha256,
        input.manifestExpectedByteLength,
        "application/json",
      )

      if (faults?.failAfterStage) {
        throw new CoreStoreError(
          "WORKER_FAILED",
          "Simulated failure after workspace backup staging; zero files were published.",
          { retryable: true, details: { reason: "FAIL_AFTER_STAGE", backupId: safeBackupId } },
        )
      }

      const backupRecord = WorkspaceBackupRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: this.workspaceId,
        backupId: safeBackupId,
        format: WORKSPACE_BACKUP_FORMAT_ID,
        formatVersion: input.formatVersion,
        sqliteSchemaVersion: input.sqliteSchemaVersion,
        minCompatibleSchemaVersion: input.minCompatibleSchemaVersion,
        actorId: input.actorId,
        nonClinicalNotice: input.nonClinicalNotice,
        packageFileName: verifiedPkg.safeFileName,
        packageAsset: verifiedPkg.asset,
        manifestFileName: verifiedManifest.safeFileName,
        manifestAsset: verifiedManifest.asset,
        sqliteSnapshotSha256: input.sqliteSnapshotSha256,
        sqliteSnapshotBytes: input.sqliteSnapshotBytes,
        manifestDigestSha256: input.manifestDigestSha256,
        inventorySummary: input.inventorySummary,
        excludedTransientState: input.excludedTransientState,
        manifest: input.manifest,
        createdAt: committedAt,
      })

      const finalOutput = input.buildResult({
        backupRecord,
        packageAsset: verifiedPkg.asset,
        manifestAsset: verifiedManifest.asset,
        createdAt: committedAt,
      })

      mkdirSync(tmpBundleDir, { recursive: true })
      renameSync(
        verifiedPkg.stagedPath,
        resolveContainedPath(tmpBundleDir, verifiedPkg.safeFileName),
      )
      renameSync(
        verifiedManifest.stagedPath,
        resolveContainedPath(tmpBundleDir, verifiedManifest.safeFileName),
      )
      writeFileSync(
        resolveContainedPath(tmpBundleDir, "workspace-backup-record.json"),
        `${JSON.stringify(backupRecord, null, 2)}\n`,
        "utf8",
      )

      faults?.onBeforeCommitTransaction?.()

      renameSync(tmpBundleDir, finalBundleDir)
      renamedToFinal = true

      if (faults?.failAfterRename) {
        throw new CoreStoreError(
          "WORKER_FAILED",
          "Simulated failure after workspace backup directory rename; rolling back published backup.",
          { retryable: true, details: { reason: "FAIL_AFTER_RENAME", backupId: safeBackupId } },
        )
      }

      for (const vf of [verifiedPkg, verifiedManifest]) {
        const shard1 = vf.asset.sha256.slice(0, 2)
        const shard2 = vf.asset.sha256.slice(2, 4)
        const shardDir = resolveContainedPath(
          this.paths.rootDir,
          "exports",
          "_index",
          shard1,
          shard2,
        )
        mkdirSync(shardDir, { recursive: true })
        const idxPath = resolveContainedPath(
          this.paths.rootDir,
          "exports",
          "_index",
          shard1,
          shard2,
          `${vf.asset.assetId}.json`,
        )
        const idxTmpPath = resolveContainedPath(
          this.paths.rootDir,
          "exports",
          "_index",
          shard1,
          shard2,
          `.${vf.asset.assetId}.${randomUUID().slice(0, 8)}.tmp`,
        )
        const idxPayload = {
          assetId: vf.asset.assetId,
          projectId: WORKSPACE_SCOPE_SENTINEL,
          exportId: safeBackupId,
          fileName: vf.safeFileName,
          sha256: vf.asset.sha256,
          byteLength: vf.asset.byteLength,
          mediaType: vf.asset.mediaType,
          segmentIds: [],
          isProjectBundle: false,
          isWorkspaceBackup: true,
        }
        writeFileSync(idxTmpPath, `${JSON.stringify(idxPayload)}\n`, "utf8")
        renameSync(idxTmpPath, idxPath)
        writtenIndexPaths.push(idxPath)
      }

      const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
      this.insertOperationRowInTx({
        operationId,
        scopeKey: WORKSPACE_SCOPE_SENTINEL,
        projectId: null,
        actorId: input.actorId,
        operationName: input.operationName,
        operationVersion: input.operationVersion,
        idempotencyKey: input.idempotencyKey,
        inputHash: input.inputHash,
        artifactId: null,
        artifactRevision: null,
        resultJson: JSON.stringify(finalOutput),
        createdAt: committedAt,
        completedAt: committedAt,
      })

      const receipt = OperationReceiptSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        operationId,
        operationName: input.operationName,
        operationVersion: input.operationVersion,
        workspaceId: this.workspaceId,
        projectId: WORKSPACE_SCOPE_SENTINEL,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: null,
        result: finalOutput,
        error: null,
        replayed: false,
        createdAt: committedAt,
        completedAt: committedAt,
      })

      emittedEvent = this.insertEventRowInTx({
        projectId: null,
        eventType: "workspace.backup.completed",
        operationId: input.operationName,
        actorId: input.actorId,
        payload: {
          backupId: safeBackupId,
          format: WORKSPACE_BACKUP_FORMAT_ID,
          sqliteSchemaVersion: input.sqliteSchemaVersion,
          manifestDigestSha256: input.manifestDigestSha256,
          sqliteSnapshotSha256: input.sqliteSnapshotSha256,
          packageSha256: verifiedPkg.asset.sha256,
          packageByteLength: verifiedPkg.asset.byteLength,
          assetCount: input.inventorySummary.assets,
        },
        createdAt: committedAt,
      })

      this.db.exec("COMMIT;")
      result = {
        backupRecord,
        output: finalOutput,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      tryRemoveDir(tmpBundleDir)
      if (renamedToFinal) {
        tryRemoveDir(finalBundleDir)
      }
      for (const idxPath of writtenIndexPaths) {
        try {
          if (existsSync(idxPath)) unlinkSync(idxPath)
        } catch {
          // ignore cleanup error
        }
      }
      throw err
    }

    tryRemoveDir(stagingDirPath(this.paths.rootDir, input.stagingOpId))
    if (emittedEvent) {
      this.emitEventToListeners(emittedEvent)
    }
    return result
  }

  completeJobWithStagedProjectExport(
    input: CompleteJobWithStagedProjectExportInput,
  ): { committed: boolean; job: JobRecord } {
    this.assertOpen()
    const committedAt = this.nowFn()
    const safeExportId = assertSafeSegment(input.exportId, "exportId")
    const faults = input.faults
    let emittedEvent: WorkspaceEvent | null = null
    let committedJob!: JobRecord
    let committed = false
    let stagingToClean: string | null = input.stagingOpId

    const tmpBundleDirName = `.tmp-${safeExportId}-${randomUUID().replaceAll("-", "").slice(0, 12)}`
    const tmpBundleDir = resolveContainedPath(
      this.paths.rootDir,
      "exports",
      tmpBundleDirName,
    )
    const finalBundleDir = resolveContainedPath(
      this.paths.rootDir,
      "exports",
      safeExportId,
    )
    const writtenIndexPaths: string[] = []
    let renamedToFinal = false

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const jobRow = this.selectJobRow(input.jobId)
      if (!jobRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Job "${input.jobId}" does not exist.`,
          { details: { jobId: input.jobId } },
        )
      }
      stagingToClean = jobRow.staging_op_id ?? input.stagingOpId

      if (jobRow.status === "cancelling" || jobRow.status === "cancelled") {
        const cancelError: ApiError = {
          code: "CANCELLED",
          message:
            "Project export job cancellation raced with publish; zero files were published.",
          details: { jobId: input.jobId, exportId: safeExportId },
          retryable: false,
        }
        this.db
          .prepare(
            "UPDATE jobs SET status = 'cancelled', error_json = ?, completed_at = ?, updated_at = ? WHERE job_id = ?",
          )
          .run(JSON.stringify(cancelError), committedAt, committedAt, input.jobId)
        this.db
          .prepare("DELETE FROM job_asset_pins WHERE job_id = ?")
          .run(input.jobId)
        emittedEvent = this.insertEventRowInTx({
          projectId: jobRow.project_id,
          eventType: "job.cancelled",
          operationId: jobRow.operation_name,
          actorId: input.actorId,
          payload: {
            jobId: input.jobId,
            operationId: jobRow.operation_name,
            exportId: safeExportId,
            status: "cancelled",
          },
          createdAt: committedAt,
        })
        committedJob = this.hydrateJobRow(this.selectJobRow(input.jobId)!)
        this.db.exec("COMMIT;")
        committed = false
      } else {
        input.assertPublishAuthorized?.()

        if (faults?.simulateEnospc) {
          throw new CoreStoreError(
            "INSUFFICIENT_EXPORT_CAPACITY",
            "Simulated disk full (ENOSPC) before project export publish; zero files were published.",
            {
              retryable: true,
              details: { reason: "DISK_FULL", exportId: safeExportId },
            },
          )
        }

        if (existsSync(finalBundleDir)) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Project export bundle "${safeExportId}" already exists.`,
            {
              details: {
                exportId: safeExportId,
                reason: "EXPORT_ID_ALREADY_EXISTS",
              },
            },
          )
        }

        const stagingRoot = stagingDirPath(this.paths.rootDir, input.stagingOpId)
        const verifyStaged = (
          fileName: string,
          expectedSha256: string,
          expectedByteLength: number,
          mediaType: string,
        ): { stagedPath: string; safeFileName: string; asset: AssetRef } => {
          const safeFileName = assertSafeSegment(fileName, "fileName")
          const normalizedMediaType = validateMediaType(mediaType)
          const normalizedSha = normalizeSha256(expectedSha256, "expectedSha256")
          const stagedPath = resolveContainedPath(stagingRoot, safeFileName)
          if (!existsSync(stagedPath)) {
            throw new CoreStoreError(
              "CORRUPT_ASSET",
              `Staged project export file "${safeFileName}" is missing before publish.`,
              { details: { exportId: safeExportId, fileName: safeFileName } },
            )
          }
          const hashed = hashFileStreamingSync(stagedPath)
          if (
            hashed.byteLength !== expectedByteLength ||
            hashed.sha256 !== normalizedSha
          ) {
            throw new CoreStoreError(
              "CORRUPT_ASSET",
              `Staged project export file "${safeFileName}" failed byte-length or SHA-256 verification before publish.`,
              {
                details: {
                  exportId: safeExportId,
                  fileName: safeFileName,
                  expectedSha256: normalizedSha,
                  actualSha256: hashed.sha256,
                  expectedByteLength,
                  actualByteLength: hashed.byteLength,
                },
              },
            )
          }
          const scopeHash12 = createHash("sha256")
            .update(`${jobRow.project_id}:${safeExportId}:${safeFileName}`, "utf8")
            .digest("hex")
            .slice(0, 12)
          const assetId = `exp-${scopeHash12}-${normalizedSha}`
          return {
            stagedPath,
            safeFileName,
            asset: AssetRefSchema.parse({
              assetId,
              sha256: normalizedSha,
              mediaType: normalizedMediaType,
              byteLength: hashed.byteLength,
            }),
          }
        }

        const verifiedPkg = verifyStaged(
          input.packageFileName,
          input.packageExpectedSha256,
          input.packageExpectedByteLength,
          input.packageMediaType,
        )
        const verifiedManifest = verifyStaged(
          input.manifestFileName,
          input.manifestExpectedSha256,
          input.manifestExpectedByteLength,
          "application/json",
        )

        if (faults?.failAfterStage) {
          throw new CoreStoreError(
            "WORKER_FAILED",
            "Simulated failure after project export staging; zero files were published.",
            { retryable: true, details: { reason: "FAIL_AFTER_STAGE", exportId: safeExportId } },
          )
        }

        const projectId = jobRow.project_id
        if (!projectId) {
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            `Staged project export job "${input.jobId}" is missing a required projectId.`,
          )
        }
        const exportRecord = ProjectExportBundleRecordSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: this.workspaceId,
          projectId,
          exportId: safeExportId,
          exportSnapshotId: input.exportSnapshotId,
          format: PROJECT_PACKAGE_FORMAT_ID,
          formatVersion: input.formatVersion,
          actorId: jobRow.actor_id || input.actorId,
          nonClinicalNotice: input.nonClinicalNotice,
          entrySceneRef: input.entrySceneRef,
          entryScenePkgRef: input.entryScenePkgRef,
          packageFileName: verifiedPkg.safeFileName,
          packageAsset: verifiedPkg.asset,
          manifestFileName: verifiedManifest.safeFileName,
          manifestAsset: verifiedManifest.asset,
          manifestDigestSha256: input.manifestDigestSha256,
          snapshotBoundary: input.snapshotBoundary,
          redactionSummary: input.redactionSummary,
          manifest: input.manifest,
          exportedAt: committedAt,
        })

        const finalResult = input.buildResult({
          exportRecord,
          packageAsset: verifiedPkg.asset,
          manifestAsset: verifiedManifest.asset,
          exportedAt: committedAt,
        })

        mkdirSync(tmpBundleDir, { recursive: true })
        // Move staged files into tmpBundleDir (same filesystem, zero extra copy for large bundles!)
        renameSync(
          verifiedPkg.stagedPath,
          resolveContainedPath(tmpBundleDir, verifiedPkg.safeFileName),
        )
        renameSync(
          verifiedManifest.stagedPath,
          resolveContainedPath(tmpBundleDir, verifiedManifest.safeFileName),
        )
        writeFileSync(
          resolveContainedPath(tmpBundleDir, "project-export-record.json"),
          `${JSON.stringify(exportRecord, null, 2)}\n`,
          "utf8",
        )

        faults?.onBeforeCommitTransaction?.()

        renameSync(tmpBundleDir, finalBundleDir)
        renamedToFinal = true

        if (faults?.failAfterRename) {
          throw new CoreStoreError(
            "WORKER_FAILED",
            "Simulated failure after project export directory rename; rolling back published bundle.",
            { retryable: true, details: { reason: "FAIL_AFTER_RENAME", exportId: safeExportId } },
          )
        }

        for (const vf of [verifiedPkg, verifiedManifest]) {
          const shard1 = vf.asset.sha256.slice(0, 2)
          const shard2 = vf.asset.sha256.slice(2, 4)
          const shardDir = resolveContainedPath(
            this.paths.rootDir,
            "exports",
            "_index",
            shard1,
            shard2,
          )
          mkdirSync(shardDir, { recursive: true })
          const idxPath = resolveContainedPath(
            this.paths.rootDir,
            "exports",
            "_index",
            shard1,
            shard2,
            `${vf.asset.assetId}.json`,
          )
          const idxTmpPath = resolveContainedPath(
            this.paths.rootDir,
            "exports",
            "_index",
            shard1,
            shard2,
            `.${vf.asset.assetId}.${randomUUID().slice(0, 8)}.tmp`,
          )
          const idxPayload = {
            assetId: vf.asset.assetId,
            projectId: jobRow.project_id,
            exportId: safeExportId,
            fileName: vf.safeFileName,
            sha256: vf.asset.sha256,
            byteLength: vf.asset.byteLength,
            mediaType: vf.asset.mediaType,
            segmentIds: [],
            isProjectBundle: true,
          }
          writeFileSync(idxTmpPath, `${JSON.stringify(idxPayload)}\n`, "utf8")
          renameSync(idxTmpPath, idxPath)
          writtenIndexPaths.push(idxPath)
        }

        const operationId =
          jobRow.operation_id || `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
        const operationName = jobRow.operation_name
        const operationVersion = jobRow.operation_version || "1.0.0"
        const idempotencyKey = jobRow.idempotency_key || input.jobId
        const inputHash =
          jobRow.input_hash || sha256CanonicalJson({ jobId: input.jobId })
        const actorId = jobRow.actor_id || input.actorId

        this.insertOperationRowInTx({
          operationId,
          scopeKey: projectId,
          projectId,
          actorId,
          operationName,
          operationVersion,
          idempotencyKey,
          inputHash,
          artifactId: null,
          artifactRevision: null,
          resultJson: JSON.stringify(finalResult),
          createdAt: jobRow.created_at,
          completedAt: committedAt,
          replace: true,
        })

        const receipt = OperationReceiptSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          operationId,
          operationName,
          operationVersion,
          workspaceId: this.workspaceId,
          projectId: jobRow.project_id,
          actorId,
          idempotencyKey,
          inputHash,
          status: "succeeded",
          artifactRef: null,
          result: finalResult,
          error: null,
          replayed: false,
          createdAt: jobRow.created_at,
          completedAt: committedAt,
        })
        const doneProgress = JobProgressSchema.parse({
          percent: 100,
          phase: "succeeded",
          message: `Portable project bundle ${safeExportId} verified and published.`,
          updatedAt: committedAt,
        })

        this.db
          .prepare(
            `UPDATE jobs
             SET status = 'succeeded',
                 progress_json = ?,
                 result_json = ?,
                 receipt_json = ?,
                 error_json = NULL,
                 completed_at = ?,
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(
            JSON.stringify(doneProgress),
            JSON.stringify(finalResult),
            JSON.stringify(receipt),
            committedAt,
            committedAt,
            input.jobId,
          )
        this.db
          .prepare("DELETE FROM job_asset_pins WHERE job_id = ?")
          .run(input.jobId)

        emittedEvent = this.insertEventRowInTx({
          projectId: jobRow.project_id,
          eventType: "project.exported",
          operationId: operationName,
          actorId,
          payload: {
            jobId: input.jobId,
            operationId: operationName,
            exportId: safeExportId,
            exportSnapshotId: input.exportSnapshotId,
            format: PROJECT_PACKAGE_FORMAT_ID,
            manifestDigestSha256: input.manifestDigestSha256,
            packageSha256: verifiedPkg.asset.sha256,
            packageByteLength: verifiedPkg.asset.byteLength,
            status: "succeeded",
          },
          createdAt: committedAt,
        })
        committedJob = this.hydrateJobRow(this.selectJobRow(input.jobId)!)
        this.db.exec("COMMIT;")
        committed = true
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      tryRemoveDir(tmpBundleDir)
      if (renamedToFinal) {
        tryRemoveDir(finalBundleDir)
      }
      for (const idxPath of writtenIndexPaths) {
        try {
          if (existsSync(idxPath)) unlinkSync(idxPath)
        } catch {
          // ignore cleanup error
        }
      }
      throw err
    }

    if (stagingToClean) {
      tryRemoveDir(stagingDirPath(this.paths.rootDir, stagingToClean))
    }
    if (emittedEvent) {
      this.emitEventToListeners(emittedEvent)
    }
    this.tryFinalizeCancellingRunsForJob(input.jobId, input.actorId)
    return { committed, job: committedJob }
  }

  registerJob(input: RegisterJobInput): {
    jobId: string
    status: JobStatus
    pinnedAssetIds: string[]
    stagingOpId: string | null
  } {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const jobId = input.jobId
      ? assertSafeSegment(input.jobId, "jobId")
      : `job-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    const status = JobStatusSchema.parse(input.status ?? "queued")
    const stagingOpId = input.stagingOpId
      ? assertSafeSegment(input.stagingOpId, "stagingOpId")
      : null
    const pinnedAssetIds = [...new Set(input.pinnedAssetIds ?? [])]
    const now = this.nowFn()

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      if (this.schemaUserVersion >= 12) {
        this.db
          .prepare(
            `INSERT INTO jobs (
              job_id, workspace_id, scope_key, project_id, operation_name, status,
              staging_op_id, pinned_assets_json, input_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            jobId,
            this.workspaceId,
            projectId,
            projectId,
            input.operationName,
            status,
            stagingOpId,
            JSON.stringify(pinnedAssetIds),
            input.input ? JSON.stringify(input.input) : null,
            now,
            now,
          )
      } else {
        this.db
          .prepare(
            `INSERT INTO jobs (
              job_id, workspace_id, project_id, operation_name, status,
              staging_op_id, pinned_assets_json, input_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            jobId,
            this.workspaceId,
            projectId,
            input.operationName,
            status,
            stagingOpId,
            JSON.stringify(pinnedAssetIds),
            input.input ? JSON.stringify(input.input) : null,
            now,
            now,
          )
      }

      const pinStmt = this.db.prepare(
        "INSERT OR IGNORE INTO job_asset_pins (job_id, asset_id) VALUES (?, ?)",
      )
      for (const assetId of pinnedAssetIds) {
        pinStmt.run(jobId, assetId)
      }

      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Failed to register job record (check projectId and pinnedAssetIds).",
        { cause: err },
      )
    }

    return { jobId, status, pinnedAssetIds, stagingOpId }
  }

  updateJobStatus(jobId: string, status: JobStatus): void {
    this.assertOpen()
    const validStatus = JobStatusSchema.parse(status)
    const now = this.nowFn()
    const result = this.db
      .prepare("UPDATE jobs SET status = ?, updated_at = ? WHERE job_id = ?")
      .run(validStatus, now, jobId)
    if (result.changes === 0) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Job "${jobId}" does not exist.`,
        { details: { jobId } },
      )
    }
  }

  pinAssetForBackup(input: PinBackupAssetInput): {
    pinId: string
    backupId: string
    assetId: string
    expiresAt: string | null
  } {
    this.assertOpen()
    if (this.schemaUserVersion < 2) {
      throw new CoreStoreError(
        "UNSUPPORTED_OPERATION",
        "Backup asset pins require workspace schema version >= 2.",
      )
    }
    const pinId = input.pinId
      ? assertSafeSegment(input.pinId, "pinId")
      : `pin-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    const backupId = assertSafeSegment(input.backupId, "backupId")
    const assetId = assertSafeSegment(input.assetId, "assetId")
    const now = this.nowFn()

    try {
      this.db
        .prepare(
          `INSERT INTO backup_pins (pin_id, workspace_id, backup_id, asset_id, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          pinId,
          this.workspaceId,
          backupId,
          assetId,
          now,
          input.expiresAt ?? null,
        )
    } catch (err) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Cannot pin asset "${assetId}" for backup "${backupId}".`,
        { details: { assetId, backupId }, cause: err },
      )
    }

    return {
      pinId,
      backupId,
      assetId,
      expiresAt: input.expiresAt ?? null,
    }
  }

  releaseBackupPin(pinId: string): void {
    this.assertOpen()
    if (this.schemaUserVersion < 2) return
    this.db.prepare("DELETE FROM backup_pins WHERE pin_id = ?").run(pinId)
  }

  protectStagingOpId(stagingOpId: string): void {
    const safeId = assertSafeSegment(stagingOpId, "stagingOpId")
    this.activeInProcessStagingOpIds.add(safeId)
  }

  releaseStagingOpId(stagingOpId: string): void {
    this.activeInProcessStagingOpIds.delete(stagingOpId)
  }

  private collectProtectedAssetSets(nowIso: string): {
    revisionSha256s: Set<string>
    jobSha256s: Set<string>
    backupSha256s: Set<string>
    retentionSha256s: Set<string>
    activeStagingOpIds: Set<string>
    allProtectedSha256s: Set<string>
    referencedAssetRows: Array<{
      asset_id: string
      sha256: string
      byte_length: number
    }>
  } {
    const revRows = this.db
      .prepare(
        `SELECT DISTINCT a.asset_id, a.sha256, a.byte_length
         FROM revision_assets ra
         JOIN assets a ON a.asset_id = ra.asset_id`,
      )
      .all() as Array<{ asset_id: string; sha256: string; byte_length: number }>

    const placeholders = ACTIVE_JOB_STATUSES.map(() => "?").join(", ")
    const jobPinRows = this.db
      .prepare(
        `SELECT DISTINCT a.asset_id, a.sha256, a.byte_length
         FROM job_asset_pins jp
         JOIN jobs j ON j.job_id = jp.job_id
         JOIN assets a ON a.asset_id = jp.asset_id
         WHERE j.status IN (${placeholders})`,
      )
      .all(...ACTIVE_JOB_STATUSES) as Array<{
      asset_id: string
      sha256: string
      byte_length: number
    }>

    const activeJobs = this.db
      .prepare(
        `SELECT staging_op_id, pinned_assets_json
         FROM jobs
         WHERE status IN (${placeholders})`,
      )
      .all(...ACTIVE_JOB_STATUSES) as Array<{
      staging_op_id: string | null
      pinned_assets_json: string
    }>

    const activeStagingOpIds = new Set<string>(this.activeInProcessStagingOpIds)
    const extraJobAssetIds = new Set<string>()
    for (const job of activeJobs) {
      if (job.staging_op_id) {
        activeStagingOpIds.add(job.staging_op_id)
      }
      try {
        const parsed = JSON.parse(job.pinned_assets_json) as unknown
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === "string" && item.length > 0) {
              extraJobAssetIds.add(item)
            }
          }
        }
      } catch {
        // ignore malformed json
      }
    }

    const backupRows =
      this.schemaUserVersion >= 2
        ? (this.db
            .prepare(
              `SELECT DISTINCT bp.backup_id, a.asset_id, a.sha256, a.byte_length
               FROM backup_pins bp
               JOIN assets a ON a.asset_id = bp.asset_id
               WHERE bp.expires_at IS NULL OR bp.expires_at > ?`,
            )
            .all(nowIso) as Array<{
            backup_id: string
            asset_id: string
            sha256: string
            byte_length: number
          }>)
        : []
    for (const row of backupRows) {
      if (row.backup_id) {
        activeStagingOpIds.add(`wsbkp-stage-${row.backup_id}`)
        activeStagingOpIds.add(row.backup_id)
      }
    }

    const revisionSha256s = new Set<string>(revRows.map((r) => r.sha256))
    const jobSha256s = new Set<string>(jobPinRows.map((r) => r.sha256))
    for (const extra of extraJobAssetIds) {
      if (SHA256_RE.test(extra)) {
        jobSha256s.add(extra)
      } else {
        const row = this.db
          .prepare("SELECT sha256 FROM assets WHERE asset_id = ?")
          .get(extra) as { sha256: string } | undefined
        if (row) jobSha256s.add(row.sha256)
      }
    }
    const backupSha256s = new Set<string>(backupRows.map((r) => r.sha256))

    const retentionRows =
      this.schemaUserVersion >= 8
        ? (this.db
            .prepare(
              `SELECT DISTINCT a.asset_id, a.sha256, a.byte_length
               FROM asset_retention_pins rp
               JOIN assets a ON a.asset_id = rp.asset_id`,
            )
            .all() as Array<{
            asset_id: string
            sha256: string
            byte_length: number
          }>)
        : []
    const retentionSha256s = new Set<string>(retentionRows.map((r) => r.sha256))

    const allProtectedSha256s = new Set<string>([
      ...revisionSha256s,
      ...jobSha256s,
      ...backupSha256s,
      ...retentionSha256s,
    ])

    const byAssetId = new Map<
      string,
      { asset_id: string; sha256: string; byte_length: number }
    >()
    for (const r of [
      ...revRows,
      ...jobPinRows,
      ...backupRows,
      ...retentionRows,
    ]) {
      byAssetId.set(r.asset_id, r)
    }

    return {
      revisionSha256s,
      jobSha256s,
      backupSha256s,
      retentionSha256s,
      activeStagingOpIds,
      allProtectedSha256s,
      referencedAssetRows: [...byAssetId.values()],
    }
  }

  private listDiskAssetFiles(): Array<{
    sha256: string
    fullPath: string
    relativeRef: string
    byteLength: number
  }> {
    const results: Array<{
      sha256: string
      fullPath: string
      relativeRef: string
      byteLength: number
    }> = []

    const walk = (dir: string, relParts: string[]): void => {
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        const st = statSync(full)
        if (st.isDirectory()) {
          walk(full, [...relParts, entry])
        } else if (st.isFile()) {
          results.push({
            sha256: entry,
            fullPath: full,
            relativeRef: ["assets", "sha256", ...relParts, entry].join("/"),
            byteLength: st.size,
          })
        }
      }
    }

    walk(this.paths.assetsRootDir, [])
    return results
  }

  gc(options?: GcOptions): StoreGcReport {
    this.assertOpen()
    const dryRun = options?.dryRun ?? false
    const stagingMaxAgeMs = options?.stagingMaxAgeMs ?? 0
    const nowIso = this.nowFn()
    const nowMs = Date.parse(nowIso)

    const protectedSets = this.collectProtectedAssetSets(nowIso)

    // 1. Clean expired staging entries while protecting active jobs, active upload sessions, and fresh staging dirs
    const removedStagingIds: string[] = []
    let stagingProtectedCount = 0
    if (existsSync(this.paths.stagingRootDir)) {
      for (const entry of readdirSync(this.paths.stagingRootDir)) {
        const full = join(this.paths.stagingRootDir, entry)
        if (entry === "uploads" && statSync(full).isDirectory()) {
          for (const uploadId of readdirSync(full)) {
            const uploadDir = join(full, uploadId)
            const session = readUploadSessionRecord(this.paths.rootDir, uploadId)
            const expired = !session || isUploadSessionExpired(session, nowMs)
            const isPinned = protectedSets.activeStagingOpIds.has(uploadId)
            if (!expired || isPinned) {
              stagingProtectedCount += 1
              continue
            }
            if (!dryRun) {
              rmSync(uploadDir, { recursive: true, force: true })
            }
            removedStagingIds.push(uploadId)
          }
          continue
        }
        const st = statSync(full)
        const ageMs = Math.max(0, nowMs - st.mtimeMs)
        const isJobPinned = protectedSets.activeStagingOpIds.has(entry)
        const isWithinGrace = stagingMaxAgeMs > 0 && ageMs < stagingMaxAgeMs

        if (isJobPinned || isWithinGrace) {
          stagingProtectedCount += 1
          continue
        }
        if (!dryRun) {
          rmSync(full, { recursive: true, force: true })
        }
        removedStagingIds.push(entry)
      }
    }

    // 2. Clean unreferenced orphan files in assets/sha256 while strictly protecting
    //    revisions (current + historical), active jobs, and active backup pins.
    const diskFiles = this.listDiskAssetFiles()
    const removedAssetSha256s: string[] = []
    let orphanAssetsRemovedBytes = 0

    for (const file of diskFiles) {
      if (protectedSets.allProtectedSha256s.has(file.sha256)) {
        continue
      }
      if (!dryRun) {
        unlinkSync(file.fullPath)
        pruneEmptyParentShardDirs(this.paths.assetsRootDir, file.fullPath)
        if (SHA256_RE.test(file.sha256)) {
          const deleteSql =
            this.schemaUserVersion >= 8
              ? `DELETE FROM assets
                 WHERE sha256 = ?
                   AND asset_id NOT IN (SELECT asset_id FROM revision_assets)
                   AND asset_id NOT IN (SELECT asset_id FROM job_asset_pins)
                   AND asset_id NOT IN (SELECT asset_id FROM backup_pins)
                   AND asset_id NOT IN (SELECT asset_id FROM asset_retention_pins)`
              : this.schemaUserVersion >= 2
                ? `DELETE FROM assets
                   WHERE sha256 = ?
                     AND asset_id NOT IN (SELECT asset_id FROM revision_assets)
                     AND asset_id NOT IN (SELECT asset_id FROM job_asset_pins)
                     AND asset_id NOT IN (SELECT asset_id FROM backup_pins)`
                : `DELETE FROM assets
                   WHERE sha256 = ?
                     AND asset_id NOT IN (SELECT asset_id FROM revision_assets)
                     AND asset_id NOT IN (SELECT asset_id FROM job_asset_pins)`
          this.db.prepare(deleteSql).run(file.sha256)
        }
      }
      if (SHA256_RE.test(file.sha256)) {
        removedAssetSha256s.push(file.sha256)
      }
      orphanAssetsRemovedBytes += file.byteLength
    }

    return StoreGcReportSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      dryRun,
      stagingRemovedCount: removedStagingIds.length,
      stagingProtectedCount,
      orphanAssetsRemovedCount: removedAssetSha256s.length,
      orphanAssetsRemovedBytes,
      protectedByRevisionsCount: protectedSets.revisionSha256s.size,
      protectedByActiveJobsCount: protectedSets.jobSha256s.size,
      protectedByBackupPinsCount: protectedSets.backupSha256s.size,
      protectedByRetentionPinsCount: protectedSets.retentionSha256s.size,
      removedStagingIds: removedStagingIds.sort(),
      removedAssetSha256s: removedAssetSha256s.sort(),
      executedAt: nowIso,
    })
  }

  verifyWorkspace(): StoreVerifyReport {
    this.assertOpen()
    const checkedAt = this.nowFn()
    const issues: StoreVerifyIssue[] = []

    const integrityRows = this.db
      .prepare("PRAGMA integrity_check")
      .all() as Array<{ integrity_check?: string }>
    const sqliteIntegrityOk =
      integrityRows.length === 1 && integrityRows[0]?.integrity_check === "ok"
    if (!sqliteIntegrityOk) {
      issues.push({
        code: "SQLITE_INTEGRITY_ERROR",
        severity: "error",
        message: "SQLite PRAGMA integrity_check reported database corruption.",
      })
    }

    const fkRows = this.db.prepare("PRAGMA foreign_key_check").all() as unknown[]
    const foreignKeysOk = fkRows.length === 0
    if (!foreignKeysOk) {
      issues.push({
        code: "FOREIGN_KEY_VIOLATION",
        severity: "error",
        message: `SQLite PRAGMA foreign_key_check detected ${fkRows.length} violation(s).`,
      })
    }

    const protectedSets = this.collectProtectedAssetSets(checkedAt)
    let verifiedAssetCount = 0
    let missingAssetCount = 0
    let corruptAssetCount = 0

    for (const row of protectedSets.referencedAssetRows) {
      const diskPath = assetDiskPath(this.paths.rootDir, row.sha256)
      const relRef = assetRelativeRef(row.sha256)
      if (!existsSync(diskPath)) {
        missingAssetCount += 1
        issues.push({
          code: "MISSING_ASSET",
          severity: "error",
          assetId: row.asset_id,
          sha256: row.sha256,
          relativeRef: relRef,
          message: `Referenced asset ${row.asset_id} is missing from immutable storage.`,
        })
        continue
      }

      const streamed = hashFileStreamingSync(diskPath)
      if (streamed.byteLength !== row.byte_length) {
        corruptAssetCount += 1
        issues.push({
          code: "BYTE_LENGTH_MISMATCH",
          severity: "error",
          assetId: row.asset_id,
          sha256: row.sha256,
          relativeRef: relRef,
          message: `Asset ${row.asset_id} byteLength ${streamed.byteLength} does not match expected ${row.byte_length}.`,
        })
        continue
      }

      if (streamed.sha256 !== row.sha256) {
        corruptAssetCount += 1
        issues.push({
          code: "CORRUPT_ASSET",
          severity: "error",
          assetId: row.asset_id,
          sha256: row.sha256,
          relativeRef: relRef,
          message: `Asset ${row.asset_id} failed SHA-256 verification.`,
        })
        continue
      }

      verifiedAssetCount += 1
    }

    // Detect orphan asset files (warning — safe to clean with gc())
    const diskFiles = this.listDiskAssetFiles()
    let orphanAssetCount = 0
    for (const file of diskFiles) {
      if (!protectedSets.allProtectedSha256s.has(file.sha256)) {
        orphanAssetCount += 1
        issues.push({
          code: "ORPHAN_ASSET",
          severity: "warning",
          ...(SHA256_RE.test(file.sha256) ? { sha256: file.sha256 } : {}),
          relativeRef: file.relativeRef,
          message: "Unreferenced orphan file present in immutable asset storage.",
        })
      }
    }

    // Detect stale staging entries not tied to active jobs (or expired upload sessions)
    let staleStagingCount = 0
    const verifyNowMs = Date.parse(checkedAt)
    if (existsSync(this.paths.stagingRootDir)) {
      for (const entry of readdirSync(this.paths.stagingRootDir)) {
        const entryFull = join(this.paths.stagingRootDir, entry)
        if (entry === "uploads" && statSync(entryFull).isDirectory()) {
          for (const uploadId of readdirSync(entryFull)) {
            const session = readUploadSessionRecord(this.paths.rootDir, uploadId)
            const expired = !session || isUploadSessionExpired(session, verifyNowMs)
            if (expired && !protectedSets.activeStagingOpIds.has(uploadId)) {
              staleStagingCount += 1
              issues.push({
                code: "STALE_STAGING",
                severity: "warning",
                relativeRef: `staging/uploads/${uploadId}`,
                message: "Expired upload staging session awaiting garbage collection.",
              })
            }
          }
          continue
        }
        if (!protectedSets.activeStagingOpIds.has(entry)) {
          staleStagingCount += 1
          issues.push({
            code: "STALE_STAGING",
            severity: "warning",
            relativeRef: `staging/${entry}`,
            message: "Unreferenced staging directory left over from an incomplete operation.",
          })
        }
      }
    }

    const ok =
      sqliteIntegrityOk &&
      foreignKeysOk &&
      missingAssetCount === 0 &&
      corruptAssetCount === 0

    return StoreVerifyReportSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      ok,
      sqliteIntegrityOk,
      foreignKeysOk,
      schemaUserVersion: this.schemaUserVersion,
      checkedAssetCount: protectedSets.referencedAssetRows.length,
      verifiedAssetCount,
      missingAssetCount,
      corruptAssetCount,
      orphanAssetCount,
      staleStagingCount,
      issues,
      checkedAt,
    })
  }

  /**
   * Recovers any jobs left in non-terminal states (`queued`, `running`, `validating`,
   * `cancelling`) after an unclean Core service exit or restart.
   *
   * - `cancelling` jobs finalize cleanly as `cancelled`.
   * - `queued` / `running` / `validating` jobs transition to retryable `failed`
   *   (`WORKER_FAILED` / `reason: "SERVICE_INTERRUPTED"`) so callers can inspect
   *   diagnostics and retry cleanly with the exact same `idempotencyKey`.
   * - Staging directories and `job_asset_pins` for interrupted jobs are cleaned up
   *   so zero half-published artifacts or stale staging dirs remain.
   */
  recoverInterruptedJobs(): JobRecord[] {
    this.assertOpen()
    if (this.schemaUserVersion < 3) {
      return []
    }

    const now = this.nowFn()
    const recovered: JobRecord[] = []
    const stagingToClean: string[] = []
    const emittedEvents: WorkspaceEvent[] = []

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const rows = this.db
        .prepare(
          `SELECT ${this.getJobSelectColumns()}
           FROM jobs
           WHERE workspace_id = ?
             AND status IN ('queued', 'running', 'validating', 'cancelling')
           ORDER BY created_at ASC, job_id ASC`,
        )
        .all(this.workspaceId) as unknown as RawJobRow[]

      const updateJobStmt = this.db.prepare(
        "UPDATE jobs SET status = ?, error_json = ?, completed_at = ?, updated_at = ? WHERE job_id = ?",
      )
      const deletePinsStmt = this.db.prepare(
        "DELETE FROM job_asset_pins WHERE job_id = ?",
      )

      for (const row of rows) {
        const actorId = row.actor_id || "system"
        if (row.status === "cancelling") {
          const cancelError: ApiError = {
            code: "CANCELLED",
            message:
              "Job was cancelled before commit; no artifacts were published.",
            details: { jobId: row.job_id },
            retryable: false,
          }
          updateJobStmt.run(
            "cancelled",
            JSON.stringify(cancelError),
            now,
            now,
            row.job_id,
          )
          deletePinsStmt.run(row.job_id)
          emittedEvents.push(
            this.insertEventRowInTx({
              projectId: row.project_id,
              eventType: "job.cancelled",
              operationId: row.operation_name,
              actorId,
              payload: {
                jobId: row.job_id,
                operationId: row.operation_name,
                status: "cancelled",
              },
              createdAt: now,
            }),
          )
        } else {
          const interruptError: ApiError = {
            code: "WORKER_FAILED",
            message:
              "Job was interrupted by Core service restart before completion; resubmit with the same idempotencyKey to retry cleanly.",
            details: {
              reason: "SERVICE_INTERRUPTED",
              previousStatus: row.status,
              jobId: row.job_id,
            },
            retryable: true,
            suggestions: [
              "Retry the operation with the exact same idempotencyKey and input to resume without duplicating artifacts.",
            ],
          }
          updateJobStmt.run(
            "failed",
            JSON.stringify(interruptError),
            now,
            now,
            row.job_id,
          )
          deletePinsStmt.run(row.job_id)
          emittedEvents.push(
            this.insertEventRowInTx({
              projectId: row.project_id,
              eventType: "job.failed",
              operationId: row.operation_name,
              actorId,
              payload: {
                jobId: row.job_id,
                operationId: row.operation_name,
                status: "failed",
                error: interruptError,
              },
              createdAt: now,
            }),
          )
        }

        if (row.staging_op_id) {
          stagingToClean.push(row.staging_op_id)
        }
        recovered.push(this.hydrateJobRow(this.selectJobRow(row.job_id)!))
      }

      // Sweep any orphaned temporary export-snapshot:* / workspace-backup:* retention pins
      // and temporary workspace-backup backup_pins left by an unclean process crash
      if (this.schemaUserVersion >= 8) {
        this.db
          .prepare(
            `DELETE FROM asset_retention_pins
             WHERE workspace_id = ?
               AND (retention_policy LIKE 'export-snapshot:%'
                    OR retention_policy LIKE 'workspace-backup:%')`,
          )
          .run(this.workspaceId)
      }
      if (this.schemaUserVersion >= 2) {
        this.db
          .prepare(
            `DELETE FROM backup_pins
             WHERE workspace_id = ?
               AND pin_id LIKE 'wsbkp-pin-%'`,
          )
          .run(this.workspaceId)
      }

      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      throw err
    }

    for (const stagingOpId of stagingToClean) {
      tryRemoveDir(stagingDirPath(this.paths.rootDir, stagingOpId))
    }
    for (const ev of emittedEvents) {
      this.emitEventToListeners(ev)
    }
    for (const job of recovered) {
      this.tryFinalizeCancellingRunsForJob(job.jobId, "system")
    }

    return recovered
  }

  /**
   * Recovers any isolated Python research executions interrupted by an unclean Core
   * restart (cards atomically consumed in `research_exec_authorizations` with no
   * corresponding row in `research_exec_receipts`), persisting a durable `failed`
   * receipt (`outcome: "interrupted"`) and sweeping orphaned `staging/exec-*` temp dirs.
   */
  recoverInterruptedExecutions(): ExecExecutionReceipt[] {
    this.assertOpen()
    if (this.schemaUserVersion < 9) {
      return []
    }

    const now = this.nowFn()
    const recovered: ExecExecutionReceipt[] = []
    const emittedWorkspaceEvents: WorkspaceEvent[] = []
    const emittedRunEvents: ResearchRunEventRecord[] = []

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const orphanedRows = this.db
        .prepare(
          `SELECT a.*
           FROM research_exec_authorizations a
           WHERE a.workspace_id = ?
             AND a.status = 'consumed'
             AND NOT EXISTS (
               SELECT 1 FROM research_exec_receipts r
               WHERE r.authorization_id = a.authorization_id
             )
           ORDER BY a.consumed_at ASC, a.authorization_id ASC`,
        )
        .all(this.workspaceId) as Array<
        NonNullable<ReturnType<WorkspaceStore["selectExecAuthorizationRow"]>>
      >

      for (const row of orphanedRows) {
        const executionId =
          row.consumed_by_job_id ||
          `execrun-recovered-${randomUUID().replaceAll("-", "").slice(0, 12)}`
        const executedBy = row.consumed_by || row.requested_by || "system"
        let sandboxKind = "isolated-python"
        try {
          const st = ExecExecutorStatusSchema.parse(
            JSON.parse(row.executor_status_json),
          )
          if (st.sandboxKind) {
            sandboxKind = st.sandboxKind
          }
        } catch {
          // keep fallback
        }

        const summary = {
          outcome: "interrupted",
          reason: "SERVICE_INTERRUPTED",
          bindingDigestSha256: row.binding_digest_sha256,
          codeSha256: row.code_sha256,
          lockfileSha256: row.lockfile_sha256,
          tempCleanedUp: true,
        }
        const errMsg =
          "Isolated Python research execution was interrupted by Core service restart before completion; temporary outputs were reclaimed and no medical artifacts were published."

        this.db
          .prepare(
            `INSERT INTO research_exec_receipts (
              execution_id, authorization_id, workspace_id, project_id, run_id,
              binding_digest_sha256, executed_by, sandbox_kind, status, exit_code,
              duration_ms, output_digest_sha256, output_byte_length,
              summary_json, output_artifacts_json, error_code, error_message, executed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'failed', -1, 0, NULL, 0, ?, '[]', 'WORKER_FAILED', ?, ?)`,
          )
          .run(
            executionId,
            row.authorization_id,
            this.workspaceId,
            row.project_id,
            row.run_id,
            row.binding_digest_sha256,
            executedBy,
            sandboxKind,
            JSON.stringify(summary),
            errMsg,
            now,
          )

        this.db
          .prepare(
            `UPDATE research_exec_authorizations
             SET updated_at = ?
             WHERE authorization_id = ? AND workspace_id = ?`,
          )
          .run(now, row.authorization_id, this.workspaceId)

        const parsedScope = ExecInputScopeSchema.parse(
          JSON.parse(row.input_scope_json),
        )
        const inputArtifactRefs: ArtifactRef[] = parsedScope.inputRevisions.map(
          (r) => ({ id: r.id, revision: r.revision }),
        )

        const runEvt = this.appendExecRunEventInTx({
          projectId: row.project_id,
          runId: row.run_id,
          operationId: "exec.run",
          stepId: `step-exec-interrupted-${executionId}`.slice(0, 128),
          stepStatus: "failed",
          actorId: executedBy,
          params: {
            execAuthId: row.authorization_id,
            executionId,
            bindingDigestSha256: row.binding_digest_sha256,
            codeSha256: row.code_sha256,
            lockfileSha256: row.lockfile_sha256,
            writeIntent: row.write_intent,
            sandboxKind,
            outcome: "interrupted",
            reason: "SERVICE_INTERRUPTED",
            approvedHeadMutated: false,
          },
          inputs: inputArtifactRefs,
          outputs: [],
          receiptOperationId: null,
          durationMs: 0,
          errorCode: "WORKER_FAILED",
          errorMessage: errMsg,
          workspaceEventType: "exec.execution.interrupted",
          workspaceEventPayload: {
            execAuthId: row.authorization_id,
            executionId,
            status: "failed",
            outcome: "interrupted",
            reason: "SERVICE_INTERRUPTED",
          },
          now,
        })

        if (runEvt?.workspaceEvent) {
          emittedWorkspaceEvents.push(runEvt.workspaceEvent)
        }
        if (runEvt?.runEvent) {
          emittedRunEvents.push(runEvt.runEvent)
        }

        const hydrated = this.selectExecReceiptRow(row.authorization_id)
        if (hydrated) {
          recovered.push(this.hydrateExecReceiptRow(hydrated))
        }
      }

      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      throw err
    }

    // Sweep any orphaned `staging/exec-*` directories left behind by unclean crash/restart
    if (existsSync(this.paths.stagingRootDir)) {
      for (const entry of readdirSync(this.paths.stagingRootDir)) {
        if (entry.startsWith("exec-")) {
          forceRemoveTreeSync(join(this.paths.stagingRootDir, entry))
        }
      }
    }

    for (const ev of emittedWorkspaceEvents) {
      this.emitEventToListeners(ev)
    }
    for (const runEv of emittedRunEvents) {
      this.emitRunEventToListeners(runEv)
    }

    return recovered
  }

  verifyStartupRecovery(options?: {
    staleLockReclaimed?: boolean
    previousOwnerPid?: number | null
    previousServiceId?: string | null
  }): ServiceRecoverySummary {
    this.assertOpen()
    // Reconcile any in-flight jobs & research executions left behind by an unclean process exit BEFORE verifying staging/assets
    this.recoverInterruptedJobs()
    this.recoverInterruptedExecutions()
    const report = this.verifyWorkspace()
    const issues: StoreVerifyIssue[] = [...report.issues]
    const succeededReceipts = this.listOperationReceipts({ status: "succeeded" })

    const failedAssetIds = new Set<string>()
    for (const issue of report.issues) {
      if (issue.severity === "error" && issue.assetId) {
        failedAssetIds.add(issue.assetId)
      }
    }

    let verifiedReceiptCount = 0
    let receiptErrors = 0
    for (const receipt of succeededReceipts) {
      if (!receipt.artifactRef) {
        verifiedReceiptCount += 1
        continue
      }
      const revision = this.getRevision(receipt.artifactRef)
      if (!revision) {
        receiptErrors += 1
        issues.push({
          code: "MISSING_ASSET",
          severity: "error",
          message: `Committed receipt ${receipt.operationId} references missing revision ${receipt.artifactRef.id}@${receipt.artifactRef.revision}.`,
        })
        continue
      }
      const hasCorruptAsset = revision.assets.some((a) =>
        failedAssetIds.has(a.assetId),
      )
      if (hasCorruptAsset) {
        receiptErrors += 1
        continue
      }
      verifiedReceiptCount += 1
    }

    const ok = report.ok && receiptErrors === 0
    return ServiceRecoverySummarySchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      status: ok ? "ok" : "failed",
      staleLockReclaimed: options?.staleLockReclaimed ?? false,
      previousOwnerPid: options?.previousOwnerPid ?? null,
      previousServiceId: options?.previousServiceId ?? null,
      verifiedReceiptCount,
      verifiedAssetCount: report.verifiedAssetCount,
      missingAssetCount: report.missingAssetCount,
      corruptAssetCount: report.corruptAssetCount,
      staleStagingCount: report.staleStagingCount,
      orphanAssetCount: report.orphanAssetCount,
      verifiedAt: report.checkedAt,
      issues,
    })
  }

  // --- Drafts & Atomic Draft Revision Commits (MS-20 / Plan §5.5 & §7.2) ---

  private draftProvenanceMetaKey(draftId: string): string {
    return `draft.provenance.${draftId}`
  }

  private hydrateDraftRow(row: RawDraftRow): DraftRecord {
    const prov = this.getWorkspaceMetaJson<StoredDraftProvenanceBlob>(
      this.draftProvenanceMetaKey(row.draft_id),
    )
    return DraftRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      draftId: row.draft_id,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      artifactId: row.artifact_id,
      base: { id: row.artifact_id, revision: row.base_revision },
      baseApproved:
        row.base_approved_revision !== null
          ? { id: row.artifact_id, revision: row.base_approved_revision }
          : null,
      head: { id: row.artifact_id, revision: row.head_revision },
      authorId: row.author_id,
      status: DraftStatusSchema.parse(row.status),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(prov
        ? {
            adoptedFromReviewId: prov.adoptedFromReviewId,
            adoptedFromCandidate: prov.adoptedFromCandidate,
            ...(prov.adoptedSegmentIds !== undefined
              ? { adoptedSegmentIds: prov.adoptedSegmentIds }
              : {}),
            ...(prov.adoptionNote !== undefined
              ? { adoptionNote: prov.adoptionNote }
              : {}),
          }
        : {}),
      ...(row.comment_grant_id ? { commentGrantId: row.comment_grant_id } : {}),
      ...(row.comment_id ? { commentId: row.comment_id } : {}),
    })
  }

  private getDraftSelectColumns(): string {
    return this.schemaUserVersion >= 5
      ? `draft_id, workspace_id, project_id, artifact_id,
         base_revision, base_approved_revision, head_revision,
         author_id, status, created_at, updated_at,
         comment_grant_id, comment_id`
      : `draft_id, workspace_id, project_id, artifact_id,
         base_revision, base_approved_revision, head_revision,
         author_id, status, created_at, updated_at`
  }

  private selectDraftRow(draftId: string): RawDraftRow | undefined {
    return this.db
      .prepare(
        `SELECT ${this.getDraftSelectColumns()}
         FROM drafts
         WHERE draft_id = ? AND workspace_id = ?`,
      )
      .get(draftId, this.workspaceId) as RawDraftRow | undefined
  }

  getDraft(draftId: string): DraftRecord | null {
    this.assertOpen()
    const safeId = assertSafeSegment(draftId, "draftId")
    const row = this.selectDraftRow(safeId)
    return row ? this.hydrateDraftRow(row) : null
  }

  listDrafts(filter?: {
    projectId?: string
    artifactId?: string
    status?: DraftStatus
  }): DraftRecord[] {
    this.assertOpen()
    const clauses: string[] = ["workspace_id = ?"]
    const params: string[] = [this.workspaceId]
    if (filter?.projectId) {
      clauses.push("project_id = ?")
      params.push(assertSafeSegment(filter.projectId, "projectId"))
    }
    if (filter?.artifactId) {
      clauses.push("artifact_id = ?")
      params.push(assertSafeSegment(filter.artifactId, "artifactId"))
    }
    if (filter?.status) {
      clauses.push("status = ?")
      params.push(DraftStatusSchema.parse(filter.status))
    }
    const rows = this.db
      .prepare(
        `SELECT ${this.getDraftSelectColumns()}
         FROM drafts
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at ASC, draft_id ASC`,
      )
      .all(...params) as unknown as RawDraftRow[]
    return rows.map((row) => this.hydrateDraftRow(row))
  }

  listDraftReceipts(projectId: string, draftId: string): OperationReceipt[] {
    this.assertOpen()
    const safeProject = assertSafeSegment(projectId, "projectId")
    const safeDraft = assertSafeSegment(draftId, "draftId")
    const rows = this.db
      .prepare(
        `SELECT operation_id, workspace_id, project_id, actor_id, operation_name, operation_version,
                idempotency_key, input_hash, status, artifact_id, artifact_revision,
                result_json, error_json, created_at, completed_at
         FROM operations
         WHERE workspace_id = ?
           AND project_id = ?
           AND operation_name IN (
             'draft.create',
             'annotation.applyStroke',
             'annotation.applyContour',
             'segmentation.applyPatch',
             'segmentation.morphology',
             'segmentation.filterIslands',
             'segmentation.interpolate',
             'segmentation.regionGrow',
             'draft.submitReview',
             'review.adoptToDraft'
           )
         ORDER BY created_at ASC, operation_id ASC`,
      )
      .all(this.workspaceId, safeProject) as unknown as RawOperationRow[]

    const matched: OperationReceipt[] = []
    for (const row of rows) {
      const receipt = this.rowToOperationReceipt(row, false)
      const res = receipt.result as
        | { draftId?: unknown; draft?: { draftId?: unknown } }
        | null
      if (
        res &&
        (res.draftId === safeDraft || res.draft?.draftId === safeDraft)
      ) {
        matched.push(receipt)
      }
    }
    return matched
  }

  createDraft(input: CreateDraftInput): CreateDraftResult {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const base = ArtifactRefSchema.parse(input.base)
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
      )
    }
    const requestedDraftId = input.draftId
      ? assertSafeSegment(input.draftId, "draftId")
      : `draft-${randomUUID().replaceAll("-", "").slice(0, 14)}`
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "draft.create",
        idempotencyKey,
      })
      if (existingReceipt) {
        this.db.exec("ROLLBACK;")
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "draft.create" was already used with different input parameters.`,
            {
              details: {
                operationId: "draft.create",
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const receipt = this.rowToOperationReceipt(existingReceipt, true)
        const storedOutput = (receipt.result ?? {}) as Record<string, unknown>
        const storedDraftId =
          typeof (storedOutput.draft as { draftId?: unknown } | undefined)
            ?.draftId === "string"
            ? (storedOutput.draft as { draftId: string }).draftId
            : requestedDraftId
        const draftRow = this.selectDraftRow(storedDraftId)
        if (!draftRow) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Draft "${storedDraftId}" referenced by stored receipt does not exist.`,
          )
        }
        return {
          draft: this.hydrateDraftRow(draftRow),
          output: storedOutput,
          receipt,
          replayed: true,
        }
      }

      const baseRevRow = this.db
        .prepare(
          `SELECT artifact_id, revision, project_id, kind
           FROM revisions
           WHERE artifact_id = ? AND revision = ? AND workspace_id = ?`,
        )
        .get(base.id, base.revision, this.workspaceId) as
        | {
            artifact_id: string
            revision: number
            project_id: string
            kind: string
          }
        | undefined

      if (!baseRevRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Base segmentation revision ${base.id}@${base.revision} does not exist.`,
          { details: { artifactId: base.id, revision: base.revision } },
        )
      }
      if (baseRevRow.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Base segmentation ${base.id}@${base.revision} does not belong to project "${projectId}".`,
          {
            details: {
              projectId,
              artifactId: base.id,
              revision: base.revision,
            },
          },
        )
      }
      if (baseRevRow.kind !== "segmentation") {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Draft base ${base.id}@${base.revision} has kind "${baseRevRow.kind}", expected "segmentation".`,
          {
            details: {
              artifactId: base.id,
              revision: base.revision,
              actualKind: baseRevRow.kind,
            },
          },
        )
      }

      const existingDraft = this.selectDraftRow(requestedDraftId)
      if (existingDraft) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Draft "${requestedDraftId}" already exists.`,
          { details: { draftId: requestedDraftId } },
        )
      }

      let provenanceBlob: StoredDraftProvenanceBlob | null = null
      if (input.adoptedFromReviewId !== undefined) {
        const adoptedReviewId = assertSafeSegment(
          input.adoptedFromReviewId,
          "adoptedFromReviewId",
        )
        const sourceReviewRow = this.selectReviewRequestRow(adoptedReviewId)
        if (!sourceReviewRow) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Adopted source review request "${adoptedReviewId}" does not exist.`,
            { details: { reviewId: adoptedReviewId } },
          )
        }
        if (sourceReviewRow.project_id !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Adopted source review request "${adoptedReviewId}" does not belong to project "${projectId}".`,
            { details: { reviewId: adoptedReviewId, projectId } },
          )
        }
        if (sourceReviewRow.artifact_id !== base.id) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            `Adopted source review "${adoptedReviewId}" targets artifact "${sourceReviewRow.artifact_id}", not "${base.id}".`,
            {
              details: {
                reviewId: adoptedReviewId,
                sourceArtifactId: sourceReviewRow.artifact_id,
                baseArtifactId: base.id,
              },
            },
          )
        }
        const sourceReview = this.hydrateReviewRequestRow(sourceReviewRow)
        let validatedAdoptedSegments: string[] | undefined
        if (
          input.adoptedSegmentIds !== undefined &&
          input.adoptedSegmentIds.length > 0
        ) {
          const validIds = new Set(
            sourceReview.perSegmentDiffs.map((s) => s.segmentId),
          )
          validatedAdoptedSegments = input.adoptedSegmentIds.map((segId) => {
            const safeSegId = assertSafeSegment(segId, "adoptedSegmentIds")
            if (!validIds.has(safeSegId)) {
              throw new CoreStoreError(
                "INVALID_ARGUMENT",
                `Segment "${safeSegId}" does not exist in source review "${adoptedReviewId}".`,
                { details: { reviewId: adoptedReviewId, segmentId: safeSegId } },
              )
            }
            return safeSegId
          })
        }
        provenanceBlob = {
          adoptedFromReviewId: adoptedReviewId,
          adoptedFromCandidate: sourceReview.candidate,
          ...(validatedAdoptedSegments !== undefined
            ? { adoptedSegmentIds: validatedAdoptedSegments }
            : {}),
          ...(input.adoptionNote !== undefined
            ? { adoptionNote: input.adoptionNote }
            : {}),
        }
      }

      const approvedRow = this.db
        .prepare(
          "SELECT approved_revision FROM approved_heads WHERE artifact_id = ?",
        )
        .get(base.id) as { approved_revision: number } | undefined
      const baseApprovedRevision = approvedRow?.approved_revision ?? null

      if (this.schemaUserVersion >= 5) {
        this.db
          .prepare(
            `INSERT INTO drafts (
              draft_id, workspace_id, project_id, artifact_id,
              base_revision, base_approved_revision, head_revision,
              author_id, status, created_at, updated_at,
              comment_grant_id, comment_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
          )
          .run(
            requestedDraftId,
            this.workspaceId,
            projectId,
            base.id,
            base.revision,
            baseApprovedRevision,
            base.revision,
            actorId,
            now,
            now,
            input.commentGrantId ?? null,
            input.commentId ?? null,
          )
      } else {
        this.db
          .prepare(
            `INSERT INTO drafts (
              draft_id, workspace_id, project_id, artifact_id,
              base_revision, base_approved_revision, head_revision,
              author_id, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
          )
          .run(
            requestedDraftId,
            this.workspaceId,
            projectId,
            base.id,
            base.revision,
            baseApprovedRevision,
            base.revision,
            actorId,
            now,
            now,
          )
      }

      if (provenanceBlob) {
        this.db
          .prepare(
            `INSERT INTO workspace_meta (key, value)
             VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          )
          .run(
            this.draftProvenanceMetaKey(requestedDraftId),
            JSON.stringify(provenanceBlob),
          )
      }

      const draft = DraftRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        draftId: requestedDraftId,
        workspaceId: this.workspaceId,
        projectId,
        artifactId: base.id,
        base,
        baseApproved:
          baseApprovedRevision !== null
            ? { id: base.id, revision: baseApprovedRevision }
            : null,
        head: base,
        authorId: actorId,
        status: "open",
        createdAt: now,
        updatedAt: now,
        ...(provenanceBlob
          ? {
              adoptedFromReviewId: provenanceBlob.adoptedFromReviewId,
              adoptedFromCandidate: provenanceBlob.adoptedFromCandidate,
              ...(provenanceBlob.adoptedSegmentIds !== undefined
                ? { adoptedSegmentIds: provenanceBlob.adoptedSegmentIds }
                : {}),
              ...(provenanceBlob.adoptionNote !== undefined
                ? { adoptionNote: provenanceBlob.adoptionNote }
                : {}),
            }
          : {}),
        ...(input.commentGrantId ? { commentGrantId: input.commentGrantId } : {}),
        ...(input.commentId ? { commentId: input.commentId } : {}),
      })

      const output: Record<string, unknown> = {
        schemaVersion: SCHEMA_VERSION,
        workspaceId: this.workspaceId,
        projectId,
        draft,
        base: draft.base,
        baseApproved: draft.baseApproved,
        head: draft.head,
        authorId: actorId,
      }

      this.insertOperationRowInTx({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "draft.create",
        operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        artifactId: base.id,
        artifactRevision: base.revision,
        resultJson: JSON.stringify(output),
        createdAt: now,
        completedAt: now,
      })

      const eventPayload = {
        draftId: draft.draftId,
        base: draft.base,
        baseApproved: draft.baseApproved,
        head: draft.head,
      }
      const eventRes = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          "draft.created",
          operationId,
          base.id,
          base.revision,
          actorId,
          JSON.stringify(eventPayload),
          now,
        )

      this.db.exec("COMMIT;")

      emittedEvent = WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: Number(eventRes.lastInsertRowid),
        workspaceId: this.workspaceId,
        projectId,
        eventType: "draft.created",
        operationId,
        artifactRef: base,
        actorId,
        payload: eventPayload,
        createdAt: now,
      })

      const receipt = OperationReceiptSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        operationId,
        operationName: "draft.create",
        operationVersion,
        workspaceId: this.workspaceId,
        projectId,
        actorId,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: base,
        result: output,
        error: null,
        replayed: false,
        createdAt: now,
        completedAt: now,
      })

      if (emittedEvent) {
        this.emitEventToListeners(emittedEvent)
      }
      return { draft, output, receipt, replayed: false }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to create draft in SQLite transaction.",
        { cause: err },
      )
    }
  }

  commitDraftRevision(
    input: CommitDraftRevisionInput,
  ): CommitDraftRevisionResult {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const draftId = assertSafeSegment(input.draftId, "draftId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const expectedHead = ArtifactRefSchema.parse(input.expectedHead)
    const idempotencyKey = input.idempotencyKey.trim()
    const stageDir = stagingDirPath(this.paths.rootDir, input.stagingOpId)

    const createdPhysicalFiles: Array<{ sha256: string; path: string }> = []
    const cleanupUnreferencedCreatedFiles = (): void => {
      for (const created of createdPhysicalFiles) {
        if (!existsSync(created.path)) continue
        try {
          const refRow = this.db
            .prepare("SELECT asset_id FROM assets WHERE sha256 = ?")
            .get(created.sha256)
          if (!refRow) {
            unlinkSync(created.path)
            pruneEmptyParentShardDirs(this.paths.assetsRootDir, created.path)
          }
        } catch {
          // best-effort cleanup
        }
      }
    }

    const stagedByKey = new Map<
      string,
      {
        key: string
        asset: AssetRef
        role: string
      }
    >()

    try {
      const seenSha = new Set<string>()
      for (let i = 0; i < input.stagedFiles.length; i += 1) {
        const fileSpec = input.stagedFiles[i]
        const expectedSha256 = normalizeSha256(
          fileSpec.expectedSha256,
          "expectedSha256",
        )
        const mediaType = validateMediaType(fileSpec.mediaType)
        const role = assertSafeSegment(fileSpec.role, "assetRole")

        if (!existsSync(fileSpec.sourcePath)) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Staged draft asset "${fileSpec.key}" is missing.`,
            { details: { draftId, fileKey: fileSpec.key } },
          )
        }

        const verified = hashFileStreamingSync(fileSpec.sourcePath)
        if (
          verified.byteLength !== fileSpec.expectedByteLength ||
          verified.sha256 !== expectedSha256
        ) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Staged draft asset "${fileSpec.key}" failed byte-length or SHA-256 verification.`,
            {
              details: {
                draftId,
                fileKey: fileSpec.key,
                expectedSha256,
                actualSha256: verified.sha256,
                expectedByteLength: fileSpec.expectedByteLength,
                actualByteLength: verified.byteLength,
              },
            },
          )
        }

        const targetAssetPath = assetDiskPath(this.paths.rootDir, verified.sha256)
        const targetParentDir = resolveContainedPath(
          this.paths.rootDir,
          "assets",
          "sha256",
          verified.sha256.slice(0, 2),
          verified.sha256.slice(2, 4),
        )
        mkdirSync(targetParentDir, { recursive: true })

        if (existsSync(targetAssetPath)) {
          if (!seenSha.has(verified.sha256)) {
            const existing = hashFileStreamingSync(targetAssetPath)
            if (
              existing.byteLength !== verified.byteLength ||
              existing.sha256 !== verified.sha256
            ) {
              throw new CoreStoreError(
                "CORRUPT_ASSET",
                "Existing content-addressed asset on disk failed integrity verification.",
                {
                  details: {
                    expectedSha256: verified.sha256,
                    actualSha256: existing.sha256,
                  },
                },
              )
            }
          }
          if (fileSpec.moveSource && existsSync(fileSpec.sourcePath)) {
            unlinkSync(fileSpec.sourcePath)
          }
        } else {
          if (fileSpec.moveSource) {
            renameSync(fileSpec.sourcePath, targetAssetPath)
          } else {
            streamCopyAndHashSync(fileSpec.sourcePath, targetAssetPath)
          }
          createdPhysicalFiles.push({
            sha256: verified.sha256,
            path: targetAssetPath,
          })
        }

        seenSha.add(verified.sha256)
        stagedByKey.set(fileSpec.key, {
          key: fileSpec.key,
          role,
          asset: AssetRefSchema.parse({
            assetId: assetIdFromSha256(verified.sha256),
            sha256: verified.sha256,
            mediaType,
            byteLength: verified.byteLength,
          }),
        })
      }
    } catch (err) {
      tryRemoveDir(stageDir)
      cleanupUnreferencedCreatedFiles()
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to stage draft stroke assets into immutable storage.",
        { cause: err },
      )
    }

    const committedAt = this.nowFn()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    let emittedEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: input.operationName,
        idempotencyKey,
      })
      if (existingReceipt) {
        this.db.exec("ROLLBACK;")
        tryRemoveDir(stageDir)
        cleanupUnreferencedCreatedFiles()
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "${input.operationName}" was already used with different input parameters.`,
            {
              details: {
                operationId: input.operationName,
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const receipt = this.rowToOperationReceipt(existingReceipt, true)
        const draftRow = this.selectDraftRow(draftId)
        const rev = receipt.artifactRef
          ? this.getRevision(receipt.artifactRef)
          : null
        if (!draftRow || !rev) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            "Draft or revision referenced by stored stroke receipt could not be found.",
          )
        }
        return {
          draft: this.hydrateDraftRow(draftRow),
          revision: rev,
          output: (receipt.result ?? {}) as Record<string, unknown>,
          receipt,
          replayed: true,
        }
      }

      const draftRow = this.selectDraftRow(draftId)
      if (!draftRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Draft "${draftId}" does not exist.`,
          { details: { draftId } },
        )
      }
      if (draftRow.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Draft "${draftId}" does not belong to project "${projectId}".`,
          { details: { draftId, projectId } },
        )
      }
      if (draftRow.status !== "open") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Draft "${draftId}" is "${draftRow.status}" and cannot accept edits.`,
          {
            details: {
              reason: "DRAFT_NOT_OPEN",
              draftId,
              status: draftRow.status,
            },
          },
        )
      }
      if (
        draftRow.artifact_id !== expectedHead.id ||
        draftRow.head_revision !== expectedHead.revision
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Draft "${draftId}" head is ${draftRow.artifact_id}@${draftRow.head_revision}, expected ${expectedHead.id}@${expectedHead.revision}.`,
          {
            details: {
              reason: "STALE_DRAFT_HEAD",
              draftId,
              artifactId: draftRow.artifact_id,
              expectedRevision: expectedHead.revision,
              currentHeadRevision: draftRow.head_revision,
            },
            suggestions: [
              "Inspect the current draft head via draft.inspect and re-submit against the latest revision, or open a new independent draft.",
            ],
          },
        )
      }

      const artifactRow = this.db
        .prepare(
          "SELECT latest_revision FROM artifacts WHERE artifact_id = ? AND workspace_id = ?",
        )
        .get(draftRow.artifact_id, this.workspaceId) as
        | { latest_revision: number }
        | undefined
      if (!artifactRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Target segmentation artifact "${draftRow.artifact_id}" does not exist.`,
        )
      }

      const nextRevision = artifactRow.latest_revision + 1
      const resultingRevision: ArtifactRef = {
        id: draftRow.artifact_id,
        revision: nextRevision,
      }

      // Upsert newly staged assets into assets table
      const assetsByKey: Record<string, AssetRef> = {}
      const upsertAssetStmt = this.db.prepare(
        `INSERT INTO assets (asset_id, sha256, media_type, byte_length, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(sha256) DO NOTHING`,
      )
      const selectAssetBySha = this.db.prepare(
        "SELECT asset_id, sha256, media_type, byte_length FROM assets WHERE sha256 = ?",
      )

      for (const staged of stagedByKey.values()) {
        upsertAssetStmt.run(
          staged.asset.assetId,
          staged.asset.sha256,
          staged.asset.mediaType,
          staged.asset.byteLength,
          committedAt,
        )
        const existingAsset = selectAssetBySha.get(staged.asset.sha256) as {
          asset_id: string
          sha256: string
          media_type: string
          byte_length: number
        }
        assetsByKey[staged.key] = AssetRefSchema.parse({
          assetId: existingAsset.asset_id,
          sha256: existingAsset.sha256,
          mediaType: existingAsset.media_type,
          byteLength: existingAsset.byte_length,
        })
      }

      const provenance = ProvenanceSchema.parse({
        operationId,
        operationVersion: input.operationVersion,
        engineVersion: CORE_ENGINE_VERSION,
        parametersHash: input.inputHash,
        actorId,
        createdAt: committedAt,
      })

      const restoredFrom = input.restoredFrom
        ? ArtifactRefSchema.parse(input.restoredFrom)
        : null

      let companionAnnotationRef: ArtifactRef | null = null
      const companionAssetKey = input.companionAnnotation?.assetKey
      if (input.companionAnnotation) {
        const annId = input.companionAnnotation.artifactId
          ? assertSafeSegment(
              input.companionAnnotation.artifactId,
              "annotationArtifactId",
            )
          : `ann-${randomUUID().replaceAll("-", "").slice(0, 14)}`
        companionAnnotationRef = { id: annId, revision: 1 }

        this.db
          .prepare(
            "INSERT INTO artifacts (artifact_id, workspace_id, project_id, kind, name, latest_revision, created_at, updated_at) VALUES (?, ?, ?, 'annotation', ?, 1, ?, ?)",
          )
          .run(
            annId,
            this.workspaceId,
            projectId,
            input.companionAnnotation.name,
            committedAt,
            committedAt,
          )

        const annPayload = input.companionAnnotation.buildPayload({
          annotationRef: companionAnnotationRef,
          resultingRevision,
          assetsByKey,
          committedAt,
        })
        const annContentSha = sha256CanonicalJson({
          artifactId: annId,
          revision: 1,
          kind: "annotation",
          payload: annPayload,
        })

        this.db
          .prepare(
            `INSERT INTO revisions (
              artifact_id, revision, workspace_id, project_id, kind, name,
              parent_revision, spatial_json, payload_json, provenance_json,
              content_sha256, created_at
            ) VALUES (?, 1, ?, ?, 'annotation', ?, NULL, ?, ?, ?, ?, ?)`,
          )
          .run(
            annId,
            this.workspaceId,
            projectId,
            input.companionAnnotation.name,
            input.companionAnnotation.spatial
              ? JSON.stringify(input.companionAnnotation.spatial)
              : null,
            JSON.stringify(annPayload),
            JSON.stringify(provenance),
            annContentSha,
            committedAt,
          )

        if (companionAssetKey) {
          const annStaged = stagedByKey.get(companionAssetKey)
          const annAsset = assetsByKey[companionAssetKey]
          if (annStaged && annAsset) {
            this.db
              .prepare(
                `INSERT OR IGNORE INTO revision_assets (artifact_id, revision, role, asset_id, media_type)
                 VALUES (?, 1, ?, ?, ?)`,
              )
              .run(annId, annStaged.role, annAsset.assetId, annAsset.mediaType)
          }
        }

        if (input.companionAnnotation.sources) {
          const insertAnnSource = this.db.prepare(
            `INSERT OR IGNORE INTO source_edges (
              artifact_id, revision, source_artifact_id, source_revision, relation
            ) VALUES (?, 1, ?, ?, ?)`,
          )
          for (const src of input.companionAnnotation.sources) {
            insertAnnSource.run(annId, src.ref.id, src.ref.revision, src.relation)
          }
        }
      }

      const built = input.buildRevisionPayloadAndOutput({
        resultingRevision,
        assetsByKey,
        committedAt,
        companionAnnotationRef,
      })

      const contentSha256 = sha256CanonicalJson({
        artifactId: draftRow.artifact_id,
        revision: nextRevision,
        parentRevision: expectedHead.revision,
        ...(restoredFrom ? { restoredFrom } : {}),
        payload: built.payload,
      })

      this.db
        .prepare(
          `INSERT INTO revisions (
            artifact_id, revision, workspace_id, project_id, kind, name,
            parent_revision, restored_from_artifact_id, restored_from_revision,
            spatial_json, payload_json, provenance_json,
            content_sha256, created_at
          ) VALUES (?, ?, ?, ?, 'segmentation', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          draftRow.artifact_id,
          nextRevision,
          this.workspaceId,
          projectId,
          input.artifactName,
          expectedHead.revision,
          restoredFrom ? restoredFrom.id : null,
          restoredFrom ? restoredFrom.revision : null,
          input.spatial ? JSON.stringify(input.spatial) : null,
          JSON.stringify(built.payload),
          JSON.stringify(provenance),
          contentSha256,
          committedAt,
        )

      this.db
        .prepare(
          "UPDATE artifacts SET latest_revision = ?, updated_at = ? WHERE artifact_id = ?",
        )
        .run(nextRevision, committedAt, draftRow.artifact_id)

      const insertRevAsset = this.db.prepare(
        `INSERT OR IGNORE INTO revision_assets (artifact_id, revision, role, asset_id, media_type)
         VALUES (?, ?, ?, ?, ?)`,
      )
      for (const inherited of input.inheritedAssetBindings) {
        insertRevAsset.run(
          draftRow.artifact_id,
          nextRevision,
          inherited.role,
          inherited.assetId,
          inherited.mediaType,
        )
      }
      for (const staged of stagedByKey.values()) {
        if (companionAssetKey && staged.key === companionAssetKey) {
          continue
        }
        const canonical = assetsByKey[staged.key]
        insertRevAsset.run(
          draftRow.artifact_id,
          nextRevision,
          staged.role,
          canonical.assetId,
          canonical.mediaType,
        )
      }

      const insertSourceEdge = this.db.prepare(
        `INSERT OR IGNORE INTO source_edges (
          artifact_id, revision, source_artifact_id, source_revision, relation
        ) VALUES (?, ?, ?, ?, ?)`,
      )
      for (const src of input.sources) {
        insertSourceEdge.run(
          draftRow.artifact_id,
          nextRevision,
          src.ref.id,
          src.ref.revision,
          src.relation,
        )
      }
      if (companionAnnotationRef) {
        insertSourceEdge.run(
          draftRow.artifact_id,
          nextRevision,
          companionAnnotationRef.id,
          companionAnnotationRef.revision,
          input.companionAnnotation?.relation ?? "derived-from-annotation",
        )
      }

      this.db
        .prepare(
          "UPDATE drafts SET head_revision = ?, updated_at = ? WHERE draft_id = ?",
        )
        .run(nextRevision, committedAt, draftId)

      this.insertOperationRowInTx({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: input.operationName,
        operationVersion: input.operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        artifactId: draftRow.artifact_id,
        artifactRevision: nextRevision,
        resultJson: JSON.stringify(built.output),
        createdAt: committedAt,
        completedAt: committedAt,
      })

      const eventType = input.eventType ?? "draft.stroke.applied"
      const eventRes = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          eventType,
          operationId,
          draftRow.artifact_id,
          nextRevision,
          actorId,
          JSON.stringify(built.eventPayload),
          committedAt,
        )

      this.db.exec("COMMIT;")

      emittedEvent = WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: Number(eventRes.lastInsertRowid),
        workspaceId: this.workspaceId,
        projectId,
        eventType,
        operationId,
        artifactRef: resultingRevision,
        actorId,
        payload: built.eventPayload,
        createdAt: committedAt,
      })

      const updatedDraft = this.hydrateDraftRow({
        ...draftRow,
        head_revision: nextRevision,
        updated_at: committedAt,
      })
      const revision = this.getRevision(resultingRevision)!
      const receipt = OperationReceiptSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        operationId,
        operationName: input.operationName,
        operationVersion: input.operationVersion,
        workspaceId: this.workspaceId,
        projectId,
        actorId,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: resultingRevision,
        result: built.output,
        error: null,
        replayed: false,
        createdAt: committedAt,
        completedAt: committedAt,
      })

      tryRemoveDir(stageDir)
      if (emittedEvent) {
        this.emitEventToListeners(emittedEvent)
      }
      return {
        draft: updatedDraft,
        revision,
        output: built.output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      tryRemoveDir(stageDir)
      cleanupUnreferencedCreatedFiles()
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to commit draft revision in SQLite transaction.",
        { cause: err },
      )
    }
  }

  recordDraftNoOpReceipt(
    input: RecordDraftNoOpReceiptInput,
  ): RecordDraftNoOpReceiptResult {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const draftId = assertSafeSegment(input.draftId, "draftId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const expectedHead = ArtifactRefSchema.parse(input.expectedHead)
    const idempotencyKey = input.idempotencyKey.trim()
    const committedAt = this.nowFn()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    let emittedEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: input.operationName,
        idempotencyKey,
      })
      if (existingReceipt) {
        this.db.exec("ROLLBACK;")
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "${input.operationName}" was already used with different input parameters.`,
            {
              details: {
                operationId: input.operationName,
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const receipt = this.rowToOperationReceipt(existingReceipt, true)
        const draftRow = this.selectDraftRow(draftId)
        if (!draftRow) {
          throw new CoreStoreError("RESOURCE_NOT_FOUND", `Draft "${draftId}" does not exist.`)
        }
        return {
          draft: this.hydrateDraftRow(draftRow),
          output: (receipt.result ?? {}) as Record<string, unknown>,
          receipt,
          replayed: true,
        }
      }

      const draftRow = this.selectDraftRow(draftId)
      if (!draftRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Draft "${draftId}" does not exist.`,
          { details: { draftId } },
        )
      }
      if (draftRow.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Draft "${draftId}" does not belong to project "${projectId}".`,
          { details: { draftId, projectId } },
        )
      }
      if (draftRow.status !== "open") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Draft "${draftId}" is "${draftRow.status}" and cannot accept edits.`,
          { details: { reason: "DRAFT_NOT_OPEN", draftId, status: draftRow.status } },
        )
      }
      if (
        draftRow.artifact_id !== expectedHead.id ||
        draftRow.head_revision !== expectedHead.revision
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Draft "${draftId}" head is ${draftRow.artifact_id}@${draftRow.head_revision}, expected ${expectedHead.id}@${expectedHead.revision}.`,
          {
            details: {
              reason: "STALE_DRAFT_HEAD",
              draftId,
              artifactId: draftRow.artifact_id,
              expectedRevision: expectedHead.revision,
              currentHeadRevision: draftRow.head_revision,
            },
          },
        )
      }

      const built = input.buildOutput(committedAt)
      const noopEventType = input.eventType ?? "draft.stroke.noop"

      this.insertOperationRowInTx({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: input.operationName,
        operationVersion: input.operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        artifactId: expectedHead.id,
        artifactRevision: expectedHead.revision,
        resultJson: JSON.stringify(built.output),
        createdAt: committedAt,
        completedAt: committedAt,
      })

      const eventRes = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          noopEventType,
          operationId,
          expectedHead.id,
          expectedHead.revision,
          actorId,
          JSON.stringify(built.eventPayload),
          committedAt,
        )

      this.db.exec("COMMIT;")

      emittedEvent = WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: Number(eventRes.lastInsertRowid),
        workspaceId: this.workspaceId,
        projectId,
        eventType: noopEventType,
        operationId,
        artifactRef: expectedHead,
        actorId,
        payload: built.eventPayload,
        createdAt: committedAt,
      })

      const receipt = OperationReceiptSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        operationId,
        operationName: input.operationName,
        operationVersion: input.operationVersion,
        workspaceId: this.workspaceId,
        projectId,
        actorId,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: expectedHead,
        result: built.output,
        error: null,
        replayed: false,
        createdAt: committedAt,
        completedAt: committedAt,
      })

      if (emittedEvent) {
        this.emitEventToListeners(emittedEvent)
      }
      return {
        draft: this.hydrateDraftRow(draftRow),
        output: built.output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to record no-op draft stroke receipt.",
        { cause: err },
      )
    }
  }

  getWorkspaceMetaJson<T = unknown>(key: string): T | null {
    this.assertOpen()
    const row = this.db
      .prepare("SELECT value FROM workspace_meta WHERE key = ?")
      .get(key) as { value: string } | undefined
    if (!row) return null
    try {
      return JSON.parse(row.value) as T
    } catch {
      return null
    }
  }

  setWorkspaceMetaJson(key: string, value: unknown): void {
    this.assertOpen()
    const serialized = JSON.stringify(value)
    this.db
      .prepare(
        `INSERT INTO workspace_meta (key, value)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, serialized)
  }

  findActiveJobIdByOperationInput(
    projectId: string,
    operationName: string,
    field: string,
    expectedValue: string,
  ): string | null {
    this.assertOpen()
    const rows = this.db
      .prepare(
        `SELECT job_id, input_json
         FROM jobs
         WHERE workspace_id = ?
           AND project_id = ?
           AND operation_name = ?
           AND status IN ('queued', 'running', 'validating', 'cancelling')
         ORDER BY created_at ASC`,
      )
      .all(this.workspaceId, projectId, operationName) as Array<{
      job_id: string
      input_json: string | null
    }>
    for (const row of rows) {
      if (!row.input_json) continue
      try {
        const parsed = JSON.parse(row.input_json) as Record<string, unknown>
        if (parsed[field] === expectedValue) {
          return row.job_id
        }
      } catch {
        // ignore malformed json
      }
    }
    return null
  }

  listActiveJobIdsForDraft(projectId: string, draftId: string): string[] {
    this.assertOpen()
    const safeProject = assertSafeSegment(projectId, "projectId")
    const safeDraft = assertSafeSegment(draftId, "draftId")
    const rows = this.db
      .prepare(
        `SELECT job_id, input_json
         FROM jobs
         WHERE workspace_id = ?
           AND project_id = ?
           AND status IN ('queued', 'running', 'validating', 'cancelling')
         ORDER BY created_at ASC, job_id ASC`,
      )
      .all(this.workspaceId, safeProject) as Array<{
      job_id: string
      input_json: string | null
    }>
    const matched: string[] = []
    for (const row of rows) {
      if (!row.input_json) continue
      try {
        const parsed = JSON.parse(row.input_json) as {
          draftId?: unknown
          input?: { draftId?: unknown }
        }
        if (
          parsed.draftId === safeDraft ||
          parsed.input?.draftId === safeDraft
        ) {
          matched.push(row.job_id)
        }
      } catch {
        // ignore malformed input_json
      }
    }
    return matched
  }

  listActiveJobIdsForArtifact(projectId: string, artifactId: string): string[] {
    this.assertOpen()
    const safeProject = assertSafeSegment(projectId, "projectId")
    const safeArtifact = assertSafeSegment(artifactId, "artifactId")
    const draftIds = new Set(
      this.listDrafts({ projectId: safeProject, artifactId: safeArtifact }).map(
        (d) => d.draftId,
      ),
    )
    const rows = this.db
      .prepare(
        `SELECT job_id, input_json
         FROM jobs
         WHERE workspace_id = ?
           AND project_id = ?
           AND status IN ('queued', 'running', 'validating', 'cancelling')
         ORDER BY created_at ASC, job_id ASC`,
      )
      .all(this.workspaceId, safeProject) as Array<{
      job_id: string
      input_json: string | null
    }>
    const matched: string[] = []
    for (const row of rows) {
      if (!row.input_json) continue
      try {
        const parsed = JSON.parse(row.input_json) as {
          draftId?: unknown
          artifactId?: unknown
          targetArtifactId?: unknown
          segmentation?: { id?: unknown }
          candidate?: { id?: unknown }
          input?: {
            draftId?: unknown
            artifactId?: unknown
            segmentation?: { id?: unknown }
          }
        }
        const nestedDraftId =
          typeof parsed.draftId === "string"
            ? parsed.draftId
            : typeof parsed.input?.draftId === "string"
              ? parsed.input.draftId
              : null
        if (
          (nestedDraftId !== null && draftIds.has(nestedDraftId)) ||
          parsed.artifactId === safeArtifact ||
          parsed.targetArtifactId === safeArtifact ||
          parsed.segmentation?.id === safeArtifact ||
          parsed.candidate?.id === safeArtifact ||
          parsed.input?.artifactId === safeArtifact ||
          parsed.input?.segmentation?.id === safeArtifact
        ) {
          matched.push(row.job_id)
        }
      } catch {
        // ignore malformed input_json
      }
    }
    return matched
  }

  // --- Validation Reports & Review Requests (MS-34 / REV-01.a, Plan §5.5) ---

  private validationMetaKey(validationId: string): string {
    return `review.validation.${validationId}`
  }

  private reviewDetailMetaKey(reviewId: string): string {
    return `review.request_detail.${reviewId}`
  }

  private verificationBundleMetaKey(verificationId: string): string {
    return `obs.verification_bundle.${verificationId}`
  }

  private verificationByBundleIdMetaKey(bundleId: string): string {
    return `obs.verification_by_bundle.${bundleId}`
  }

  private draftVerificationMetaKey(
    draftId: string,
    candidate: ArtifactRef,
  ): string {
    return `obs.draft_verification.${draftId}.${candidate.id}@${candidate.revision}`
  }

  saveVerificationBundle(
    record: StoredVerificationBundleRecord,
  ): StoredVerificationBundleRecord {
    this.assertOpen()
    const parsedEvidence = VerificationEvidenceBundleSchema.parse(record.evidence)
    const safeVerId = assertSafeSegment(record.verificationId, "verificationId")
    const safeProjectId = assertSafeSegment(record.projectId, "projectId")
    const stored: StoredVerificationBundleRecord = {
      workspaceId: this.workspaceId,
      projectId: safeProjectId,
      verificationId: safeVerId,
      ...(record.bundleId
        ? { bundleId: assertSafeSegment(record.bundleId, "bundleId") }
        : {}),
      ...(record.draftId
        ? { draftId: assertSafeSegment(record.draftId, "draftId") }
        : {}),
      evidence: parsedEvidence,
      createdAt: record.createdAt || this.nowFn(),
    }
    this.setWorkspaceMetaJson(this.verificationBundleMetaKey(safeVerId), stored)
    if (stored.bundleId) {
      this.setWorkspaceMetaJson(
        this.verificationByBundleIdMetaKey(stored.bundleId),
        { verificationId: safeVerId },
      )
    }
    if (stored.draftId) {
      this.setWorkspaceMetaJson(
        this.draftVerificationMetaKey(stored.draftId, parsedEvidence.candidate),
        { verificationId: safeVerId },
      )
    }
    return stored
  }

  getVerificationBundle(
    verificationId: string,
  ): StoredVerificationBundleRecord | null {
    this.assertOpen()
    const safeId = assertSafeSegment(verificationId, "verificationId")
    const raw = this.getWorkspaceMetaJson<StoredVerificationBundleRecord>(
      this.verificationBundleMetaKey(safeId),
    )
    if (!raw || typeof raw !== "object") return null
    const parsed = VerificationEvidenceBundleSchema.safeParse(raw.evidence)
    if (!parsed.success) return null
    return {
      ...raw,
      evidence: parsed.data,
    }
  }

  getVerificationBundleByBundleId(
    bundleId: string,
  ): StoredVerificationBundleRecord | null {
    this.assertOpen()
    const safeId = assertSafeSegment(bundleId, "bundleId")
    const ptr = this.getWorkspaceMetaJson<{ verificationId?: string }>(
      this.verificationByBundleIdMetaKey(safeId),
    )
    if (!ptr || typeof ptr.verificationId !== "string") return null
    return this.getVerificationBundle(ptr.verificationId)
  }

  getLatestVerificationBundleForDraftCandidate(
    draftId: string,
    candidate: ArtifactRef,
  ): StoredVerificationBundleRecord | null {
    this.assertOpen()
    const safeDraftId = assertSafeSegment(draftId, "draftId")
    const ptr = this.getWorkspaceMetaJson<{ verificationId?: string }>(
      this.draftVerificationMetaKey(safeDraftId, candidate),
    )
    if (!ptr || typeof ptr.verificationId !== "string") return null
    return this.getVerificationBundle(ptr.verificationId)
  }

  saveValidationReport(report: ValidationReport): ValidationReport {
    this.assertOpen()
    const parsed = ValidationReportSchema.parse(report)
    const safeId = assertSafeSegment(parsed.validationId, "validationId")
    this.setWorkspaceMetaJson(this.validationMetaKey(safeId), parsed)
    return parsed
  }

  getValidationReport(validationId: string): ValidationReport | null {
    this.assertOpen()
    const safeId = assertSafeSegment(validationId, "validationId")
    const raw = this.getWorkspaceMetaJson<unknown>(
      this.validationMetaKey(safeId),
    )
    if (raw === null) return null
    const parsed = ValidationReportSchema.safeParse(raw)
    return parsed.success ? parsed.data : null
  }

  private hydrateReviewEventRow(row: RawReviewEventRow): ReviewEventRecord {
    return ReviewEventRecordSchema.parse({
      eventId: row.event_id,
      reviewId: row.review_id,
      actorId: row.actor_id,
      decision: row.decision,
      reason: row.reason,
      validationId: row.validation_id,
      createdAt: row.created_at,
    })
  }

  private hydrateReviewRequestRow(
    row: RawReviewRequestRow,
  ): ReviewRequestRecord {
    const detail = this.getWorkspaceMetaJson<StoredReviewDetailBlob>(
      this.reviewDetailMetaKey(row.review_id),
    )
    const base: ArtifactRef = { id: row.artifact_id, revision: row.base_revision }
    const baseApproved: ArtifactRef | null =
      row.base_approved_revision !== null
        ? { id: row.artifact_id, revision: row.base_approved_revision }
        : null
    const candidate: ArtifactRef = {
      id: row.artifact_id,
      revision: row.candidate_revision,
    }
    const storedValidation =
      detail?.validationReport ?? this.getValidationReport(row.validation_id)
    if (!detail || !storedValidation) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Review request "${row.review_id}" is missing immutable validation or diff metadata.`,
        { details: { reviewId: row.review_id, validationId: row.validation_id } },
      )
    }

    return ReviewRequestRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      reviewId: row.review_id,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      draftId: row.draft_id,
      artifactId: row.artifact_id,
      base,
      baseApproved,
      candidate,
      comparisonBaseline: detail.comparisonBaseline,
      contentHash: row.content_hash,
      validationId: row.validation_id,
      validationReport: storedValidation,
      status: ReviewStatusSchema.parse(row.status),
      submittedBy: detail.submittedBy,
      submittedAt: row.created_at,
      updatedAt: row.updated_at,
      summary: detail.summary,
      perSegmentDiffs: detail.perSegmentDiffs,
      ...(detail.note !== undefined ? { note: detail.note } : {}),
      ...(detail.decidedBy !== undefined ? { decidedBy: detail.decidedBy } : {}),
      ...(detail.decidedAt !== undefined ? { decidedAt: detail.decidedAt } : {}),
      ...(detail.decisionReason !== undefined
        ? { decisionReason: detail.decisionReason }
        : {}),
      ...(detail.selfReviewed !== undefined
        ? { selfReviewed: detail.selfReviewed }
        : {}),
      ...(detail.policyVersion !== undefined
        ? { policyVersion: detail.policyVersion }
        : {}),
      ...(detail.reviewMode !== undefined
        ? { reviewMode: detail.reviewMode }
        : {}),
      ...(detail.adoptedFromReviewId !== undefined
        ? { adoptedFromReviewId: detail.adoptedFromReviewId }
        : {}),
      ...(detail.adoptedFromCandidate !== undefined
        ? { adoptedFromCandidate: detail.adoptedFromCandidate }
        : {}),
      ...(detail.adoptedSegmentIds !== undefined
        ? { adoptedSegmentIds: detail.adoptedSegmentIds }
        : {}),
      ...(detail.verificationEvidence !== undefined
        ? { verificationEvidence: detail.verificationEvidence }
        : {}),
    })
  }

  private selectReviewRequestRow(
    reviewId: string,
  ): RawReviewRequestRow | undefined {
    return this.db
      .prepare(
        `SELECT review_id, workspace_id, project_id, draft_id, artifact_id,
                base_revision, base_approved_revision, candidate_revision,
                content_hash, validation_id, status, created_at, updated_at
         FROM review_requests
         WHERE review_id = ? AND workspace_id = ?`,
      )
      .get(reviewId, this.workspaceId) as RawReviewRequestRow | undefined
  }

  getReviewRequest(reviewId: string): ReviewRequestRecord | null {
    this.assertOpen()
    const safeId = assertSafeSegment(reviewId, "reviewId")
    const row = this.selectReviewRequestRow(safeId)
    return row ? this.hydrateReviewRequestRow(row) : null
  }

  listReviewEvents(reviewId: string): ReviewEventRecord[] {
    this.assertOpen()
    const safeId = assertSafeSegment(reviewId, "reviewId")
    const rows = this.db
      .prepare(
        `SELECT event_id, review_id, actor_id, decision, reason, validation_id, created_at
         FROM review_events
         WHERE review_id = ?
         ORDER BY created_at ASC, event_id ASC`,
      )
      .all(safeId) as unknown as RawReviewEventRow[]
    return rows.map((row) => this.hydrateReviewEventRow(row))
  }

  listReviewRequests(filter: {
    projectId: string
    status?: ReviewStatus
    artifactId?: string
    draftId?: string
  }): ReviewRequestRecord[] {
    this.assertOpen()
    const safeProject = assertSafeSegment(filter.projectId, "projectId")
    const clauses: string[] = ["workspace_id = ?", "project_id = ?"]
    const params: Array<string | number> = [this.workspaceId, safeProject]
    if (filter.status) {
      clauses.push("status = ?")
      params.push(ReviewStatusSchema.parse(filter.status))
    }
    if (filter.artifactId) {
      clauses.push("artifact_id = ?")
      params.push(assertSafeSegment(filter.artifactId, "artifactId"))
    }
    if (filter.draftId) {
      clauses.push("draft_id = ?")
      params.push(assertSafeSegment(filter.draftId, "draftId"))
    }
    const rows = this.db
      .prepare(
        `SELECT review_id, workspace_id, project_id, draft_id, artifact_id,
                base_revision, base_approved_revision, candidate_revision,
                content_hash, validation_id, status, created_at, updated_at
         FROM review_requests
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at ASC, review_id ASC`,
      )
      .all(...params) as unknown as RawReviewRequestRow[]
    return rows.map((row) => this.hydrateReviewRequestRow(row))
  }

  submitReviewRequest(
    input: SubmitReviewRequestInput,
  ): SubmitReviewRequestResult {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const draftId = assertSafeSegment(input.draftId, "draftId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const validationId = assertSafeSegment(input.validationId, "validationId")
    const expectedCandidate = ArtifactRefSchema.parse(input.expectedCandidate)
    const comparisonBaseline = ArtifactRefSchema.parse(input.comparisonBaseline)
    const contentHash = normalizeSha256(input.contentHash, "contentHash")
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
      )
    }
    const requestedReviewId = input.reviewId
      ? assertSafeSegment(input.reviewId, "reviewId")
      : `revreq-${randomUUID().replaceAll("-", "").slice(0, 14)}`
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const eventId = `revevt-${randomUUID().replaceAll("-", "").slice(0, 14)}`
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "draft.submitReview",
        idempotencyKey,
      })
      if (existingReceipt) {
        this.db.exec("ROLLBACK;")
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "draft.submitReview" was already used with different input parameters.`,
            {
              details: {
                operationId: "draft.submitReview",
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const receipt = this.rowToOperationReceipt(existingReceipt, true)
        const storedOutput = (receipt.result ?? {}) as Record<string, unknown>
        const storedReviewId =
          typeof storedOutput.reviewId === "string"
            ? storedOutput.reviewId
            : requestedReviewId
        const storedDraftId =
          typeof storedOutput.draftId === "string"
            ? storedOutput.draftId
            : draftId
        const review = this.getReviewRequest(storedReviewId)
        const draftRow = this.selectDraftRow(storedDraftId)
        if (!review || !draftRow) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Review request "${storedReviewId}" or draft "${storedDraftId}" referenced by stored receipt does not exist.`,
          )
        }
        const currentApprovedHead = this.getApprovedHead(review.artifactId)
        const isBaselineStale =
          (review.baseApproved === null && currentApprovedHead !== null) ||
          (review.baseApproved !== null &&
            (currentApprovedHead === null ||
              currentApprovedHead.id !== review.baseApproved.id ||
              currentApprovedHead.revision !== review.baseApproved.revision))
        const events = this.listReviewEvents(review.reviewId)
        return {
          draft: this.hydrateDraftRow(draftRow),
          review,
          currentApprovedHead,
          isBaselineStale,
          events,
          output: storedOutput,
          receipt,
          replayed: true,
        }
      }

      let draftRow = this.selectDraftRow(draftId)
      let insertAsIsDraftRow = false
      if (input.createAsIsDraft) {
        if (draftRow) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Draft "${draftId}" already exists.`,
            { details: { reason: "DRAFT_ALREADY_EXISTS", draftId } },
          )
        }
        const liveApprovedHead = this.getApprovedHead(expectedCandidate.id)
        if (liveApprovedHead !== null) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Segmentation "${expectedCandidate.id}" already has a local approved head (${liveApprovedHead.id}@${liveApprovedHead.revision}) and cannot be submitted as-is.`,
            {
              details: {
                reason: "ALREADY_LOCALLY_APPROVED",
                candidate: expectedCandidate,
                currentApprovedHead: liveApprovedHead,
              },
              suggestions: [
                "Open a draft via draft.create and submit via draft.submitReview to propose changes against the current local approved head.",
              ],
            },
          )
        }
        const asIsBase = ArtifactRefSchema.parse(input.createAsIsDraft.base)
        if (
          asIsBase.id !== expectedCandidate.id ||
          asIsBase.revision !== expectedCandidate.revision
        ) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `As-is submission requires base (${asIsBase.id}@${asIsBase.revision}) to match candidate (${expectedCandidate.id}@${expectedCandidate.revision}).`,
            {
              details: {
                reason: "AS_IS_BASE_MISMATCH",
                base: asIsBase,
                expectedCandidate,
              },
            },
          )
        }
        insertAsIsDraftRow = true
        draftRow = {
          draft_id: draftId,
          workspace_id: this.workspaceId,
          project_id: projectId,
          artifact_id: asIsBase.id,
          base_revision: asIsBase.revision,
          base_approved_revision: null,
          head_revision: asIsBase.revision,
          author_id: actorId,
          status: "open",
          created_at: now,
          updated_at: now,
          comment_grant_id: null,
          comment_id: null,
        }
      } else {
        if (!draftRow) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Draft "${draftId}" does not exist.`,
            { details: { draftId } },
          )
        }
        if (draftRow.project_id !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Draft "${draftId}" does not belong to project "${projectId}".`,
            { details: { draftId, projectId } },
          )
        }
        if (draftRow.status !== "open") {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Draft "${draftId}" has status "${draftRow.status}" and cannot be submitted for review.`,
            {
              details: {
                reason: "DRAFT_NOT_OPEN",
                draftId,
                status: draftRow.status,
              },
              suggestions: [
                "Open a new draft via draft.create to make further edits or start a new review submission.",
              ],
            },
          )
        }
        if (
          draftRow.artifact_id !== expectedCandidate.id ||
          draftRow.head_revision !== expectedCandidate.revision
        ) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Draft "${draftId}" head is ${draftRow.artifact_id}@${draftRow.head_revision}, expected ${expectedCandidate.id}@${expectedCandidate.revision}.`,
            {
              details: {
                reason: "STALE_DRAFT_HEAD",
                draftId,
                artifactId: draftRow.artifact_id,
                expectedCandidate,
                currentHead: {
                  id: draftRow.artifact_id,
                  revision: draftRow.head_revision,
                },
              },
              suggestions: [
                "Inspect the current draft head via draft.inspect, validate the latest head, and re-submit.",
              ],
            },
          )
        }
      }

      const activeJobIds = this.listActiveJobIdsForDraft(projectId, draftId)
      if (activeJobIds.length > 0) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Draft "${draftId}" has ${activeJobIds.length} active unconfirmed job(s) and cannot be frozen for review yet.`,
          {
            retryable: true,
            details: {
              reason: "PENDING_OPERATIONS",
              draftId,
              activeJobIds,
            },
            suggestions: [
              "Wait for active draft jobs (such as checkpoint compaction or async edits) to reach a terminal state before submitting for review.",
            ],
          },
        )
      }

      if (input.expectedContentHash !== undefined) {
        const expectedNorm = normalizeSha256(
          input.expectedContentHash,
          "expectedContentHash",
        )
        if (expectedNorm !== contentHash) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Expected contentHash "${expectedNorm}" does not match candidate ${expectedCandidate.id}@${expectedCandidate.revision} contentHash "${contentHash}".`,
            {
              details: {
                reason: "DIGEST_MISMATCH",
                draftId,
                candidate: expectedCandidate,
                expectedContentHash: expectedNorm,
                actualContentHash: contentHash,
              },
              suggestions: [
                "Re-run review.validateCandidate on the current candidate revision to obtain its authoritative contentHash.",
              ],
            },
          )
        }
      }

      const validationReport = this.getValidationReport(validationId)
      if (!validationReport) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Validation report "${validationId}" does not exist.`,
          {
            details: {
              reason: "VALIDATION_NOT_FOUND",
              draftId,
              validationId,
            },
            suggestions: [
              `Run review.validateCandidate on ${expectedCandidate.id}@${expectedCandidate.revision} first.`,
            ],
          },
        )
      }
      if (
        validationReport.workspaceId !== this.workspaceId ||
        validationReport.projectId !== projectId
      ) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Validation report "${validationId}" does not belong to project "${projectId}".`,
          { details: { validationId, projectId } },
        )
      }
      if (!validationReport.passed) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Validation report "${validationId}" did not pass and cannot authorize review submission.`,
          {
            details: {
              reason: "VALIDATION_FAILED",
              draftId,
              validationId,
              failedChecks: validationReport.checks
                .filter((c) => !c.passed)
                .map((c) => ({ checkId: c.checkId, kind: c.kind, message: c.message })),
            },
            suggestions: [
              "Resolve all failed validation checks and re-run review.validateCandidate before submitting.",
            ],
          },
        )
      }
      if (
        validationReport.candidate.id !== expectedCandidate.id ||
        validationReport.candidate.revision !== expectedCandidate.revision ||
        validationReport.contentHash !== contentHash
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Validation report "${validationId}" is bound to ${validationReport.candidate.id}@${validationReport.candidate.revision} (${validationReport.contentHash}), not ${expectedCandidate.id}@${expectedCandidate.revision} (${contentHash}).`,
          {
            details: {
              reason: "VALIDATION_MISMATCH",
              draftId,
              validationId,
              expectedCandidate,
              reportCandidate: validationReport.candidate,
              actualContentHash: contentHash,
              reportContentHash: validationReport.contentHash,
            },
            suggestions: [
              `Run review.validateCandidate on ${expectedCandidate.id}@${expectedCandidate.revision} to obtain a matching validationId.`,
            ],
          },
        )
      }

      const existingReview = this.selectReviewRequestRow(requestedReviewId)
      if (existingReview) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Review request "${requestedReviewId}" already exists.`,
          { details: { reviewId: requestedReviewId } },
        )
      }

      // Create or freeze draft row to 'submitted' atomically within this transaction
      if (insertAsIsDraftRow) {
        this.db
          .prepare(
            `INSERT INTO drafts (
              draft_id, workspace_id, project_id, artifact_id,
              base_revision, base_approved_revision, head_revision,
              author_id, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'submitted', ?, ?)`,
          )
          .run(
            draftId,
            this.workspaceId,
            projectId,
            draftRow.artifact_id,
            draftRow.base_revision,
            draftRow.base_approved_revision,
            draftRow.head_revision,
            actorId,
            now,
            now,
          )
      } else {
        this.db
          .prepare(
            `UPDATE drafts
             SET status = 'submitted', updated_at = ?
             WHERE draft_id = ? AND workspace_id = ?`,
          )
          .run(now, draftId, this.workspaceId)
      }

      // Insert immutable review_requests row
      this.db
        .prepare(
          `INSERT INTO review_requests (
            review_id, workspace_id, project_id, draft_id, artifact_id,
            base_revision, base_approved_revision, candidate_revision,
            content_hash, validation_id, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(
          requestedReviewId,
          this.workspaceId,
          projectId,
          draftId,
          draftRow.artifact_id,
          draftRow.base_revision,
          draftRow.base_approved_revision,
          expectedCandidate.revision,
          contentHash,
          validationId,
          now,
          now,
        )

      // Append submitted review_event
      this.db
        .prepare(
          `INSERT INTO review_events (
            event_id, review_id, actor_id, decision, reason, validation_id, created_at
          ) VALUES (?, ?, ?, 'submitted', ?, ?, ?)`,
        )
        .run(
          eventId,
          requestedReviewId,
          actorId,
          input.note ?? null,
          validationId,
          now,
        )

      const draftProv = this.getWorkspaceMetaJson<StoredDraftProvenanceBlob>(
        this.draftProvenanceMetaKey(draftId),
      )

      const detailBlob: StoredReviewDetailBlob = {
        comparisonBaseline,
        validationReport,
        submittedBy: actorId,
        summary: input.summary,
        perSegmentDiffs: [...input.perSegmentDiffs],
        ...(input.verificationEvidence !== undefined
          ? { verificationEvidence: input.verificationEvidence }
          : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
        ...(draftProv
          ? {
              adoptedFromReviewId: draftProv.adoptedFromReviewId,
              adoptedFromCandidate: draftProv.adoptedFromCandidate,
              ...(draftProv.adoptedSegmentIds !== undefined
                ? { adoptedSegmentIds: draftProv.adoptedSegmentIds }
                : {}),
            }
          : {}),
      }
      this.db
        .prepare(
          `INSERT INTO workspace_meta (key, value)
           VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(
          this.reviewDetailMetaKey(requestedReviewId),
          JSON.stringify(detailBlob),
        )

      const baseRef: ArtifactRef = {
        id: draftRow.artifact_id,
        revision: draftRow.base_revision,
      }
      const baseApprovedRef: ArtifactRef | null =
        draftRow.base_approved_revision !== null
          ? {
              id: draftRow.artifact_id,
              revision: draftRow.base_approved_revision,
            }
          : null

      const approvedRow = this.db
        .prepare(
          "SELECT approved_revision FROM approved_heads WHERE artifact_id = ?",
        )
        .get(draftRow.artifact_id) as { approved_revision: number } | undefined
      const currentApprovedHead: ArtifactRef | null = approvedRow
        ? { id: draftRow.artifact_id, revision: approvedRow.approved_revision }
        : null
      const isBaselineStale =
        (baseApprovedRef === null && currentApprovedHead !== null) ||
        (baseApprovedRef !== null &&
          (currentApprovedHead === null ||
            currentApprovedHead.id !== baseApprovedRef.id ||
            currentApprovedHead.revision !== baseApprovedRef.revision))

      const draft = DraftRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        draftId,
        workspaceId: this.workspaceId,
        projectId,
        artifactId: draftRow.artifact_id,
        base: baseRef,
        baseApproved: baseApprovedRef,
        head: expectedCandidate,
        authorId: draftRow.author_id,
        status: "submitted",
        createdAt: draftRow.created_at,
        updatedAt: now,
        ...(draftProv
          ? {
              adoptedFromReviewId: draftProv.adoptedFromReviewId,
              adoptedFromCandidate: draftProv.adoptedFromCandidate,
              ...(draftProv.adoptedSegmentIds !== undefined
                ? { adoptedSegmentIds: draftProv.adoptedSegmentIds }
                : {}),
              ...(draftProv.adoptionNote !== undefined
                ? { adoptionNote: draftProv.adoptionNote }
                : {}),
            }
          : {}),
      })

      const review = ReviewRequestRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        reviewId: requestedReviewId,
        workspaceId: this.workspaceId,
        projectId,
        draftId,
        artifactId: draftRow.artifact_id,
        base: baseRef,
        baseApproved: baseApprovedRef,
        candidate: expectedCandidate,
        comparisonBaseline,
        contentHash,
        validationId,
        validationReport,
        status: "pending",
        submittedBy: actorId,
        submittedAt: now,
        updatedAt: now,
        summary: input.summary,
        perSegmentDiffs: [...input.perSegmentDiffs],
        ...(input.verificationEvidence !== undefined
          ? { verificationEvidence: input.verificationEvidence }
          : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
        ...(draftProv
          ? {
              adoptedFromReviewId: draftProv.adoptedFromReviewId,
              adoptedFromCandidate: draftProv.adoptedFromCandidate,
              ...(draftProv.adoptedSegmentIds !== undefined
                ? { adoptedSegmentIds: draftProv.adoptedSegmentIds }
                : {}),
            }
          : {}),
      })

      const events: ReviewEventRecord[] = [
        ReviewEventRecordSchema.parse({
          eventId,
          reviewId: requestedReviewId,
          actorId,
          decision: "submitted",
          reason: input.note ?? null,
          validationId,
          createdAt: now,
        }),
      ]

      const output: Record<string, unknown> = {
        schemaVersion: SCHEMA_VERSION,
        workspaceId: this.workspaceId,
        projectId,
        reviewId: requestedReviewId,
        draftId,
        draft,
        review,
        currentApprovedHead,
        isBaselineStale,
        events,
      }

      this.insertOperationRowInTx({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "draft.submitReview",
        operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        artifactId: expectedCandidate.id,
        artifactRevision: expectedCandidate.revision,
        resultJson: JSON.stringify(output),
        createdAt: now,
        completedAt: now,
      })

      const eventPayload = {
        reviewId: requestedReviewId,
        draftId,
        base: baseRef,
        baseApproved: baseApprovedRef,
        candidate: expectedCandidate,
        comparisonBaseline,
        contentHash,
        validationId,
        status: "pending",
        isEmptyDiff: input.summary.isEmptyDiff,
        changedSegmentCount: input.summary.changedSegmentCount,
      }
      const eventRes = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          "review.submitted",
          operationId,
          expectedCandidate.id,
          expectedCandidate.revision,
          actorId,
          JSON.stringify(eventPayload),
          now,
        )

      this.db.exec("COMMIT;")

      emittedEvent = WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: Number(eventRes.lastInsertRowid),
        workspaceId: this.workspaceId,
        projectId,
        eventType: "review.submitted",
        operationId,
        artifactRef: expectedCandidate,
        actorId,
        payload: eventPayload,
        createdAt: now,
      })

      const receipt = OperationReceiptSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        operationId,
        operationName: "draft.submitReview",
        operationVersion,
        workspaceId: this.workspaceId,
        projectId,
        actorId,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: expectedCandidate,
        result: output,
        error: null,
        replayed: false,
        createdAt: now,
        completedAt: now,
      })

      if (emittedEvent) {
        this.emitEventToListeners(emittedEvent)
      }

      return {
        draft,
        review,
        currentApprovedHead,
        isBaselineStale,
        events,
        output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to submit review request in SQLite transaction.",
        { cause: err },
      )
    }
  }

  // --- Human Review Verdicts, Policy & Partial Adoption (MS-35 / REV-01.b, Plan §5.5, D06) ---

  private projectReviewPolicyMetaKey(projectId: string): string {
    return `review.policy.project.${projectId}`
  }

  private workspaceReviewPolicyMetaKey(): string {
    return "review.policy.workspace"
  }

  getReviewPolicy(projectId?: string): ReviewPolicy {
    this.assertOpen()
    if (projectId) {
      const safeProject = assertSafeSegment(projectId, "projectId")
      const rawProj = this.getWorkspaceMetaJson<unknown>(
        this.projectReviewPolicyMetaKey(safeProject),
      )
      if (rawProj !== null) {
        const parsed = ReviewPolicySchema.safeParse(rawProj)
        if (parsed.success) return parsed.data
      }
    }
    const rawWs = this.getWorkspaceMetaJson<unknown>(
      this.workspaceReviewPolicyMetaKey(),
    )
    if (rawWs !== null) {
      const parsed = ReviewPolicySchema.safeParse(rawWs)
      if (parsed.success) return parsed.data
    }
    return ReviewPolicySchema.parse({
      schemaVersion: SCHEMA_VERSION,
      policyVersion: 1,
      mode: "multi-reviewer",
      allowSelfReviewWithExplicitFlag: false,
    })
  }

  setReviewPolicy(input: SetReviewPolicyInput): SetReviewPolicyResult {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const mode = ReviewModeSchema.parse(input.mode)
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
      )
    }
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "review.setPolicy",
        idempotencyKey,
      })
      if (existingReceipt) {
        this.db.exec("ROLLBACK;")
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "review.setPolicy" was already used with different input parameters.`,
            {
              details: {
                operationId: "review.setPolicy",
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const receipt = this.rowToOperationReceipt(existingReceipt, true)
        const storedOutput = (receipt.result ?? {}) as Record<string, unknown>
        const storedPolicy = ReviewPolicySchema.parse(
          storedOutput.policy ?? this.getReviewPolicy(projectId),
        )
        return {
          policy: storedPolicy,
          output: storedOutput,
          receipt,
          replayed: true,
        }
      }

      if (input.actorType !== "human") {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Only an authenticated human administrator may change review policy (actorType="${input.actorType ?? "unspecified"}").`,
          {
            details: {
              reason: "HUMAN_REVIEWER_REQUIRED",
              actorType: input.actorType ?? "unspecified",
              operationId: "review.setPolicy",
            },
          },
        )
      }

      const project = this.getProject(projectId)
      if (!project) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Project "${projectId}" does not exist.`,
          { details: { projectId } },
        )
      }

      const existingRaw = this.getWorkspaceMetaJson<unknown>(
        this.projectReviewPolicyMetaKey(projectId),
      )
      const existingParsed = existingRaw
        ? ReviewPolicySchema.safeParse(existingRaw)
        : null
      const nextVersion =
        existingParsed && existingParsed.success
          ? existingParsed.data.policyVersion + 1
          : 1

      const policy = ReviewPolicySchema.parse({
        schemaVersion: SCHEMA_VERSION,
        policyVersion: nextVersion,
        mode,
        allowSelfReviewWithExplicitFlag: mode === "solo-research",
        updatedBy: actorId,
        updatedAt: now,
      })

      this.db
        .prepare(
          `INSERT INTO workspace_meta (key, value)
           VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(
          this.projectReviewPolicyMetaKey(projectId),
          JSON.stringify(policy),
        )

      const output: Record<string, unknown> = {
        schemaVersion: SCHEMA_VERSION,
        workspaceId: this.workspaceId,
        projectId,
        policy,
      }

      this.insertOperationRowInTx({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "review.setPolicy",
        operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        artifactId: null,
        artifactRevision: null,
        resultJson: JSON.stringify(output),
        createdAt: now,
        completedAt: now,
      })

      const eventPayload = {
        projectId,
        mode: policy.mode,
        policyVersion: policy.policyVersion,
        allowSelfReviewWithExplicitFlag: policy.allowSelfReviewWithExplicitFlag,
      }
      const eventRes = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          "review.policy_updated",
          operationId,
          actorId,
          JSON.stringify(eventPayload),
          now,
        )

      this.db.exec("COMMIT;")

      emittedEvent = WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: Number(eventRes.lastInsertRowid),
        workspaceId: this.workspaceId,
        projectId,
        eventType: "review.policy_updated",
        operationId,
        artifactRef: null,
        actorId,
        payload: eventPayload,
        createdAt: now,
      })

      const receipt = OperationReceiptSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        operationId,
        operationName: "review.setPolicy",
        operationVersion,
        workspaceId: this.workspaceId,
        projectId,
        actorId,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: null,
        result: output,
        error: null,
        replayed: false,
        createdAt: now,
        completedAt: now,
      })

      if (emittedEvent) {
        this.emitEventToListeners(emittedEvent)
      }

      return {
        policy,
        output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to update review policy in SQLite transaction.",
        { cause: err },
      )
    }
  }

  listApprovalHistory(
    projectId: string,
    artifactId: string,
  ): ReviewApprovalHistoryEntry[] {
    this.assertOpen()
    const safeProject = assertSafeSegment(projectId, "projectId")
    const safeArtifact = assertSafeSegment(artifactId, "artifactId")
    const currentApprovedHead = this.getApprovedHead(safeArtifact)
    const approvedReviews = this.listReviewRequests({
      projectId: safeProject,
      artifactId: safeArtifact,
      status: "approved",
    })
    const entries: ReviewApprovalHistoryEntry[] = approvedReviews.map((rev) => {
      const events = this.listReviewEvents(rev.reviewId)
      const approveEvt = [...events]
        .reverse()
        .find((e) => e.decision === "approved")
      const isCurrent =
        currentApprovedHead !== null &&
        currentApprovedHead.id === rev.candidate.id &&
        currentApprovedHead.revision === rev.candidate.revision
      return ReviewApprovalHistoryEntrySchema.parse({
        reviewId: rev.reviewId,
        draftId: rev.draftId,
        candidate: rev.candidate,
        baseApproved: rev.baseApproved,
        contentHash: rev.contentHash,
        validationId: rev.validationId,
        submittedBy: rev.submittedBy,
        submittedAt: rev.submittedAt,
        decidedBy: rev.decidedBy ?? approveEvt?.actorId ?? rev.submittedBy,
        decidedAt: rev.decidedAt ?? approveEvt?.createdAt ?? rev.updatedAt,
        reason:
          rev.decisionReason !== undefined
            ? rev.decisionReason
            : (approveEvt?.reason ?? null),
        selfReviewed: rev.selfReviewed ?? false,
        policyVersion: rev.policyVersion ?? 1,
        reviewMode: rev.reviewMode ?? "multi-reviewer",
        isCurrentApprovedHead: isCurrent,
      })
    })
    entries.sort((a, b) =>
      a.decidedAt !== b.decidedAt
        ? a.decidedAt.localeCompare(b.decidedAt)
        : a.reviewId.localeCompare(b.reviewId),
    )
    return entries
  }

  approveReviewRequest(
    input: ApproveReviewRequestInput,
  ): ApproveReviewRequestResult {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const reviewId = assertSafeSegment(input.reviewId, "reviewId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const validationId = assertSafeSegment(input.validationId, "validationId")
    const expectedCandidate = ArtifactRefSchema.parse(input.expectedCandidate)
    const expectedBaseApproved =
      input.expectedBaseApproved !== null
        ? ArtifactRefSchema.parse(input.expectedBaseApproved)
        : null
    const expectedContentHash = normalizeSha256(
      input.expectedContentHash,
      "expectedContentHash",
    )
    const liveContentHash = normalizeSha256(
      input.liveContentHash,
      "liveContentHash",
    )
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
      )
    }
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const eventId = `revevt-${randomUUID().replaceAll("-", "").slice(0, 14)}`
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "review.approve",
        idempotencyKey,
      })
      if (existingReceipt) {
        this.db.exec("ROLLBACK;")
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "review.approve" was already used with different input parameters.`,
            {
              details: {
                operationId: "review.approve",
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const receipt = this.rowToOperationReceipt(existingReceipt, true)
        const storedOutput = (receipt.result ?? {}) as Record<string, unknown>
        const storedReview = this.getReviewRequest(reviewId)
        if (!storedReview) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Review request "${reviewId}" referenced by stored receipt does not exist.`,
          )
        }
        const events = this.listReviewEvents(reviewId)
        const prevRef = (storedOutput.previousApprovedHead ?? null) as
          | ArtifactRef
          | null
        const approvedRef = ArtifactRefSchema.parse(
          storedOutput.approvedHead ?? storedReview.candidate,
        )
        return {
          review: storedReview,
          previousApprovedHead: prevRef,
          approvedHead: approvedRef,
          events,
          output: storedOutput,
          receipt,
          replayed: true,
        }
      }

      // Atomic check 1: strictly human reviewer
      if (input.actorType !== "human") {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Review approval requires an authenticated human reviewer (actorType="${input.actorType ?? "unspecified"}"). Agents and service principals cannot adjudicate reviews.`,
          {
            details: {
              reason: "HUMAN_REVIEWER_REQUIRED",
              actorType: input.actorType ?? "unspecified",
              operationId: "review.approve",
              reviewId,
            },
          },
        )
      }

      // Atomic check 2: review exists and belongs to authorized project
      const reviewRow = this.selectReviewRequestRow(reviewId)
      if (!reviewRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Review request "${reviewId}" does not exist.`,
          { details: { reason: "REVIEW_NOT_FOUND", reviewId } },
        )
      }
      if (reviewRow.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Review request "${reviewId}" does not belong to project "${projectId}".`,
          { details: { reviewId, projectId } },
        )
      }

      const detail = this.getWorkspaceMetaJson<StoredReviewDetailBlob>(
        this.reviewDetailMetaKey(reviewId),
      )
      if (!detail) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Review request "${reviewId}" is missing immutable detail metadata.`,
          { details: { reviewId } },
        )
      }
      const draftRow = this.selectDraftRow(reviewRow.draft_id)

      // Atomic check 3: self-review vs project review policy
      const policy = this.getReviewPolicy(projectId)
      const isSelfReview =
        actorId === detail.submittedBy ||
        (draftRow !== undefined && actorId === draftRow.author_id)
      if (isSelfReview) {
        if (
          policy.mode !== "solo-research" ||
          !policy.allowSelfReviewWithExplicitFlag
        ) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Author "${actorId}" cannot self-approve review "${reviewId}" while project "${projectId}" is in "${policy.mode}" mode.`,
            {
              details: {
                reason: "SELF_REVIEW_FORBIDDEN",
                reviewId,
                actorId,
                submittedBy: detail.submittedBy,
                draftAuthorId: draftRow?.author_id ?? null,
                reviewMode: policy.mode,
                policyVersion: policy.policyVersion,
              },
              suggestions: [
                "Have another authorized human reviewer approve this review, or enable solo-research mode and pass explicitSelfReview=true.",
              ],
            },
          )
        }
        if (!input.explicitSelfReview) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Self-approval of review "${reviewId}" in solo-research mode requires explicitSelfReview=true.`,
            {
              details: {
                reason: "EXPLICIT_SELF_REVIEW_REQUIRED",
                reviewId,
                actorId,
                reviewMode: policy.mode,
                policyVersion: policy.policyVersion,
              },
              suggestions: [
                "Pass explicitSelfReview: true (or --explicit-self-review in CLI) to confirm explicit self-approval in solo-research mode.",
              ],
            },
          )
        }
      }

      const approvedRow = this.db
        .prepare(
          `SELECT artifact_id, approved_revision, review_id, approved_by, approved_at
           FROM approved_heads
           WHERE artifact_id = ? AND workspace_id = ?`,
        )
        .get(reviewRow.artifact_id, this.workspaceId) as
        | {
            artifact_id: string
            approved_revision: number
            review_id: string | null
            approved_by: string
            approved_at: string
          }
        | undefined
      const currentApprovedHead: ArtifactRef | null = approvedRow
        ? { id: reviewRow.artifact_id, revision: approvedRow.approved_revision }
        : null

      // Atomic check 4: review must still be strictly "pending"
      if (reviewRow.status !== "pending") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Review request "${reviewId}" has already been decided with status "${reviewRow.status}" and cannot be approved again.`,
          {
            details: {
              reason: "REVIEW_NOT_PENDING",
              reviewId,
              currentStatus: reviewRow.status,
              decidedBy: detail.decidedBy ?? null,
              decidedAt: detail.decidedAt ?? null,
              currentApprovedHead,
            },
            suggestions: [
              "Inspect the review via review.inspect to view its recorded verdict, or retry with the original idempotencyKey to retrieve the original receipt.",
            ],
          },
        )
      }

      // Atomic check 5: candidate revision matches frozen ReviewRequest
      const actualCandidate: ArtifactRef = {
        id: reviewRow.artifact_id,
        revision: reviewRow.candidate_revision,
      }
      if (
        actualCandidate.id !== expectedCandidate.id ||
        actualCandidate.revision !== expectedCandidate.revision
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Review "${reviewId}" candidate is ${actualCandidate.id}@${actualCandidate.revision}, expected ${expectedCandidate.id}@${expectedCandidate.revision}.`,
          {
            details: {
              reason: "CANDIDATE_MISMATCH",
              reviewId,
              expectedCandidate,
              actualCandidate,
            },
          },
        )
      }

      // Atomic check 6: expectedContentHash AND live candidate digest match frozen ReviewRequest
      if (
        expectedContentHash !== reviewRow.content_hash ||
        liveContentHash !== reviewRow.content_hash
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Candidate contentHash mismatch while approving review "${reviewId}".`,
          {
            details: {
              reason: "DIGEST_MISMATCH",
              reviewId,
              candidate: actualCandidate,
              expectedContentHash,
              reviewContentHash: reviewRow.content_hash,
              liveContentHash,
            },
          },
        )
      }

      // Atomic check 7: validationId matches frozen review AND validation report is passed & bound
      if (validationId !== reviewRow.validation_id) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Validation report "${validationId}" does not match frozen review "${reviewId}" validationId "${reviewRow.validation_id}".`,
          {
            details: {
              reason: "VALIDATION_MISMATCH",
              reviewId,
              expectedValidationId: validationId,
              reviewValidationId: reviewRow.validation_id,
            },
          },
        )
      }
      const validationReport = this.getValidationReport(validationId)
      if (!validationReport) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Validation report "${validationId}" does not exist.`,
          {
            details: {
              reason: "VALIDATION_NOT_FOUND",
              reviewId,
              validationId,
            },
          },
        )
      }
      if (
        validationReport.workspaceId !== this.workspaceId ||
        validationReport.projectId !== projectId
      ) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Validation report "${validationId}" does not belong to project "${projectId}".`,
          { details: { validationId, projectId } },
        )
      }
      if (!validationReport.passed) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Validation report "${validationId}" did not pass and cannot authorize approval.`,
          {
            details: {
              reason: "VALIDATION_FAILED",
              reviewId,
              validationId,
            },
          },
        )
      }
      if (
        validationReport.candidate.id !== actualCandidate.id ||
        validationReport.candidate.revision !== actualCandidate.revision ||
        validationReport.contentHash !== reviewRow.content_hash
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Validation report "${validationId}" is not bound to candidate ${actualCandidate.id}@${actualCandidate.revision} (${reviewRow.content_hash}).`,
          {
            details: {
              reason: "VALIDATION_MISMATCH",
              reviewId,
              validationId,
              candidate: actualCandidate,
              reportCandidate: validationReport.candidate,
              reviewContentHash: reviewRow.content_hash,
              reportContentHash: validationReport.contentHash,
            },
          },
        )
      }

      // Atomic check 8: expectedBaseApproved matches BOTH review.baseApproved AND live approved_heads (including null!)
      const reviewBaseApproved: ArtifactRef | null =
        reviewRow.base_approved_revision !== null
          ? {
              id: reviewRow.artifact_id,
              revision: reviewRow.base_approved_revision,
            }
          : null

      const expectedMatchesReviewBaseline =
        (expectedBaseApproved === null && reviewBaseApproved === null) ||
        (expectedBaseApproved !== null &&
          reviewBaseApproved !== null &&
          expectedBaseApproved.id === reviewBaseApproved.id &&
          expectedBaseApproved.revision === reviewBaseApproved.revision)

      if (!expectedMatchesReviewBaseline) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Expected baseApproved (${expectedBaseApproved ? `${expectedBaseApproved.id}@${expectedBaseApproved.revision}` : "null"}) does not match review "${reviewId}" frozen baseApproved (${reviewBaseApproved ? `${reviewBaseApproved.id}@${reviewBaseApproved.revision}` : "null"}).`,
          {
            details: {
              reason: "REVIEW_BASELINE_MISMATCH",
              reviewId,
              artifactId: reviewRow.artifact_id,
              candidate: actualCandidate,
              expectedBaseApproved,
              baseApproved: reviewBaseApproved,
              currentApprovedHead,
            },
          },
        )
      }

      const liveMatchesExpectedBaseline =
        (expectedBaseApproved === null && currentApprovedHead === null) ||
        (expectedBaseApproved !== null &&
          currentApprovedHead !== null &&
          expectedBaseApproved.id === currentApprovedHead.id &&
          expectedBaseApproved.revision === currentApprovedHead.revision)

      if (!liveMatchesExpectedBaseline) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Approved head conflict for "${reviewRow.artifact_id}": review "${reviewId}" expected baseApproved ${expectedBaseApproved ? `${expectedBaseApproved.id}@${expectedBaseApproved.revision}` : "null"}, but current approvedHead is ${currentApprovedHead ? `${currentApprovedHead.id}@${currentApprovedHead.revision}` : "null"}. Re-compare against the new approvedHead and submit a fresh review.`,
          {
            details: {
              reason: "STALE_APPROVED_HEAD",
              conflictCode: "APPROVED_HEAD_CONFLICT",
              reviewId,
              artifactId: reviewRow.artifact_id,
              candidate: actualCandidate,
              baseApproved: reviewBaseApproved,
              expectedBaseApproved,
              currentApprovedHead,
              currentApprovedReviewId: approvedRow?.review_id ?? null,
              currentApprovedBy: approvedRow?.approved_by ?? null,
              currentApprovedAt: approvedRow?.approved_at ?? null,
              reviewStatus: "pending",
            },
            suggestions: [
              "Compare candidate against the new currentApprovedHead via history.diff, open a new draft from currentApprovedHead (or via review.adoptToDraft), validate, and submit a new review request.",
            ],
          },
        )
      }

      // Atomic CAS update on approved_heads
      if (expectedBaseApproved === null) {
        this.db
          .prepare(
            `INSERT INTO approved_heads (
              artifact_id, workspace_id, project_id, approved_revision,
              review_id, approved_by, approved_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            reviewRow.artifact_id,
            this.workspaceId,
            projectId,
            actualCandidate.revision,
            reviewId,
            actorId,
            now,
          )
      } else {
        const casUpdate = this.db
          .prepare(
            `UPDATE approved_heads
             SET approved_revision = ?, review_id = ?, approved_by = ?, approved_at = ?
             WHERE artifact_id = ? AND workspace_id = ? AND approved_revision = ?`,
          )
          .run(
            actualCandidate.revision,
            reviewId,
            actorId,
            now,
            reviewRow.artifact_id,
            this.workspaceId,
            expectedBaseApproved.revision,
          )
        if (Number(casUpdate.changes) !== 1) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Atomic CAS update of approved_heads failed for "${reviewRow.artifact_id}".`,
            {
              details: {
                reason: "STALE_APPROVED_HEAD",
                conflictCode: "APPROVED_HEAD_CONFLICT",
                reviewId,
                artifactId: reviewRow.artifact_id,
                candidate: actualCandidate,
                expectedBaseApproved,
                currentApprovedHead,
              },
            },
          )
        }
      }

      // Transition review_requests to 'approved'
      const statusUpdate = this.db
        .prepare(
          `UPDATE review_requests
           SET status = 'approved', updated_at = ?
           WHERE review_id = ? AND workspace_id = ? AND status = 'pending'`,
        )
        .run(now, reviewId, this.workspaceId)
      if (Number(statusUpdate.changes) !== 1) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Review request "${reviewId}" was concurrently decided and is no longer pending.`,
          {
            details: {
              reason: "REVIEW_NOT_PENDING",
              reviewId,
            },
          },
        )
      }

      // Insert immutable review_event
      const reasonValue =
        input.reason !== undefined && input.reason.trim().length > 0
          ? input.reason.trim()
          : null
      this.db
        .prepare(
          `INSERT INTO review_events (
            event_id, review_id, actor_id, decision, reason, validation_id, created_at
          ) VALUES (?, ?, ?, 'approved', ?, ?, ?)`,
        )
        .run(eventId, reviewId, actorId, reasonValue, validationId, now)

      // Persist verdict audit fields in review detail blob (keeping all frozen submission fields intact)
      const updatedDetail: StoredReviewDetailBlob = {
        ...detail,
        decidedBy: actorId,
        decidedAt: now,
        decisionReason: reasonValue,
        selfReviewed: isSelfReview,
        policyVersion: policy.policyVersion,
        reviewMode: policy.mode,
      }
      this.db
        .prepare(
          `INSERT INTO workspace_meta (key, value)
           VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(
          this.reviewDetailMetaKey(reviewId),
          JSON.stringify(updatedDetail),
        )

      const updatedRow = this.selectReviewRequestRow(reviewId)!
      const review = this.hydrateReviewRequestRow(updatedRow)
      const events = this.listReviewEvents(reviewId)

      const output: Record<string, unknown> = {
        schemaVersion: SCHEMA_VERSION,
        workspaceId: this.workspaceId,
        projectId,
        reviewId,
        decision: "approved",
        decidedBy: actorId,
        decidedAt: now,
        selfReviewed: isSelfReview,
        policyVersion: policy.policyVersion,
        reviewMode: policy.mode,
        previousApprovedHead: currentApprovedHead,
        approvedHead: actualCandidate,
        review,
        events,
      }

      this.insertOperationRowInTx({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "review.approve",
        operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        artifactId: actualCandidate.id,
        artifactRevision: actualCandidate.revision,
        resultJson: JSON.stringify(output),
        createdAt: now,
        completedAt: now,
      })

      const eventPayload = {
        reviewId,
        draftId: review.draftId,
        decision: "approved",
        decidedBy: actorId,
        selfReviewed: isSelfReview,
        policyVersion: policy.policyVersion,
        reviewMode: policy.mode,
        previousApprovedHead: currentApprovedHead,
        approvedHead: actualCandidate,
        contentHash: review.contentHash,
        validationId,
        ...(reasonValue !== null ? { reason: reasonValue } : {}),
      }
      const eventRes = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          "review.approved",
          operationId,
          actualCandidate.id,
          actualCandidate.revision,
          actorId,
          JSON.stringify(eventPayload),
          now,
        )

      this.db.exec("COMMIT;")

      emittedEvent = WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: Number(eventRes.lastInsertRowid),
        workspaceId: this.workspaceId,
        projectId,
        eventType: "review.approved",
        operationId,
        artifactRef: actualCandidate,
        actorId,
        payload: eventPayload,
        createdAt: now,
      })

      const receipt = OperationReceiptSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        operationId,
        operationName: "review.approve",
        operationVersion,
        workspaceId: this.workspaceId,
        projectId,
        actorId,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: actualCandidate,
        result: output,
        error: null,
        replayed: false,
        createdAt: now,
        completedAt: now,
      })

      if (emittedEvent) {
        this.emitEventToListeners(emittedEvent)
      }

      // MS-39: If any already-archived research run links this review, append a monotonic
      // review.verdict_linked event and publish a new immutable research-run manifest revision
      // while leaving all prior manifest revisions completely untouched.
      this.syncLateVerdictToArchivedRuns({
        reviewId,
        projectId,
        actorId,
        decision: "approved",
        reason: reasonValue,
        approvedHead: actualCandidate,
      })

      return {
        review,
        previousApprovedHead: currentApprovedHead,
        approvedHead: actualCandidate,
        events,
        output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to approve review request in SQLite transaction.",
        { cause: err },
      )
    }
  }

  rejectReviewRequest(
    input: RejectReviewRequestInput,
  ): RejectReviewRequestResult {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const reviewId = assertSafeSegment(input.reviewId, "reviewId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const reason = input.reason.trim()
    if (!reason) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Rejection reason must be a non-empty string.",
        { details: { reason: "REASON_REQUIRED", field: "reason" } },
      )
    }
    const expectedCandidate = input.expectedCandidate
      ? ArtifactRefSchema.parse(input.expectedCandidate)
      : undefined
    const expectedContentHash = input.expectedContentHash
      ? normalizeSha256(input.expectedContentHash, "expectedContentHash")
      : undefined
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
      )
    }
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const eventId = `revevt-${randomUUID().replaceAll("-", "").slice(0, 14)}`
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "review.reject",
        idempotencyKey,
      })
      if (existingReceipt) {
        this.db.exec("ROLLBACK;")
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "review.reject" was already used with different input parameters.`,
            {
              details: {
                operationId: "review.reject",
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const receipt = this.rowToOperationReceipt(existingReceipt, true)
        const storedOutput = (receipt.result ?? {}) as Record<string, unknown>
        const storedReview = this.getReviewRequest(reviewId)
        if (!storedReview) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Review request "${reviewId}" referenced by stored receipt does not exist.`,
          )
        }
        const events = this.listReviewEvents(reviewId)
        const currentApprovedHead = (storedOutput.currentApprovedHead ??
          this.getApprovedHead(storedReview.artifactId)) as ArtifactRef | null
        return {
          review: storedReview,
          currentApprovedHead,
          events,
          output: storedOutput,
          receipt,
          replayed: true,
        }
      }

      if (input.actorType !== "human") {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Review rejection requires an authenticated human reviewer (actorType="${input.actorType ?? "unspecified"}"). Agents and service principals cannot adjudicate reviews.`,
          {
            details: {
              reason: "HUMAN_REVIEWER_REQUIRED",
              actorType: input.actorType ?? "unspecified",
              operationId: "review.reject",
              reviewId,
            },
          },
        )
      }

      const reviewRow = this.selectReviewRequestRow(reviewId)
      if (!reviewRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Review request "${reviewId}" does not exist.`,
          { details: { reason: "REVIEW_NOT_FOUND", reviewId } },
        )
      }
      if (reviewRow.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Review request "${reviewId}" does not belong to project "${projectId}".`,
          { details: { reviewId, projectId } },
        )
      }

      const detail = this.getWorkspaceMetaJson<StoredReviewDetailBlob>(
        this.reviewDetailMetaKey(reviewId),
      )
      if (!detail) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Review request "${reviewId}" is missing immutable detail metadata.`,
          { details: { reviewId } },
        )
      }

      const approvedRow = this.db
        .prepare(
          "SELECT approved_revision FROM approved_heads WHERE artifact_id = ? AND workspace_id = ?",
        )
        .get(reviewRow.artifact_id, this.workspaceId) as
        | { approved_revision: number }
        | undefined
      const currentApprovedHead: ArtifactRef | null = approvedRow
        ? { id: reviewRow.artifact_id, revision: approvedRow.approved_revision }
        : null

      if (reviewRow.status !== "pending") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Review request "${reviewId}" has already been decided with status "${reviewRow.status}" and cannot be rejected.`,
          {
            details: {
              reason: "REVIEW_NOT_PENDING",
              reviewId,
              currentStatus: reviewRow.status,
              decidedBy: detail.decidedBy ?? null,
              decidedAt: detail.decidedAt ?? null,
              currentApprovedHead,
            },
          },
        )
      }

      const actualCandidate: ArtifactRef = {
        id: reviewRow.artifact_id,
        revision: reviewRow.candidate_revision,
      }
      if (
        expectedCandidate &&
        (actualCandidate.id !== expectedCandidate.id ||
          actualCandidate.revision !== expectedCandidate.revision)
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Review "${reviewId}" candidate is ${actualCandidate.id}@${actualCandidate.revision}, expected ${expectedCandidate.id}@${expectedCandidate.revision}.`,
          {
            details: {
              reason: "CANDIDATE_MISMATCH",
              reviewId,
              expectedCandidate,
              actualCandidate,
            },
          },
        )
      }
      if (
        expectedContentHash !== undefined &&
        expectedContentHash !== reviewRow.content_hash
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Review "${reviewId}" contentHash "${reviewRow.content_hash}" does not match expected "${expectedContentHash}".`,
          {
            details: {
              reason: "DIGEST_MISMATCH",
              reviewId,
              expectedContentHash,
              reviewContentHash: reviewRow.content_hash,
            },
          },
        )
      }

      const policy = this.getReviewPolicy(projectId)

      const statusUpdate = this.db
        .prepare(
          `UPDATE review_requests
           SET status = 'rejected', updated_at = ?
           WHERE review_id = ? AND workspace_id = ? AND status = 'pending'`,
        )
        .run(now, reviewId, this.workspaceId)
      if (Number(statusUpdate.changes) !== 1) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Review request "${reviewId}" was concurrently decided and is no longer pending.`,
          { details: { reason: "REVIEW_NOT_PENDING", reviewId } },
        )
      }

      this.db
        .prepare(
          `INSERT INTO review_events (
            event_id, review_id, actor_id, decision, reason, validation_id, created_at
          ) VALUES (?, ?, ?, 'rejected', ?, ?, ?)`,
        )
        .run(eventId, reviewId, actorId, reason, reviewRow.validation_id, now)

      const updatedDetail: StoredReviewDetailBlob = {
        ...detail,
        decidedBy: actorId,
        decidedAt: now,
        decisionReason: reason,
        policyVersion: policy.policyVersion,
        reviewMode: policy.mode,
      }
      this.db
        .prepare(
          `INSERT INTO workspace_meta (key, value)
           VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(
          this.reviewDetailMetaKey(reviewId),
          JSON.stringify(updatedDetail),
        )

      const updatedRow = this.selectReviewRequestRow(reviewId)!
      const review = this.hydrateReviewRequestRow(updatedRow)
      const events = this.listReviewEvents(reviewId)

      const output: Record<string, unknown> = {
        schemaVersion: SCHEMA_VERSION,
        workspaceId: this.workspaceId,
        projectId,
        reviewId,
        decision: "rejected",
        decidedBy: actorId,
        decidedAt: now,
        reason,
        policyVersion: policy.policyVersion,
        reviewMode: policy.mode,
        currentApprovedHead,
        review,
        events,
      }

      this.insertOperationRowInTx({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "review.reject",
        operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        artifactId: actualCandidate.id,
        artifactRevision: actualCandidate.revision,
        resultJson: JSON.stringify(output),
        createdAt: now,
        completedAt: now,
      })

      const eventPayload = {
        reviewId,
        draftId: review.draftId,
        decision: "rejected",
        decidedBy: actorId,
        reason,
        policyVersion: policy.policyVersion,
        reviewMode: policy.mode,
        currentApprovedHead,
        candidate: actualCandidate,
      }
      const eventRes = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          "review.rejected",
          operationId,
          actualCandidate.id,
          actualCandidate.revision,
          actorId,
          JSON.stringify(eventPayload),
          now,
        )

      this.db.exec("COMMIT;")

      emittedEvent = WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: Number(eventRes.lastInsertRowid),
        workspaceId: this.workspaceId,
        projectId,
        eventType: "review.rejected",
        operationId,
        artifactRef: actualCandidate,
        actorId,
        payload: eventPayload,
        createdAt: now,
      })

      const receipt = OperationReceiptSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        operationId,
        operationName: "review.reject",
        operationVersion,
        workspaceId: this.workspaceId,
        projectId,
        actorId,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: actualCandidate,
        result: output,
        error: null,
        replayed: false,
        createdAt: now,
        completedAt: now,
      })

      if (emittedEvent) {
        this.emitEventToListeners(emittedEvent)
      }

      // MS-39: Append late rejection verdict event + new immutable manifest revision for archived runs
      this.syncLateVerdictToArchivedRuns({
        reviewId,
        projectId,
        actorId,
        decision: "rejected",
        reason,
        approvedHead: currentApprovedHead,
      })

      return {
        review,
        currentApprovedHead,
        events,
        output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to reject review request in SQLite transaction.",
        { cause: err },
      )
    }
  }

  adoptReviewToDraft(input: AdoptReviewToDraftInput): AdoptReviewToDraftResult {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const reviewId = assertSafeSegment(input.reviewId, "reviewId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
      )
    }
    const requestedDraftId = input.draftId
      ? assertSafeSegment(input.draftId, "draftId")
      : `draft-${randomUUID().replaceAll("-", "").slice(0, 14)}`
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "review.adoptToDraft",
        idempotencyKey,
      })
      if (existingReceipt) {
        this.db.exec("ROLLBACK;")
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "review.adoptToDraft" was already used with different input parameters.`,
            {
              details: {
                operationId: "review.adoptToDraft",
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const receipt = this.rowToOperationReceipt(existingReceipt, true)
        const storedOutput = (receipt.result ?? {}) as Record<string, unknown>
        const storedDraftId =
          typeof (storedOutput.draft as { draftId?: unknown } | undefined)
            ?.draftId === "string"
            ? (storedOutput.draft as { draftId: string }).draftId
            : requestedDraftId
        const draftRow = this.selectDraftRow(storedDraftId)
        if (!draftRow) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Draft "${storedDraftId}" referenced by stored receipt does not exist.`,
          )
        }
        const draft = this.hydrateDraftRow(draftRow)
        const sourceCandidate = ArtifactRefSchema.parse(
          storedOutput.sourceCandidate ?? draft.adoptedFromCandidate ?? draft.base,
        )
        return {
          draft,
          sourceReviewId: reviewId,
          sourceCandidate,
          output: storedOutput,
          receipt,
          replayed: true,
        }
      }

      const sourceReviewRow = this.selectReviewRequestRow(reviewId)
      if (!sourceReviewRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Review request "${reviewId}" does not exist.`,
          { details: { reason: "REVIEW_NOT_FOUND", reviewId } },
        )
      }
      if (sourceReviewRow.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Review request "${reviewId}" does not belong to project "${projectId}".`,
          { details: { reviewId, projectId } },
        )
      }
      const sourceReview = this.hydrateReviewRequestRow(sourceReviewRow)

      const approvedRow = this.db
        .prepare(
          "SELECT approved_revision FROM approved_heads WHERE artifact_id = ? AND workspace_id = ?",
        )
        .get(sourceReview.artifactId, this.workspaceId) as
        | { approved_revision: number }
        | undefined
      const currentApprovedHead: ArtifactRef | null = approvedRow
        ? {
            id: sourceReview.artifactId,
            revision: approvedRow.approved_revision,
          }
        : null

      const base: ArtifactRef = input.base
        ? ArtifactRefSchema.parse(input.base)
        : (currentApprovedHead ?? sourceReview.base)

      if (base.id !== sourceReview.artifactId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Base segmentation "${base.id}" must match source review artifact "${sourceReview.artifactId}".`,
          {
            details: {
              reviewId,
              sourceArtifactId: sourceReview.artifactId,
              baseArtifactId: base.id,
            },
          },
        )
      }

      const baseRevRow = this.db
        .prepare(
          `SELECT artifact_id, revision, project_id, kind
           FROM revisions
           WHERE artifact_id = ? AND revision = ? AND workspace_id = ?`,
        )
        .get(base.id, base.revision, this.workspaceId) as
        | {
            artifact_id: string
            revision: number
            project_id: string
            kind: string
          }
        | undefined
      if (!baseRevRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Base segmentation revision ${base.id}@${base.revision} does not exist.`,
          { details: { artifactId: base.id, revision: base.revision } },
        )
      }
      if (baseRevRow.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Base segmentation ${base.id}@${base.revision} does not belong to project "${projectId}".`,
          {
            details: {
              projectId,
              artifactId: base.id,
              revision: base.revision,
            },
          },
        )
      }
      if (baseRevRow.kind !== "segmentation") {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Base artifact ${base.id}@${base.revision} has kind "${baseRevRow.kind}", expected "segmentation".`,
        )
      }

      const existingDraft = this.selectDraftRow(requestedDraftId)
      if (existingDraft) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Draft "${requestedDraftId}" already exists.`,
          { details: { draftId: requestedDraftId } },
        )
      }

      let validatedSegments: string[] | undefined
      if (
        input.adoptedSegmentIds !== undefined &&
        input.adoptedSegmentIds.length > 0
      ) {
        const validIds = new Set(
          sourceReview.perSegmentDiffs.map((s) => s.segmentId),
        )
        validatedSegments = input.adoptedSegmentIds.map((segId) => {
          const safeSeg = assertSafeSegment(segId, "adoptedSegmentIds")
          if (!validIds.has(safeSeg)) {
            throw new CoreStoreError(
              "INVALID_ARGUMENT",
              `Segment "${safeSeg}" does not exist in source review "${reviewId}".`,
              { details: { reviewId, segmentId: safeSeg } },
            )
          }
          return safeSeg
        })
      }

      const baseApprovedRevision = currentApprovedHead?.revision ?? null
      this.db
        .prepare(
          `INSERT INTO drafts (
            draft_id, workspace_id, project_id, artifact_id,
            base_revision, base_approved_revision, head_revision,
            author_id, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
        )
        .run(
          requestedDraftId,
          this.workspaceId,
          projectId,
          base.id,
          base.revision,
          baseApprovedRevision,
          base.revision,
          actorId,
          now,
          now,
        )

      const provenanceBlob: StoredDraftProvenanceBlob = {
        adoptedFromReviewId: reviewId,
        adoptedFromCandidate: sourceReview.candidate,
        ...(validatedSegments !== undefined
          ? { adoptedSegmentIds: validatedSegments }
          : {}),
        ...(input.note !== undefined ? { adoptionNote: input.note } : {}),
      }
      this.db
        .prepare(
          `INSERT INTO workspace_meta (key, value)
           VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(
          this.draftProvenanceMetaKey(requestedDraftId),
          JSON.stringify(provenanceBlob),
        )

      const draft = DraftRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        draftId: requestedDraftId,
        workspaceId: this.workspaceId,
        projectId,
        artifactId: base.id,
        base,
        baseApproved: currentApprovedHead,
        head: base,
        authorId: actorId,
        status: "open",
        createdAt: now,
        updatedAt: now,
        adoptedFromReviewId: reviewId,
        adoptedFromCandidate: sourceReview.candidate,
        ...(validatedSegments !== undefined
          ? { adoptedSegmentIds: validatedSegments }
          : {}),
        ...(input.note !== undefined ? { adoptionNote: input.note } : {}),
      })

      const output: Record<string, unknown> = {
        schemaVersion: SCHEMA_VERSION,
        workspaceId: this.workspaceId,
        projectId,
        sourceReviewId: reviewId,
        sourceCandidate: sourceReview.candidate,
        draft,
        base: draft.base,
        baseApproved: draft.baseApproved,
        head: draft.head,
        authorId: actorId,
        ...(validatedSegments !== undefined
          ? { adoptedSegmentIds: validatedSegments }
          : {}),
      }

      this.insertOperationRowInTx({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "review.adoptToDraft",
        operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        artifactId: base.id,
        artifactRevision: base.revision,
        resultJson: JSON.stringify(output),
        createdAt: now,
        completedAt: now,
      })

      const eventPayload = {
        draftId: draft.draftId,
        sourceReviewId: reviewId,
        sourceCandidate: sourceReview.candidate,
        base: draft.base,
        baseApproved: draft.baseApproved,
        head: draft.head,
        ...(validatedSegments !== undefined
          ? { adoptedSegmentIds: validatedSegments }
          : {}),
      }
      const eventRes = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          "review.adopted_to_draft",
          operationId,
          base.id,
          base.revision,
          actorId,
          JSON.stringify(eventPayload),
          now,
        )

      this.db.exec("COMMIT;")

      emittedEvent = WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: Number(eventRes.lastInsertRowid),
        workspaceId: this.workspaceId,
        projectId,
        eventType: "review.adopted_to_draft",
        operationId,
        artifactRef: base,
        actorId,
        payload: eventPayload,
        createdAt: now,
      })

      const receipt = OperationReceiptSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        operationId,
        operationName: "review.adoptToDraft",
        operationVersion,
        workspaceId: this.workspaceId,
        projectId,
        actorId,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: base,
        result: output,
        error: null,
        replayed: false,
        createdAt: now,
        completedAt: now,
      })

      if (emittedEvent) {
        this.emitEventToListeners(emittedEvent)
      }

      return {
        draft,
        sourceReviewId: reviewId,
        sourceCandidate: sourceReview.candidate,
        output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to open partial-adoption draft in SQLite transaction.",
        { cause: err },
      )
    }
  }

  promoteVerifiedStagedAssetToCas(input: {
    readonly stagedPath: string
    readonly sha256: string
    readonly byteLength: number
    readonly mediaType: string
    readonly bindToRevision?: {
      readonly ref: ArtifactRef
      readonly role: string
    }
  }): AssetRef {
    this.assertOpen()
    if (!existsSync(input.stagedPath)) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Staged asset file is missing prior to CAS promotion.",
        { details: { expectedSha256: input.sha256 } },
      )
    }
    const stagedBytes = readFileSync(input.stagedPath)
    const stagedSha = sha256Bytes(stagedBytes)
    if (
      stagedBytes.byteLength !== input.byteLength ||
      stagedSha !== input.sha256
    ) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        "Staged asset failed SHA-256 verification prior to CAS promotion.",
        {
          details: {
            expectedSha256: input.sha256,
            actualSha256: stagedSha,
            expectedByteLength: input.byteLength,
            actualByteLength: stagedBytes.byteLength,
          },
        },
      )
    }

    const targetAssetPath = assetDiskPath(this.paths.rootDir, input.sha256)
    const targetParentDir = resolveContainedPath(
      this.paths.rootDir,
      "assets",
      "sha256",
      input.sha256.slice(0, 2),
      input.sha256.slice(2, 4),
    )
    mkdirSync(targetParentDir, { recursive: true })

    let needsWrite = true
    if (existsSync(targetAssetPath)) {
      try {
        const existingBytes = readFileSync(targetAssetPath)
        if (
          existingBytes.byteLength === input.byteLength &&
          sha256Bytes(existingBytes) === input.sha256
        ) {
          needsWrite = false
        }
      } catch {
        needsWrite = true
      }
    }

    if (needsWrite) {
      const tmpPath = join(
        targetParentDir,
        `${input.sha256}.promote-${randomUUID().replaceAll("-", "").slice(0, 12)}.tmp`,
      )
      try {
        const fd = openSync(tmpPath, "w")
        try {
          writeSync(fd, stagedBytes)
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        renameSync(tmpPath, targetAssetPath)
      } catch (err) {
        try {
          if (existsSync(tmpPath)) {
            unlinkSync(tmpPath)
          }
        } catch {
          // ignore cleanup failure
        }
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Failed to atomically promote verified staged asset into CAS.",
          { cause: err },
        )
      }
    }

    const nowIso = this.nowFn()
    const candidateAssetId = `asset-${input.sha256}`
    this.db.exec("BEGIN IMMEDIATE;")
    try {
      this.db
        .prepare(
          `INSERT INTO assets (asset_id, sha256, media_type, byte_length, created_at, verified_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(sha256) DO UPDATE SET verified_at = excluded.verified_at`,
        )
        .run(
          candidateAssetId,
          input.sha256,
          input.mediaType,
          input.byteLength,
          nowIso,
          nowIso,
        )
      const row = this.db
        .prepare(
          "SELECT asset_id, sha256, media_type, byte_length FROM assets WHERE sha256 = ?",
        )
        .get(input.sha256) as {
        asset_id: string
        sha256: string
        media_type: string
        byte_length: number
      }
      if (input.bindToRevision) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO revision_assets (artifact_id, revision, role, asset_id, media_type)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(
            input.bindToRevision.ref.id,
            input.bindToRevision.ref.revision,
            input.bindToRevision.role,
            row.asset_id,
            input.mediaType,
          )
      }
      this.db.exec("COMMIT;")
      return AssetRefSchema.parse({
        assetId: row.asset_id,
        sha256: row.sha256,
        mediaType: row.media_type,
        byteLength: row.byte_length,
      })
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to register promoted CAS asset in SQLite.",
        { cause: err },
      )
    }
  }

  recordWorkspaceEvent(params: {
    readonly projectId: string | null
    readonly eventType: string
    readonly actorId: string
    readonly artifactRef?: ArtifactRef | null
    readonly operationId?: string | null
    readonly payload: Record<string, unknown>
  }): WorkspaceEvent {
    this.assertOpen()
    const createdAt = this.nowFn()
    const eventRes = this.db
      .prepare(
        `INSERT INTO events (
          workspace_id, project_id, event_type, operation_id,
          artifact_id, artifact_revision, actor_id, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.workspaceId,
        params.projectId,
        params.eventType,
        params.operationId ?? null,
        params.artifactRef?.id ?? null,
        params.artifactRef?.revision ?? null,
        params.actorId,
        JSON.stringify(params.payload),
        createdAt,
      )
    const event = WorkspaceEventSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      sequence: Number(eventRes.lastInsertRowid),
      workspaceId: this.workspaceId,
      projectId: params.projectId,
      eventType: params.eventType,
      operationId: params.operationId ?? null,
      artifactRef: params.artifactRef ?? null,
      actorId: params.actorId,
      payload: params.payload,
      createdAt,
    })
    this.emitEventToListeners(event)
    return event
  }

  // --- Spatial Comments, Scoped Intent Grants & Replies (MS-36 / Plan §10.3, D09) ---

  private assertSchemaV5(feature: string): void {
    if (this.schemaUserVersion < 5) {
      throw new CoreStoreError(
        "UNSUPPORTED_OPERATION",
        `${feature} requires workspace schema version >= 5.`,
        { details: { schemaUserVersion: this.schemaUserVersion, requiredVersion: 5 } },
      )
    }
  }

  private assertSchemaV6(feature: string): void {
    if (this.schemaUserVersion < 6) {
      throw new CoreStoreError(
        "UNSUPPORTED_OPERATION",
        `${feature} requires workspace schema version >= 6.`,
        { details: { schemaUserVersion: this.schemaUserVersion, requiredVersion: 6 } },
      )
    }
  }

  getOperationReceiptById(operationId: string): OperationReceipt | null {
    this.assertOpen()
    const safeOpId = assertSafeSegment(operationId, "operationId")
    const cols =
      this.schemaUserVersion >= 4
        ? `operation_id, workspace_id, scope_key, project_id, actor_id, operation_name, operation_version,
           idempotency_key, input_hash, status, artifact_id, artifact_revision,
           result_json, error_json, created_at, completed_at`
        : `operation_id, workspace_id, project_id, actor_id, operation_name, operation_version,
           idempotency_key, input_hash, status, artifact_id, artifact_revision,
           result_json, error_json, created_at, completed_at`
    const row = this.db
      .prepare(
        `SELECT ${cols} FROM operations WHERE operation_id = ? AND workspace_id = ?`,
      )
      .get(safeOpId, this.workspaceId) as RawOperationRow | undefined
    return row ? this.rowToOperationReceipt(row, false) : null
  }

  private getCommentGrantSelectColumns(): string {
    return this.schemaUserVersion >= 6
      ? `grant_id, delivery_id, comment_id, workspace_id, project_id,
         intent, status, delivery_status, target_session_id,
         claimed_by_session_id, claimed_by_actor_id, claimed_at, claim_operation_id,
         replied_at, reply_id, linked_review_id, linked_evidence_refs_json,
         reassigned_count, reassigned_at, reassigned_by, previous_session_ids_json,
         cancelled_at, cancelled_by, cancel_reason,
         granted_by, target_artifact_id, target_revision,
         base_approved_artifact_id, base_approved_revision,
         allowed_segments_json, roi_ijk_json, roi_bounds_lps_json, roi_polygon_json,
         allowed_operations_json, allow_mask_write, allow_draft_create, allow_submit_review,
         note, created_at, updated_at`
      : `grant_id, delivery_id, comment_id, workspace_id, project_id,
         intent, status, delivery_status, target_session_id, granted_by,
         target_artifact_id, target_revision,
         base_approved_artifact_id, base_approved_revision,
         allowed_segments_json, roi_ijk_json, roi_bounds_lps_json, roi_polygon_json,
         allowed_operations_json, allow_mask_write, allow_draft_create, allow_submit_review,
         note, created_at, updated_at`
  }

  private getCommentReplySelectColumns(): string {
    return this.schemaUserVersion >= 6
      ? `reply_id, comment_id, grant_id, delivery_id, session_id, workspace_id, project_id,
         author_id, message, observation_ids_json, evidence_refs_json,
         candidate_artifact_id, candidate_revision, review_id,
         no_change_needed, created_at`
      : `reply_id, comment_id, grant_id, workspace_id, project_id,
         author_id, message, observation_ids_json,
         candidate_artifact_id, candidate_revision, review_id,
         no_change_needed, created_at`
  }

  private insertOperationReceiptRow(params: {
    readonly operationId: string
    readonly scopeKey: string
    readonly projectId: string
    readonly actorId: string
    readonly operationName: string
    readonly operationVersion: string
    readonly idempotencyKey: string
    readonly inputHash: string
    readonly status: "succeeded"
    readonly artifactRef: ArtifactRef | null
    readonly result: Record<string, unknown>
    readonly createdAt: string
    readonly completedAt: string
  }): OperationReceipt {
    this.insertOperationRowInTx({
      operationId: params.operationId,
      scopeKey: params.scopeKey,
      projectId: params.projectId,
      actorId: params.actorId,
      operationName: params.operationName,
      operationVersion: params.operationVersion,
      idempotencyKey: params.idempotencyKey,
      inputHash: params.inputHash,
      artifactId: params.artifactRef?.id ?? null,
      artifactRevision: params.artifactRef?.revision ?? null,
      resultJson: JSON.stringify(params.result),
      createdAt: params.createdAt,
      completedAt: params.completedAt,
    })
    return OperationReceiptSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      operationId: params.operationId,
      operationName: params.operationName,
      operationVersion: params.operationVersion,
      workspaceId: this.workspaceId,
      projectId: params.projectId,
      actorId: params.actorId,
      idempotencyKey: params.idempotencyKey,
      inputHash: params.inputHash,
      status: params.status,
      artifactRef: params.artifactRef,
      result: params.result,
      error: null,
      replayed: false,
      createdAt: params.createdAt,
      completedAt: params.completedAt,
    })
  }

  private hydrateCommentRow(row: RawCommentRow): SpatialCommentRecord {
    const segmentIds = JSON.parse(row.segment_ids_json) as string[]
    const anchor = SpatialAnchorSchema.parse(JSON.parse(row.anchor_json))
    const observation = row.observation_json
      ? CommentObservationRefSchema.parse(JSON.parse(row.observation_json))
      : null
    return SpatialCommentRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      commentId: row.comment_id,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      volume: { id: row.volume_artifact_id, revision: row.volume_revision },
      target:
        row.target_artifact_id !== null && row.target_revision !== null
          ? { id: row.target_artifact_id, revision: row.target_revision }
          : null,
      segmentId: segmentIds.length > 0 ? segmentIds[0] : null,
      segmentIds,
      frameId: row.frame_id,
      anchor,
      observation,
      message: row.message,
      authorId: row.author_id,
      intent: CommentIntentSchema.parse(row.intent),
      status: CommentStatusSchema.parse(row.status),
      resolvedBy: row.resolved_by,
      resolvedAt: row.resolved_at,
      resolutionNote: row.resolution_note,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })
  }

  private hydrateCommentGrantRow(row: RawCommentGrantRow): CommentGrantRecord {
    const allowedSegments = JSON.parse(row.allowed_segments_json) as string[]
    const roiIjk = row.roi_ijk_json
      ? MaskBboxXYZHalfOpenSchema.parse(JSON.parse(row.roi_ijk_json))
      : null
    const roiBoundsLPS = row.roi_bounds_lps_json
      ? PhysicalBoundsLPSSchema.parse(JSON.parse(row.roi_bounds_lps_json))
      : null
    const roiPolygon = row.roi_polygon_json
      ? CommentRoiPolygonConstraintSchema.parse(JSON.parse(row.roi_polygon_json))
      : null
    const allowedOperations = JSON.parse(row.allowed_operations_json) as string[]
    const linkedEvidenceRefs = row.linked_evidence_refs_json
      ? (JSON.parse(row.linked_evidence_refs_json) as unknown[]).map((ref) =>
          CommentEvidenceRefSchema.parse(ref),
        )
      : []
    const previousSessionIds = row.previous_session_ids_json
      ? (JSON.parse(row.previous_session_ids_json) as string[])
      : []
    return CommentGrantRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      grantId: row.grant_id,
      deliveryId: row.delivery_id,
      commentId: row.comment_id,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      intent: CommentDispatchIntentSchema.parse(row.intent),
      status: CommentGrantStatusSchema.parse(row.status),
      deliveryStatus: CommentDeliveryStatusSchema.parse(row.delivery_status),
      targetSessionId: row.target_session_id,
      claimedBySessionId: row.claimed_by_session_id ?? null,
      claimedByActorId: row.claimed_by_actor_id ?? null,
      claimedAt: row.claimed_at ?? null,
      claimOperationId: row.claim_operation_id ?? null,
      repliedAt: row.replied_at ?? null,
      replyId: row.reply_id ?? null,
      linkedReviewId: row.linked_review_id ?? null,
      linkedEvidenceRefs,
      reassignedCount: row.reassigned_count ?? 0,
      reassignedAt: row.reassigned_at ?? null,
      reassignedBy: row.reassigned_by ?? null,
      previousSessionIds,
      cancelledAt: row.cancelled_at ?? null,
      cancelledBy: row.cancelled_by ?? null,
      cancelReason: row.cancel_reason ?? null,
      grantedBy: row.granted_by,
      target:
        row.target_artifact_id !== null && row.target_revision !== null
          ? { id: row.target_artifact_id, revision: row.target_revision }
          : null,
      baseApprovedAtGrant:
        row.base_approved_artifact_id !== null &&
        row.base_approved_revision !== null
          ? {
              id: row.base_approved_artifact_id,
              revision: row.base_approved_revision,
            }
          : null,
      allowedSegments,
      roiIjk,
      roiBoundsLPS,
      roiPolygon,
      allowedOperations,
      allowMaskWrite: row.allow_mask_write === 1,
      allowDraftCreate: row.allow_draft_create === 1,
      allowSubmitReview: row.allow_submit_review === 1,
      allowReviewVerdict: false,
      ...(row.note !== null ? { note: row.note } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })
  }

  private hydrateCommentDeliveryFromGrant(
    grant: CommentGrantRecord,
  ): CommentDeliveryRecord {
    let linkedCandidate: ArtifactRef | null = null
    let noChangeConclusion = false
    if (grant.replyId) {
      const replyRow = this.selectCommentReplyRow(grant.replyId)
      if (replyRow) {
        if (
          replyRow.candidate_artifact_id !== null &&
          replyRow.candidate_revision !== null
        ) {
          linkedCandidate = {
            id: replyRow.candidate_artifact_id,
            revision: replyRow.candidate_revision,
          }
        }
        noChangeConclusion = replyRow.no_change_needed === 1
      }
    }
    return CommentDeliveryRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      deliveryId: grant.deliveryId,
      grantId: grant.grantId,
      commentId: grant.commentId,
      workspaceId: grant.workspaceId,
      projectId: grant.projectId,
      intent: grant.intent,
      grantStatus: grant.status,
      deliveryStatus: grant.deliveryStatus,
      targetSessionId: grant.targetSessionId,
      claimedBySessionId: grant.claimedBySessionId,
      claimedByActorId: grant.claimedByActorId,
      claimedAt: grant.claimedAt,
      claimOperationId: grant.claimOperationId,
      repliedAt: grant.repliedAt,
      replyId: grant.replyId,
      linkedCandidate,
      linkedReviewId: grant.linkedReviewId,
      linkedEvidenceRefs: grant.linkedEvidenceRefs,
      noChangeConclusion,
      reassignedCount: grant.reassignedCount,
      reassignedAt: grant.reassignedAt,
      reassignedBy: grant.reassignedBy,
      previousSessionIds: grant.previousSessionIds,
      cancelledAt: grant.cancelledAt,
      cancelledBy: grant.cancelledBy,
      cancelReason: grant.cancelReason,
      dispatchedBy: grant.grantedBy,
      createdAt: grant.createdAt,
      updatedAt: grant.updatedAt,
    })
  }

  private hydrateCommentReplyRow(row: RawCommentReplyRow): CommentReplyRecord {
    const observationIds = JSON.parse(row.observation_ids_json) as string[]
    const evidenceRefs = row.evidence_refs_json
      ? (JSON.parse(row.evidence_refs_json) as unknown[]).map((ref) =>
          CommentEvidenceRefSchema.parse(ref),
        )
      : []
    return CommentReplyRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      replyId: row.reply_id,
      commentId: row.comment_id,
      grantId: row.grant_id,
      deliveryId: row.delivery_id ?? null,
      sessionId: row.session_id ?? null,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      authorId: row.author_id,
      message: row.message,
      observationIds,
      evidenceRefs,
      candidate:
        row.candidate_artifact_id !== null && row.candidate_revision !== null
          ? { id: row.candidate_artifact_id, revision: row.candidate_revision }
          : null,
      reviewId: row.review_id,
      noChangeNeeded: row.no_change_needed === 1,
      createdAt: row.created_at,
    })
  }

  private selectCommentRow(commentId: string): RawCommentRow | undefined {
    return this.db
      .prepare(
        `SELECT comment_id, workspace_id, project_id,
                volume_artifact_id, volume_revision,
                target_artifact_id, target_revision,
                segment_ids_json, frame_id, anchor_kind, anchor_json,
                observation_json, message, author_id, intent, status,
                resolved_by, resolved_at, resolution_note, created_at, updated_at
         FROM comments
         WHERE comment_id = ? AND workspace_id = ?`,
      )
      .get(commentId, this.workspaceId) as RawCommentRow | undefined
  }

  private selectCommentGrantRow(grantId: string): RawCommentGrantRow | undefined {
    return this.db
      .prepare(
        `SELECT ${this.getCommentGrantSelectColumns()}
         FROM comment_grants
         WHERE grant_id = ? AND workspace_id = ?`,
      )
      .get(grantId, this.workspaceId) as RawCommentGrantRow | undefined
  }

  private selectCommentGrantRowByDeliveryId(
    deliveryId: string,
  ): RawCommentGrantRow | undefined {
    return this.db
      .prepare(
        `SELECT ${this.getCommentGrantSelectColumns()}
         FROM comment_grants
         WHERE delivery_id = ? AND workspace_id = ?`,
      )
      .get(deliveryId, this.workspaceId) as RawCommentGrantRow | undefined
  }

  private selectCommentReplyRow(replyId: string): RawCommentReplyRow | undefined {
    return this.db
      .prepare(
        `SELECT ${this.getCommentReplySelectColumns()}
         FROM comment_replies
         WHERE reply_id = ? AND workspace_id = ?`,
      )
      .get(replyId, this.workspaceId) as RawCommentReplyRow | undefined
  }

  getComment(commentId: string): SpatialCommentRecord | null {
    this.assertOpen()
    if (this.schemaUserVersion < 5) return null
    const safeId = assertSafeSegment(commentId, "commentId")
    const row = this.selectCommentRow(safeId)
    return row ? this.hydrateCommentRow(row) : null
  }

  listComments(filter?: {
    projectId?: string
    volumeId?: string
    targetId?: string
    segmentId?: string
    intent?: CommentIntent
    status?: CommentStatus
  }): SpatialCommentRecord[] {
    this.assertOpen()
    if (this.schemaUserVersion < 5) return []
    const clauses: string[] = ["workspace_id = ?"]
    const params: string[] = [this.workspaceId]
    if (filter?.projectId) {
      clauses.push("project_id = ?")
      params.push(assertSafeSegment(filter.projectId, "projectId"))
    }
    if (filter?.volumeId) {
      clauses.push("volume_artifact_id = ?")
      params.push(assertSafeSegment(filter.volumeId, "volumeId"))
    }
    if (filter?.targetId) {
      clauses.push("target_artifact_id = ?")
      params.push(assertSafeSegment(filter.targetId, "targetId"))
    }
    if (filter?.intent) {
      clauses.push("intent = ?")
      params.push(CommentIntentSchema.parse(filter.intent))
    }
    if (filter?.status) {
      clauses.push("status = ?")
      params.push(CommentStatusSchema.parse(filter.status))
    }
    const rows = this.db
      .prepare(
        `SELECT comment_id, workspace_id, project_id,
                volume_artifact_id, volume_revision,
                target_artifact_id, target_revision,
                segment_ids_json, frame_id, anchor_kind, anchor_json,
                observation_json, message, author_id, intent, status,
                resolved_by, resolved_at, resolution_note, created_at, updated_at
         FROM comments
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at ASC, comment_id ASC`,
      )
      .all(...params) as unknown as RawCommentRow[]

    const hydrated = rows.map((row) => this.hydrateCommentRow(row))
    if (filter?.segmentId) {
      const safeSeg = assertSafeSegment(filter.segmentId, "segmentId")
      return hydrated.filter((c) => c.segmentIds.includes(safeSeg))
    }
    return hydrated
  }

  getCommentGrant(grantId: string): CommentGrantRecord | null {
    this.assertOpen()
    if (this.schemaUserVersion < 5) return null
    const safeId = assertSafeSegment(grantId, "grantId")
    const row = this.selectCommentGrantRow(safeId)
    return row ? this.hydrateCommentGrantRow(row) : null
  }

  getCommentGrantByDeliveryId(deliveryId: string): CommentGrantRecord | null {
    this.assertOpen()
    if (this.schemaUserVersion < 5) return null
    const safeId = assertSafeSegment(deliveryId, "deliveryId")
    const row = this.selectCommentGrantRowByDeliveryId(safeId)
    return row ? this.hydrateCommentGrantRow(row) : null
  }

  getCommentDelivery(deliveryId: string): CommentDeliveryRecord | null {
    this.assertOpen()
    if (this.schemaUserVersion < 5) return null
    const safeId = assertSafeSegment(deliveryId, "deliveryId")
    const row = this.selectCommentGrantRowByDeliveryId(safeId)
    if (!row) return null
    return this.hydrateCommentDeliveryFromGrant(this.hydrateCommentGrantRow(row))
  }

  listCommentGrants(commentId: string): CommentGrantRecord[] {
    this.assertOpen()
    if (this.schemaUserVersion < 5) return []
    const safeId = assertSafeSegment(commentId, "commentId")
    const rows = this.db
      .prepare(
        `SELECT ${this.getCommentGrantSelectColumns()}
         FROM comment_grants
         WHERE comment_id = ? AND workspace_id = ?
         ORDER BY created_at ASC, grant_id ASC`,
      )
      .all(safeId, this.workspaceId) as unknown as RawCommentGrantRow[]
    return rows.map((row) => this.hydrateCommentGrantRow(row))
  }

  listCommentDeliveries(filter?: {
    projectId?: string
    commentId?: string
    deliveryStatus?: CommentDeliveryStatus
    targetSessionId?: string
    claimedBySessionId?: string
    unassignedOnly?: boolean
    intent?: CommentDispatchIntent
    grantId?: string
  }): Array<{
    readonly delivery: CommentDeliveryRecord
    readonly grant: CommentGrantRecord
  }> {
    this.assertOpen()
    if (this.schemaUserVersion < 5) return []
    const clauses: string[] = ["workspace_id = ?"]
    const params: string[] = [this.workspaceId]
    if (filter?.projectId) {
      clauses.push("project_id = ?")
      params.push(assertSafeSegment(filter.projectId, "projectId"))
    }
    if (filter?.commentId) {
      clauses.push("comment_id = ?")
      params.push(assertSafeSegment(filter.commentId, "commentId"))
    }
    if (filter?.deliveryStatus) {
      clauses.push("delivery_status = ?")
      params.push(CommentDeliveryStatusSchema.parse(filter.deliveryStatus))
    }
    if (filter?.targetSessionId) {
      clauses.push("target_session_id = ?")
      params.push(assertSafeSegment(filter.targetSessionId, "targetSessionId"))
    }
    if (filter?.unassignedOnly) {
      clauses.push("target_session_id IS NULL")
    }
    if (filter?.claimedBySessionId && this.schemaUserVersion >= 6) {
      clauses.push("claimed_by_session_id = ?")
      params.push(
        assertSafeSegment(filter.claimedBySessionId, "claimedBySessionId"),
      )
    }
    if (filter?.intent) {
      clauses.push("intent = ?")
      params.push(CommentDispatchIntentSchema.parse(filter.intent))
    }
    if (filter?.grantId) {
      clauses.push("grant_id = ?")
      params.push(assertSafeSegment(filter.grantId, "grantId"))
    }
    const rows = this.db
      .prepare(
        `SELECT ${this.getCommentGrantSelectColumns()}
         FROM comment_grants
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at ASC, delivery_id ASC`,
      )
      .all(...params) as unknown as RawCommentGrantRow[]
    return rows.map((row) => {
      const grant = this.hydrateCommentGrantRow(row)
      const delivery = this.hydrateCommentDeliveryFromGrant(grant)
      return { delivery, grant }
    })
  }

  listCommentReplies(commentId: string): CommentReplyRecord[] {
    this.assertOpen()
    if (this.schemaUserVersion < 5) return []
    const safeId = assertSafeSegment(commentId, "commentId")
    const rows = this.db
      .prepare(
        `SELECT ${this.getCommentReplySelectColumns()}
         FROM comment_replies
         WHERE comment_id = ? AND workspace_id = ?
         ORDER BY created_at ASC, reply_id ASC`,
      )
      .all(safeId, this.workspaceId) as unknown as RawCommentReplyRow[]
    return rows.map((row) => this.hydrateCommentReplyRow(row))
  }

  listCommentRepliesByDelivery(
    deliveryId: string,
    grantId?: string | null,
  ): CommentReplyRecord[] {
    this.assertOpen()
    if (this.schemaUserVersion < 5) return []
    const safeDeliveryId = assertSafeSegment(deliveryId, "deliveryId")
    if (this.schemaUserVersion >= 6) {
      const rows = grantId
        ? (this.db
            .prepare(
              `SELECT ${this.getCommentReplySelectColumns()}
               FROM comment_replies
               WHERE workspace_id = ? AND (delivery_id = ? OR grant_id = ?)
               ORDER BY created_at ASC, reply_id ASC`,
            )
            .all(
              this.workspaceId,
              safeDeliveryId,
              assertSafeSegment(grantId, "grantId"),
            ) as unknown as RawCommentReplyRow[])
        : (this.db
            .prepare(
              `SELECT ${this.getCommentReplySelectColumns()}
               FROM comment_replies
               WHERE workspace_id = ? AND delivery_id = ?
               ORDER BY created_at ASC, reply_id ASC`,
            )
            .all(this.workspaceId, safeDeliveryId) as unknown as RawCommentReplyRow[])
      return rows.map((row) => this.hydrateCommentReplyRow(row))
    }
    if (!grantId) return []
    const rows = this.db
      .prepare(
        `SELECT ${this.getCommentReplySelectColumns()}
         FROM comment_replies
         WHERE workspace_id = ? AND grant_id = ?
         ORDER BY created_at ASC, reply_id ASC`,
      )
      .all(
        this.workspaceId,
        assertSafeSegment(grantId, "grantId"),
      ) as unknown as RawCommentReplyRow[]
    return rows.map((row) => this.hydrateCommentReplyRow(row))
  }

  computeCommentSideEffects(commentId: string): CommentSideEffectSummary {
    this.assertOpen()
    if (this.schemaUserVersion < 5) {
      return CommentSideEffectSummarySchema.parse({
        dispatchCount: 0,
        activeGrantCount: 0,
        modelCallCount: 0,
        maskWriteCount: 0,
        replyCount: 0,
      })
    }
    const safeId = assertSafeSegment(commentId, "commentId")
    const grantStats = this.db
      .prepare(
        `SELECT COUNT(*) AS total_count,
                SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_count
         FROM comment_grants
         WHERE comment_id = ? AND workspace_id = ?`,
      )
      .get(safeId, this.workspaceId) as
      | { total_count: number; active_count: number | null }
      | undefined

    const replyStats = this.db
      .prepare(
        `SELECT COUNT(*) AS reply_count
         FROM comment_replies
         WHERE comment_id = ? AND workspace_id = ?`,
      )
      .get(safeId, this.workspaceId) as { reply_count: number } | undefined

    // Count mask edits committed on drafts linked to this comment (draft.head_revision > draft.base_revision)
    const draftRows = this.db
      .prepare(
        `SELECT draft_id, base_revision, head_revision
         FROM drafts
         WHERE comment_id = ? AND workspace_id = ?`,
      )
      .all(safeId, this.workspaceId) as Array<{
      draft_id: string
      base_revision: number
      head_revision: number
    }>

    let maskWriteCount = 0
    for (const d of draftRows) {
      if (d.head_revision !== d.base_revision) {
        const revRow = this.db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM operations
             WHERE workspace_id = ?
               AND status = 'succeeded'
               AND operation_name IN (
                 'annotation.applyStroke',
                 'annotation.applyContour',
                 'segmentation.applyPatch',
                 'segmentation.morphology',
                 'segmentation.filterIslands',
                 'segmentation.interpolate',
                 'segmentation.regionGrow',
                 'history.restore'
               )
               AND result_json LIKE ?`,
          )
          .get(this.workspaceId, `%"draftId":"${d.draft_id}"%`) as
          | { cnt: number }
          | undefined
        maskWriteCount += Math.max(1, revRow?.cnt ?? 0)
      }
    }

    return CommentSideEffectSummarySchema.parse({
      dispatchCount: grantStats?.total_count ?? 0,
      activeGrantCount: grantStats?.active_count ?? 0,
      modelCallCount: 0,
      maskWriteCount,
      replyCount: replyStats?.reply_count ?? 0,
    })
  }

  createComment(input: CreateCommentStoreInput): CreateCommentStoreResult {
    this.assertOpen()
    this.assertSchemaV5("Spatial comments")
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
      )
    }
    const commentId = input.commentId
      ? assertSafeSegment(input.commentId, "commentId")
      : `cmt-${randomUUID().replaceAll("-", "").slice(0, 14)}`
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "comment.create",
        idempotencyKey,
      })
      if (existingReceipt) {
        this.db.exec("ROLLBACK;")
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "comment.create" was already used with different input parameters.`,
            {
              details: {
                operationId: "comment.create",
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const receipt = this.rowToOperationReceipt(existingReceipt, true)
        const storedOutput = (receipt.result ?? {}) as Record<string, unknown>
        const storedCommentId =
          typeof (storedOutput.comment as { commentId?: unknown } | undefined)
            ?.commentId === "string"
            ? (storedOutput.comment as { commentId: string }).commentId
            : commentId
        const commentRow = this.selectCommentRow(storedCommentId)
        if (!commentRow) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Spatial comment "${storedCommentId}" referenced by stored receipt does not exist.`,
          )
        }
        return {
          comment: this.hydrateCommentRow(commentRow),
          output: storedOutput,
          receipt,
          replayed: true,
        }
      }

      if (this.selectCommentRow(commentId)) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Spatial comment "${commentId}" already exists.`,
          { details: { commentId } },
        )
      }

      this.db
        .prepare(
          `INSERT INTO comments (
            comment_id, workspace_id, project_id,
            volume_artifact_id, volume_revision,
            target_artifact_id, target_revision,
            segment_ids_json, frame_id, anchor_kind, anchor_json,
            observation_json, message, author_id, intent, status,
            resolved_by, resolved_at, resolution_note, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'note', 'open', NULL, NULL, NULL, ?, ?)`,
        )
        .run(
          commentId,
          this.workspaceId,
          projectId,
          input.volume.id,
          input.volume.revision,
          input.target?.id ?? null,
          input.target?.revision ?? null,
          JSON.stringify([...input.segmentIds]),
          input.frameId,
          input.anchor.kind,
          JSON.stringify(input.anchor),
          input.observation ? JSON.stringify(input.observation) : null,
          input.message,
          actorId,
          now,
          now,
        )

      const comment = SpatialCommentRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        commentId,
        workspaceId: this.workspaceId,
        projectId,
        volume: input.volume,
        target: input.target,
        segmentId: input.segmentIds.length > 0 ? input.segmentIds[0] : null,
        segmentIds: [...input.segmentIds],
        frameId: input.frameId,
        anchor: input.anchor,
        observation: input.observation,
        message: input.message,
        authorId: actorId,
        intent: "note",
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        resolutionNote: null,
        createdAt: now,
        updatedAt: now,
      })

      const sideEffects = CommentSideEffectSummarySchema.parse({
        dispatchCount: 0,
        activeGrantCount: 0,
        modelCallCount: 0,
        maskWriteCount: 0,
        replyCount: 0,
      })

      const output = input.buildOutput(comment, sideEffects)
      const receipt = this.insertOperationReceiptRow({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "comment.create",
        operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: input.target ?? input.volume,
        result: output,
        createdAt: now,
        completedAt: now,
      })

      const eventRes = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          "comment.created",
          operationId,
          input.target?.id ?? input.volume.id,
          input.target?.revision ?? input.volume.revision,
          actorId,
          JSON.stringify({
            commentId,
            intent: "note",
            anchorKind: input.anchor.kind,
            volume: input.volume,
            target: input.target,
            segmentIds: [...input.segmentIds],
          }),
          now,
        )

      emittedEvent = WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: Number(eventRes.lastInsertRowid),
        workspaceId: this.workspaceId,
        projectId,
        eventType: "comment.created",
        operationId,
        artifactRef: input.target ?? input.volume,
        actorId,
        payload: {
          commentId,
          intent: "note",
          anchorKind: input.anchor.kind,
          volume: input.volume,
          target: input.target,
          segmentIds: [...input.segmentIds],
        },
        createdAt: now,
      })

      this.db.exec("COMMIT;")
      this.emitEventToListeners(emittedEvent)
      return { comment, output, receipt, replayed: false }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to persist spatial comment in SQLite.",
        { cause: err },
      )
    }
  }

  createCommentGrant(
    input: CreateCommentGrantStoreInput,
  ): CreateCommentGrantStoreResult {
    this.assertOpen()
    this.assertSchemaV5("Spatial comment dispatch grants")
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const commentId = assertSafeSegment(input.commentId, "commentId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
      )
    }
    const grantId = input.grantId
      ? assertSafeSegment(input.grantId, "grantId")
      : `cgrant-${randomUUID().replaceAll("-", "").slice(0, 14)}`
    const deliveryId = input.deliveryId
      ? assertSafeSegment(input.deliveryId, "deliveryId")
      : `cdeliv-${randomUUID().replaceAll("-", "").slice(0, 14)}`
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "comment.send",
        idempotencyKey,
      })
      if (existingReceipt) {
        this.db.exec("ROLLBACK;")
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "comment.send" was already used with different input parameters.`,
            {
              details: {
                operationId: "comment.send",
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const receipt = this.rowToOperationReceipt(existingReceipt, true)
        const storedOutput = (receipt.result ?? {}) as Record<string, unknown>
        const storedGrantId =
          typeof (storedOutput.grant as { grantId?: unknown } | undefined)
            ?.grantId === "string"
            ? (storedOutput.grant as { grantId: string }).grantId
            : grantId
        const grantRow = this.selectCommentGrantRow(storedGrantId)
        const commentRow = this.selectCommentRow(commentId)
        if (!grantRow || !commentRow) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Comment grant "${storedGrantId}" referenced by stored receipt does not exist.`,
          )
        }
        const hydratedGrant = this.hydrateCommentGrantRow(grantRow)
        return {
          comment: this.hydrateCommentRow(commentRow),
          grant: hydratedGrant,
          delivery: this.hydrateCommentDeliveryFromGrant(hydratedGrant),
          output: storedOutput,
          receipt,
          replayed: true,
        }
      }

      const commentRow = this.selectCommentRow(commentId)
      if (!commentRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Spatial comment "${commentId}" does not exist.`,
          { details: { commentId } },
        )
      }
      if (commentRow.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Spatial comment "${commentId}" does not belong to project "${projectId}".`,
          { details: { commentId, projectId } },
        )
      }
      if (this.selectCommentGrantRow(grantId)) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Comment grant "${grantId}" already exists.`,
          { details: { grantId } },
        )
      }

      const existingDelivery = this.db
        .prepare(
          "SELECT grant_id FROM comment_grants WHERE delivery_id = ?",
        )
        .get(deliveryId) as { grant_id: string } | undefined
      if (existingDelivery) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Delivery "${deliveryId}" already exists on grant "${existingDelivery.grant_id}".`,
          { details: { deliveryId, existingGrantId: existingDelivery.grant_id } },
        )
      }

      this.db
        .prepare(
          `INSERT INTO comment_grants (
            grant_id, delivery_id, comment_id, workspace_id, project_id,
            intent, status, delivery_status, target_session_id, granted_by,
            target_artifact_id, target_revision,
            base_approved_artifact_id, base_approved_revision,
            allowed_segments_json, roi_ijk_json, roi_bounds_lps_json, roi_polygon_json,
            allowed_operations_json, allow_mask_write, allow_draft_create, allow_submit_review,
            note, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'active', 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          grantId,
          deliveryId,
          commentId,
          this.workspaceId,
          projectId,
          input.intent,
          input.targetSessionId,
          actorId,
          input.target?.id ?? null,
          input.target?.revision ?? null,
          input.baseApprovedAtGrant?.id ?? null,
          input.baseApprovedAtGrant?.revision ?? null,
          JSON.stringify([...input.allowedSegments]),
          input.roiIjk ? JSON.stringify(input.roiIjk) : null,
          input.roiBoundsLPS ? JSON.stringify(input.roiBoundsLPS) : null,
          input.roiPolygon ? JSON.stringify(input.roiPolygon) : null,
          JSON.stringify([...input.allowedOperations]),
          input.allowMaskWrite ? 1 : 0,
          input.allowDraftCreate ? 1 : 0,
          input.allowSubmitReview ? 1 : 0,
          input.note ?? null,
          now,
          now,
        )

      // Update comment's latest dispatched intent (note -> ask -> edit, never silently widening ask without explicit edit grant)
      this.db
        .prepare(
          `UPDATE comments SET intent = ?, updated_at = ? WHERE comment_id = ?`,
        )
        .run(input.intent, now, commentId)

      const updatedCommentRow = this.selectCommentRow(commentId)!
      const comment = this.hydrateCommentRow(updatedCommentRow)
      const grant = this.hydrateCommentGrantRow(this.selectCommentGrantRow(grantId)!)
      const delivery = this.hydrateCommentDeliveryFromGrant(grant)
      const sideEffects = this.computeCommentSideEffects(commentId)

      const output = input.buildOutput(comment, grant, delivery, sideEffects)
      const receipt = this.insertOperationReceiptRow({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "comment.send",
        operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: input.target ?? comment.volume,
        result: output,
        createdAt: now,
        completedAt: now,
      })

      const eventPayload = {
        commentId,
        grantId,
        deliveryId,
        deliveryStatus: "pending",
        targetSessionId: input.targetSessionId,
        intent: input.intent,
        allowMaskWrite: input.allowMaskWrite,
        allowedSegments: [...input.allowedSegments],
        roiIjk: input.roiIjk,
      }

      const eventRes = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          "comment.sent",
          operationId,
          input.target?.id ?? comment.volume.id,
          input.target?.revision ?? comment.volume.revision,
          actorId,
          JSON.stringify(eventPayload),
          now,
        )

      emittedEvent = WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: Number(eventRes.lastInsertRowid),
        workspaceId: this.workspaceId,
        projectId,
        eventType: "comment.sent",
        operationId,
        artifactRef: input.target ?? comment.volume,
        actorId,
        payload: eventPayload,
        createdAt: now,
      })

      this.db.exec("COMMIT;")
      this.emitEventToListeners(emittedEvent)
      return { comment, grant, delivery, output, receipt, replayed: false }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to persist spatial comment grant in SQLite.",
        { cause: err },
      )
    }
  }

  createCommentReply(
    input: CreateCommentReplyStoreInput,
  ): CreateCommentReplyStoreResult {
    this.assertOpen()
    this.assertSchemaV5("Spatial comment replies")
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const commentId = assertSafeSegment(input.commentId, "commentId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
      )
    }
    const replyId = input.replyId
      ? assertSafeSegment(input.replyId, "replyId")
      : `creply-${randomUUID().replaceAll("-", "").slice(0, 14)}`
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "comment.reply",
        idempotencyKey,
      })
      if (existingReceipt) {
        this.db.exec("ROLLBACK;")
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "comment.reply" was already used with different input parameters.`,
            {
              details: {
                operationId: "comment.reply",
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const receipt = this.rowToOperationReceipt(existingReceipt, true)
        const storedOutput = (receipt.result ?? {}) as Record<string, unknown>
        const storedReply = CommentReplyRecordSchema.parse(storedOutput.reply)
        const storedDelivery =
          storedOutput.delivery !== undefined && storedOutput.delivery !== null
            ? CommentDeliveryRecordSchema.parse(storedOutput.delivery)
            : storedReply.deliveryId
              ? this.getCommentDelivery(storedReply.deliveryId)
              : null
        return {
          reply: storedReply,
          delivery: storedDelivery,
          output: storedOutput,
          receipt,
          replayed: true,
        }
      }

      const commentRow = this.selectCommentRow(commentId)
      if (!commentRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Spatial comment "${commentId}" does not exist.`,
          { details: { commentId } },
        )
      }
      if (commentRow.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Spatial comment "${commentId}" does not belong to project "${projectId}".`,
          { details: { commentId, projectId } },
        )
      }

      const existingReply = this.db
        .prepare("SELECT reply_id FROM comment_replies WHERE reply_id = ?")
        .get(replyId) as { reply_id: string } | undefined
      if (existingReply) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Comment reply "${replyId}" already exists.`,
          { details: { replyId } },
        )
      }

      // Resolve and enforce delivery lifecycle atomically inside BEGIN IMMEDIATE
      let resolvedGrantRow: RawCommentGrantRow | undefined
      if (input.deliveryId) {
        resolvedGrantRow = this.selectCommentGrantRowByDeliveryId(
          assertSafeSegment(input.deliveryId, "deliveryId"),
        )
        if (!resolvedGrantRow) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Comment delivery "${input.deliveryId}" does not exist.`,
            { details: { reason: "DELIVERY_NOT_FOUND", deliveryId: input.deliveryId } },
          )
        }
        if (input.grantId && resolvedGrantRow.grant_id !== input.grantId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Comment delivery "${input.deliveryId}" belongs to grant "${resolvedGrantRow.grant_id}", not "${input.grantId}".`,
            {
              details: {
                reason: "COMMENT_GRANT_MISMATCH",
                deliveryId: input.deliveryId,
                expectedGrantId: resolvedGrantRow.grant_id,
              },
            },
          )
        }
      } else if (input.grantId) {
        resolvedGrantRow = this.selectCommentGrantRow(
          assertSafeSegment(input.grantId, "grantId"),
        )
        if (!resolvedGrantRow) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Comment grant "${input.grantId}" does not exist.`,
            { details: { reason: "COMMENT_GRANT_NOT_FOUND", grantId: input.grantId } },
          )
        }
      }

      const effectiveGrantId = resolvedGrantRow?.grant_id ?? input.grantId
      const effectiveDeliveryId = resolvedGrantRow?.delivery_id ?? input.deliveryId
      const effectiveSessionId = input.sessionId
        ? assertSafeSegment(input.sessionId, "sessionId")
        : null

      if (resolvedGrantRow) {
        if (resolvedGrantRow.project_id !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Comment delivery "${resolvedGrantRow.delivery_id}" does not belong to project "${projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_DELIVERY",
                deliveryId: resolvedGrantRow.delivery_id,
                projectId,
              },
            },
          )
        }
        if (resolvedGrantRow.comment_id !== commentId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Comment delivery "${resolvedGrantRow.delivery_id}" is bound to comment "${resolvedGrantRow.comment_id}", not "${commentId}".`,
            {
              details: {
                reason: "COMMENT_GRANT_MISMATCH",
                deliveryId: resolvedGrantRow.delivery_id,
                expectedCommentId: resolvedGrantRow.comment_id,
              },
            },
          )
        }
        if (
          resolvedGrantRow.delivery_status === "cancelled" ||
          resolvedGrantRow.status === "revoked"
        ) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Comment delivery "${resolvedGrantRow.delivery_id}" has been cancelled and cannot accept replies.`,
            {
              details: {
                reason: "DELIVERY_CANCELLED",
                deliveryId: resolvedGrantRow.delivery_id,
                grantId: resolvedGrantRow.grant_id,
                deliveryStatus: resolvedGrantRow.delivery_status,
                cancelledAt: resolvedGrantRow.cancelled_at ?? null,
              },
            },
          )
        }
        if (resolvedGrantRow.delivery_status === "replied") {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Comment delivery "${resolvedGrantRow.delivery_id}" already has a recorded reply ("${resolvedGrantRow.reply_id ?? "unknown"}").`,
            {
              details: {
                reason: "DELIVERY_ALREADY_REPLIED",
                deliveryId: resolvedGrantRow.delivery_id,
                grantId: resolvedGrantRow.grant_id,
                existingReplyId: resolvedGrantRow.reply_id ?? null,
                repliedAt: resolvedGrantRow.replied_at ?? null,
              },
            },
          )
        }
        if (resolvedGrantRow.delivery_status === "claimed") {
          const claimedSess = resolvedGrantRow.claimed_by_session_id ?? null
          const claimedActor = resolvedGrantRow.claimed_by_actor_id ?? null
          if (claimedSess !== null && effectiveSessionId !== claimedSess) {
            throw new CoreStoreError(
              "REVISION_CONFLICT",
              effectiveSessionId === null
                ? `Comment delivery "${resolvedGrantRow.delivery_id}" was claimed by session "${claimedSess}"; reply must provide matching sessionId.`
                : `Comment delivery "${resolvedGrantRow.delivery_id}" was claimed by session "${claimedSess}", not "${effectiveSessionId}".`,
              {
                details: {
                  reason: "DELIVERY_SESSION_MISMATCH",
                  deliveryId: resolvedGrantRow.delivery_id,
                  grantId: resolvedGrantRow.grant_id,
                  claimedBySessionId: claimedSess,
                  claimedByActorId: claimedActor,
                  requestedSessionId: effectiveSessionId,
                },
              },
            )
          }
          if (claimedActor !== null && claimedActor !== actorId) {
            throw new CoreStoreError(
              "REVISION_CONFLICT",
              `Comment delivery "${resolvedGrantRow.delivery_id}" was claimed by actor "${claimedActor}", not "${actorId}".`,
              {
                details: {
                  reason: "DELIVERY_ALREADY_CLAIMED",
                  deliveryId: resolvedGrantRow.delivery_id,
                  grantId: resolvedGrantRow.grant_id,
                  claimedBySessionId: claimedSess,
                  claimedByActorId: claimedActor,
                },
              },
            )
          }
        } else if (
          resolvedGrantRow.delivery_status === "pending" &&
          resolvedGrantRow.target_session_id !== null &&
          effectiveSessionId !== resolvedGrantRow.target_session_id
        ) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            effectiveSessionId === null
              ? `Comment delivery "${resolvedGrantRow.delivery_id}" is assigned to session "${resolvedGrantRow.target_session_id}"; reply must provide matching sessionId.`
              : `Comment delivery "${resolvedGrantRow.delivery_id}" is assigned to session "${resolvedGrantRow.target_session_id}", not "${effectiveSessionId}".`,
            {
              details: {
                reason: "DELIVERY_SESSION_MISMATCH",
                deliveryId: resolvedGrantRow.delivery_id,
                grantId: resolvedGrantRow.grant_id,
                expectedSessionId: resolvedGrantRow.target_session_id,
                requestedSessionId: effectiveSessionId,
              },
            },
          )
        }
      }

      // Normalize combined linkedEvidenceRefs for delivery record
      const combinedEvidenceRefs: CommentEvidenceRef[] = [...input.evidenceRefs]
      const seenObs = new Set(
        combinedEvidenceRefs
          .filter((r) => r.kind === "observation")
          .map((r) => r.observationId),
      )
      for (const obsId of input.observationIds) {
        if (!seenObs.has(obsId)) {
          seenObs.add(obsId)
          combinedEvidenceRefs.push({ kind: "observation", observationId: obsId })
        }
      }

      if (this.schemaUserVersion >= 6) {
        this.db
          .prepare(
            `INSERT INTO comment_replies (
              reply_id, comment_id, grant_id, delivery_id, session_id,
              workspace_id, project_id, author_id, message,
              observation_ids_json, evidence_refs_json,
              candidate_artifact_id, candidate_revision, review_id,
              no_change_needed, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            replyId,
            commentId,
            effectiveGrantId,
            effectiveDeliveryId,
            effectiveSessionId,
            this.workspaceId,
            projectId,
            actorId,
            input.message,
            JSON.stringify([...input.observationIds]),
            JSON.stringify(combinedEvidenceRefs),
            input.candidate?.id ?? null,
            input.candidate?.revision ?? null,
            input.reviewId,
            input.noChangeNeeded ? 1 : 0,
            now,
          )
      } else {
        this.db
          .prepare(
            `INSERT INTO comment_replies (
              reply_id, comment_id, grant_id, workspace_id, project_id,
              author_id, message, observation_ids_json,
              candidate_artifact_id, candidate_revision, review_id,
              no_change_needed, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            replyId,
            commentId,
            effectiveGrantId,
            this.workspaceId,
            projectId,
            actorId,
            input.message,
            JSON.stringify([...input.observationIds]),
            input.candidate?.id ?? null,
            input.candidate?.revision ?? null,
            input.reviewId,
            input.noChangeNeeded ? 1 : 0,
            now,
          )
      }

      let updatedDelivery: CommentDeliveryRecord | null = null
      if (resolvedGrantRow) {
        if (this.schemaUserVersion >= 6) {
          const upd = this.db
            .prepare(
              `UPDATE comment_grants
               SET delivery_status = 'replied',
                   replied_at = ?,
                   reply_id = ?,
                   linked_review_id = ?,
                   linked_evidence_refs_json = ?,
                   updated_at = ?
               WHERE grant_id = ?
                 AND workspace_id = ?
                 AND delivery_status IN ('pending', 'claimed')
                 AND status = 'active'`,
            )
            .run(
              now,
              replyId,
              input.reviewId,
              JSON.stringify(combinedEvidenceRefs),
              now,
              resolvedGrantRow.grant_id,
              this.workspaceId,
            )
          if (upd.changes !== 1) {
            throw new CoreStoreError(
              "REVISION_CONFLICT",
              `Comment delivery "${resolvedGrantRow.delivery_id}" could not transition to "replied" due to concurrent state change.`,
              {
                details: {
                  reason: "DELIVERY_STATE_CONFLICT",
                  deliveryId: resolvedGrantRow.delivery_id,
                },
              },
            )
          }
        } else {
          this.db
            .prepare(
              `UPDATE comment_grants SET delivery_status = 'replied', updated_at = ?
               WHERE grant_id = ? AND delivery_status IN ('pending', 'claimed')`,
            )
            .run(now, resolvedGrantRow.grant_id)
        }
        const refreshedGrantRow = this.selectCommentGrantRow(
          resolvedGrantRow.grant_id,
        )!
        updatedDelivery = this.hydrateCommentDeliveryFromGrant(
          this.hydrateCommentGrantRow(refreshedGrantRow),
        )
      }

      this.db
        .prepare("UPDATE comments SET updated_at = ? WHERE comment_id = ?")
        .run(now, commentId)

      const reply = CommentReplyRecordSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        replyId,
        commentId,
        grantId: effectiveGrantId,
        deliveryId: effectiveDeliveryId,
        sessionId: effectiveSessionId,
        workspaceId: this.workspaceId,
        projectId,
        authorId: actorId,
        message: input.message,
        observationIds: [...input.observationIds],
        evidenceRefs: combinedEvidenceRefs,
        candidate: input.candidate,
        reviewId: input.reviewId,
        noChangeNeeded: input.noChangeNeeded,
        createdAt: now,
      })

      const sideEffects = this.computeCommentSideEffects(commentId)
      const output = input.buildOutput(reply, updatedDelivery, sideEffects)
      const artifactRef: ArtifactRef =
        input.candidate ??
        (commentRow.target_artifact_id !== null &&
        commentRow.target_revision !== null
          ? {
              id: commentRow.target_artifact_id,
              revision: commentRow.target_revision,
            }
          : {
              id: commentRow.volume_artifact_id,
              revision: commentRow.volume_revision,
            })

      const receipt = this.insertOperationReceiptRow({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "comment.reply",
        operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef,
        result: output,
        createdAt: now,
        completedAt: now,
      })

      const replyEventPayload = {
        commentId,
        replyId,
        grantId: effectiveGrantId,
        deliveryId: effectiveDeliveryId,
        sessionId: effectiveSessionId,
        candidate: input.candidate,
        reviewId: input.reviewId,
        evidenceRefs: combinedEvidenceRefs,
        noChangeNeeded: input.noChangeNeeded,
      }

      const eventRes = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          "comment.replied",
          operationId,
          artifactRef.id,
          artifactRef.revision,
          actorId,
          JSON.stringify(replyEventPayload),
          now,
        )

      emittedEvent = WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: Number(eventRes.lastInsertRowid),
        workspaceId: this.workspaceId,
        projectId,
        eventType: "comment.replied",
        operationId,
        artifactRef,
        actorId,
        payload: replyEventPayload,
        createdAt: now,
      })

      this.db.exec("COMMIT;")
      this.emitEventToListeners(emittedEvent)
      return {
        reply,
        delivery: updatedDelivery,
        output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to persist spatial comment reply in SQLite.",
        { cause: err },
      )
    }
  }

  resolveComment(input: ResolveCommentStoreInput): ResolveCommentStoreResult {
    this.assertOpen()
    this.assertSchemaV5("Spatial comment resolution")
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const commentId = assertSafeSegment(input.commentId, "commentId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
      )
    }
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "comment.resolve",
        idempotencyKey,
      })
      if (existingReceipt) {
        this.db.exec("ROLLBACK;")
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "comment.resolve" was already used with different input parameters.`,
            {
              details: {
                operationId: "comment.resolve",
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const receipt = this.rowToOperationReceipt(existingReceipt, true)
        const storedOutput = (receipt.result ?? {}) as Record<string, unknown>
        const commentRow = this.selectCommentRow(commentId)
        if (!commentRow) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Spatial comment "${commentId}" referenced by stored receipt does not exist.`,
          )
        }
        return {
          comment: this.hydrateCommentRow(commentRow),
          output: storedOutput,
          receipt,
          replayed: true,
        }
      }

      const commentRow = this.selectCommentRow(commentId)
      if (!commentRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Spatial comment "${commentId}" does not exist.`,
          { details: { commentId } },
        )
      }
      if (commentRow.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Spatial comment "${commentId}" does not belong to project "${projectId}".`,
          { details: { commentId, projectId } },
        )
      }

      const resolvedBy = input.status === "resolved" ? actorId : null
      const resolvedAt = input.status === "resolved" ? now : null
      const resolutionNote =
        input.status === "resolved" ? (input.resolutionNote ?? null) : null

      this.db
        .prepare(
          `UPDATE comments
           SET status = ?, resolved_by = ?, resolved_at = ?, resolution_note = ?, updated_at = ?
           WHERE comment_id = ?`,
        )
        .run(input.status, resolvedBy, resolvedAt, resolutionNote, now, commentId)

      const comment = this.hydrateCommentRow(this.selectCommentRow(commentId)!)
      const sideEffects = this.computeCommentSideEffects(commentId)
      const output = input.buildOutput(comment, sideEffects)
      const artifactRef: ArtifactRef = comment.target ?? comment.volume

      const receipt = this.insertOperationReceiptRow({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "comment.resolve",
        operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef,
        result: output,
        createdAt: now,
        completedAt: now,
      })

      const eventRes = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          "comment.resolved",
          operationId,
          artifactRef.id,
          artifactRef.revision,
          actorId,
          JSON.stringify({
            commentId,
            status: input.status,
            resolutionNote,
          }),
          now,
        )

      emittedEvent = WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: Number(eventRes.lastInsertRowid),
        workspaceId: this.workspaceId,
        projectId,
        eventType: "comment.resolved",
        operationId,
        artifactRef,
        actorId,
        payload: {
          commentId,
          status: input.status,
          resolutionNote,
        },
        createdAt: now,
      })

      this.db.exec("COMMIT;")
      this.emitEventToListeners(emittedEvent)
      return { comment, output, receipt, replayed: false }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to resolve spatial comment in SQLite.",
        { cause: err },
      )
    }
  }

  claimCommentDelivery(
    input: ClaimCommentDeliveryStoreInput,
  ): ClaimCommentDeliveryStoreResult {
    this.assertOpen()
    this.assertSchemaV6("Comment delivery claim")
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const deliveryId = assertSafeSegment(input.deliveryId, "deliveryId")
    const sessionId = assertSafeSegment(input.sessionId, "sessionId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
      )
    }
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "comment.claimDelivery",
        idempotencyKey,
      })
      if (existingReceipt) {
        this.db.exec("ROLLBACK;")
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "comment.claimDelivery" was already used with different input parameters.`,
            {
              details: {
                operationId: "comment.claimDelivery",
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const receipt = this.rowToOperationReceipt(existingReceipt, true)
        const storedOutput = (receipt.result ?? {}) as Record<string, unknown>
        const grantRow = this.selectCommentGrantRowByDeliveryId(deliveryId)
        if (!grantRow) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Comment delivery "${deliveryId}" referenced by stored receipt does not exist.`,
          )
        }
        const commentRow = this.selectCommentRow(grantRow.comment_id)
        if (!commentRow) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Spatial comment "${grantRow.comment_id}" referenced by stored receipt does not exist.`,
          )
        }
        const grant = this.hydrateCommentGrantRow(grantRow)
        const delivery = this.hydrateCommentDeliveryFromGrant(grant)
        return {
          delivery,
          grant,
          comment: this.hydrateCommentRow(commentRow),
          alreadyClaimedBySelf: false,
          claimReceiptOperationId: grant.claimOperationId ?? receipt.operationId,
          output: storedOutput,
          receipt,
          replayed: true,
        }
      }

      const grantRow = this.selectCommentGrantRowByDeliveryId(deliveryId)
      if (!grantRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Comment delivery "${deliveryId}" does not exist.`,
          { details: { reason: "DELIVERY_NOT_FOUND", deliveryId } },
        )
      }
      if (grantRow.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Comment delivery "${deliveryId}" does not belong to project "${projectId}".`,
          { details: { reason: "CROSS_PROJECT_DELIVERY", deliveryId, projectId } },
        )
      }
      if (grantRow.delivery_status === "cancelled" || grantRow.status === "revoked") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Comment delivery "${deliveryId}" has been cancelled and cannot be claimed.`,
          {
            details: {
              reason: "DELIVERY_CANCELLED",
              deliveryId,
              grantId: grantRow.grant_id,
              deliveryStatus: grantRow.delivery_status,
              cancelledAt: grantRow.cancelled_at ?? null,
            },
          },
        )
      }
      if (grantRow.delivery_status === "replied") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Comment delivery "${deliveryId}" has already been replied to ("${grantRow.reply_id ?? "unknown"}").`,
          {
            details: {
              reason: "DELIVERY_ALREADY_REPLIED",
              deliveryId,
              grantId: grantRow.grant_id,
              claimedBySessionId: grantRow.claimed_by_session_id ?? null,
              replyId: grantRow.reply_id ?? null,
              repliedAt: grantRow.replied_at ?? null,
            },
          },
        )
      }

      const commentRow = this.selectCommentRow(grantRow.comment_id)
      if (!commentRow) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Spatial comment "${grantRow.comment_id}" bound to delivery "${deliveryId}" does not exist.`,
        )
      }

      // Idempotent single-claim: repeated polling / re-delivery by the EXACT SAME session & actor
      // returns the exact single original claim receipt without creating duplicate claim rows or events!
      if (grantRow.delivery_status === "claimed") {
        if (
          grantRow.claimed_by_session_id === sessionId &&
          grantRow.claimed_by_actor_id === actorId
        ) {
          this.db.exec("ROLLBACK;")
          const grant = this.hydrateCommentGrantRow(grantRow)
          const delivery = this.hydrateCommentDeliveryFromGrant(grant)
          const comment = this.hydrateCommentRow(commentRow)
          const origOpId = grant.claimOperationId ?? operationId
          const origReceipt = grant.claimOperationId
            ? this.getOperationReceiptById(grant.claimOperationId)
            : null
          const output = input.buildOutput({
            delivery,
            grant,
            comment,
            alreadyClaimedBySelf: true,
            claimReceiptOperationId: origOpId,
          })
          const receipt = origReceipt
            ? OperationReceiptSchema.parse({
                ...origReceipt,
                replayed: true,
              })
            : OperationReceiptSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                operationId: origOpId,
                operationName: "comment.claimDelivery",
                operationVersion,
                workspaceId: this.workspaceId,
                projectId,
                actorId,
                idempotencyKey,
                inputHash: input.inputHash,
                status: "succeeded",
                artifactRef: grant.target ?? comment.volume,
                result: output,
                error: null,
                replayed: true,
                createdAt: grant.claimedAt ?? now,
                completedAt: grant.claimedAt ?? now,
              })
          return {
            delivery,
            grant,
            comment,
            alreadyClaimedBySelf: true,
            claimReceiptOperationId: origOpId,
            output,
            receipt,
            replayed: true,
          }
        }

        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Comment delivery "${deliveryId}" was already claimed by session "${grantRow.claimed_by_session_id ?? "unknown"}".`,
          {
            details: {
              reason: "DELIVERY_ALREADY_CLAIMED",
              deliveryId,
              grantId: grantRow.grant_id,
              commentId: grantRow.comment_id,
              deliveryStatus: grantRow.delivery_status,
              claimedBySessionId: grantRow.claimed_by_session_id ?? null,
              claimedByActorId: grantRow.claimed_by_actor_id ?? null,
              claimedAt: grantRow.claimed_at ?? null,
              requestedSessionId: sessionId,
            },
          },
        )
      }

      // delivery_status === 'pending': enforce pinned target_session_id if set
      if (
        grantRow.target_session_id !== null &&
        grantRow.target_session_id !== sessionId
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Comment delivery "${deliveryId}" is assigned to session "${grantRow.target_session_id}" and cannot be claimed by session "${sessionId}".`,
          {
            details: {
              reason: "DELIVERY_SESSION_MISMATCH",
              deliveryId,
              grantId: grantRow.grant_id,
              commentId: grantRow.comment_id,
              expectedSessionId: grantRow.target_session_id,
              requestedSessionId: sessionId,
              reassignedCount: grantRow.reassigned_count ?? 0,
            },
          },
        )
      }

      // Atomic conditional single-claim UPDATE guarded by delivery_status = 'pending' & target_session_id
      const upd = this.db
        .prepare(
          `UPDATE comment_grants
           SET delivery_status = 'claimed',
               target_session_id = COALESCE(target_session_id, ?),
               claimed_by_session_id = ?,
               claimed_by_actor_id = ?,
               claimed_at = ?,
               claim_operation_id = ?,
               updated_at = ?
           WHERE delivery_id = ?
             AND workspace_id = ?
             AND delivery_status = 'pending'
             AND status = 'active'
             AND (target_session_id IS NULL OR target_session_id = ?)`,
        )
        .run(
          sessionId,
          sessionId,
          actorId,
          now,
          operationId,
          now,
          deliveryId,
          this.workspaceId,
          sessionId,
        )

      if (upd.changes !== 1) {
        const latest = this.selectCommentGrantRowByDeliveryId(deliveryId)
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Comment delivery "${deliveryId}" could not be claimed due to concurrent update.`,
          {
            details: {
              reason:
                latest?.delivery_status === "claimed"
                  ? "DELIVERY_ALREADY_CLAIMED"
                  : "DELIVERY_SESSION_MISMATCH",
              deliveryId,
              deliveryStatus: latest?.delivery_status ?? null,
              claimedBySessionId: latest?.claimed_by_session_id ?? null,
              expectedSessionId: latest?.target_session_id ?? null,
              requestedSessionId: sessionId,
            },
          },
        )
      }

      const refreshedGrant = this.hydrateCommentGrantRow(
        this.selectCommentGrantRowByDeliveryId(deliveryId)!,
      )
      const delivery = this.hydrateCommentDeliveryFromGrant(refreshedGrant)
      const comment = this.hydrateCommentRow(commentRow)

      const output = input.buildOutput({
        delivery,
        grant: refreshedGrant,
        comment,
        alreadyClaimedBySelf: false,
        claimReceiptOperationId: operationId,
      })

      const artifactRef: ArtifactRef = refreshedGrant.target ?? comment.volume
      const receipt = this.insertOperationReceiptRow({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "comment.claimDelivery",
        operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef,
        result: output,
        createdAt: now,
        completedAt: now,
      })

      const eventPayload = {
        commentId: comment.commentId,
        grantId: refreshedGrant.grantId,
        deliveryId,
        deliveryStatus: "claimed",
        sessionId,
        claimedBySessionId: sessionId,
        claimedByActorId: actorId,
        claimOperationId: operationId,
      }

      const eventRes = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          "comment.delivery.claimed",
          operationId,
          artifactRef.id,
          artifactRef.revision,
          actorId,
          JSON.stringify(eventPayload),
          now,
        )

      emittedEvent = WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: Number(eventRes.lastInsertRowid),
        workspaceId: this.workspaceId,
        projectId,
        eventType: "comment.delivery.claimed",
        operationId,
        artifactRef,
        actorId,
        payload: eventPayload,
        createdAt: now,
      })

      this.db.exec("COMMIT;")
      this.emitEventToListeners(emittedEvent)
      return {
        delivery,
        grant: refreshedGrant,
        comment,
        alreadyClaimedBySelf: false,
        claimReceiptOperationId: operationId,
        output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to claim spatial comment delivery in SQLite.",
        { cause: err },
      )
    }
  }

  reassignCommentDelivery(
    input: ReassignCommentDeliveryStoreInput,
  ): ReassignCommentDeliveryStoreResult {
    this.assertOpen()
    this.assertSchemaV6("Comment delivery reassignment")
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const deliveryId = assertSafeSegment(input.deliveryId, "deliveryId")
    const targetSessionId =
      input.targetSessionId !== null
        ? assertSafeSegment(input.targetSessionId, "targetSessionId")
        : null
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
      )
    }
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "comment.reassignDelivery",
        idempotencyKey,
      })
      if (existingReceipt) {
        this.db.exec("ROLLBACK;")
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "comment.reassignDelivery" was already used with different input parameters.`,
            {
              details: {
                operationId: "comment.reassignDelivery",
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const receipt = this.rowToOperationReceipt(existingReceipt, true)
        const storedOutput = (receipt.result ?? {}) as Record<string, unknown>
        const grantRow = this.selectCommentGrantRowByDeliveryId(deliveryId)
        if (!grantRow) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Comment delivery "${deliveryId}" referenced by stored receipt does not exist.`,
          )
        }
        const commentRow = this.selectCommentRow(grantRow.comment_id)
        if (!commentRow) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Spatial comment "${grantRow.comment_id}" referenced by stored receipt does not exist.`,
          )
        }
        const grant = this.hydrateCommentGrantRow(grantRow)
        const delivery = this.hydrateCommentDeliveryFromGrant(grant)
        return {
          reassigned: Boolean(storedOutput.reassigned),
          outcome: (storedOutput.outcome ??
            "reassigned") as CommentDeliveryReassignOutcome,
          previousTargetSessionId:
            (storedOutput.previousTargetSessionId as string | null) ?? null,
          delivery,
          existingProgress:
            storedOutput.existingProgress !== undefined &&
            storedOutput.existingProgress !== null
              ? CommentDeliveryProgressSchema.parse(
                  storedOutput.existingProgress,
                )
              : null,
          grant,
          comment: this.hydrateCommentRow(commentRow),
          output: storedOutput,
          receipt,
          replayed: true,
        }
      }

      const grantRow = this.selectCommentGrantRowByDeliveryId(deliveryId)
      if (!grantRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Comment delivery "${deliveryId}" does not exist.`,
          { details: { reason: "DELIVERY_NOT_FOUND", deliveryId } },
        )
      }
      if (grantRow.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Comment delivery "${deliveryId}" does not belong to project "${projectId}".`,
          { details: { reason: "CROSS_PROJECT_DELIVERY", deliveryId, projectId } },
        )
      }
      if (grantRow.delivery_status === "cancelled" || grantRow.status === "revoked") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Comment delivery "${deliveryId}" has been cancelled and cannot be reassigned.`,
          {
            details: {
              reason: "DELIVERY_CANCELLED",
              deliveryId,
              grantId: grantRow.grant_id,
              deliveryStatus: grantRow.delivery_status,
              cancelledAt: grantRow.cancelled_at ?? null,
            },
          },
        )
      }

      const commentRow = this.selectCommentRow(grantRow.comment_id)
      if (!commentRow) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Spatial comment "${grantRow.comment_id}" bound to delivery "${deliveryId}" does not exist.`,
        )
      }

      const comment = this.hydrateCommentRow(commentRow)
      const previousTargetSessionId = grantRow.target_session_id

      // If ALREADY claimed or replied: do NOT clobber or reassign — return existing progress clearly!
      if (
        grantRow.delivery_status === "claimed" ||
        grantRow.delivery_status === "replied"
      ) {
        const grant = this.hydrateCommentGrantRow(grantRow)
        const delivery = this.hydrateCommentDeliveryFromGrant(grant)
        const outcome: CommentDeliveryReassignOutcome =
          grantRow.delivery_status === "claimed"
            ? "already_claimed"
            : "already_replied"
        const existingProgress = CommentDeliveryProgressSchema.parse({
          deliveryStatus: delivery.deliveryStatus,
          claimedBySessionId: delivery.claimedBySessionId,
          claimedByActorId: delivery.claimedByActorId,
          claimedAt: delivery.claimedAt,
          claimOperationId: delivery.claimOperationId,
          replyId: delivery.replyId,
          repliedAt: delivery.repliedAt,
          linkedCandidate: delivery.linkedCandidate,
          linkedReviewId: delivery.linkedReviewId,
          linkedEvidenceRefs: delivery.linkedEvidenceRefs,
          noChangeConclusion: delivery.noChangeConclusion,
        })

        const output = input.buildOutput({
          reassigned: false,
          outcome,
          previousTargetSessionId,
          delivery,
          existingProgress,
          grant,
          comment,
        })

        const receipt = this.insertOperationReceiptRow({
          operationId,
          scopeKey: projectId,
          projectId,
          actorId,
          operationName: "comment.reassignDelivery",
          operationVersion,
          idempotencyKey,
          inputHash: input.inputHash,
          status: "succeeded",
          artifactRef: grant.target ?? comment.volume,
          result: output,
          createdAt: now,
          completedAt: now,
        })

        this.db.exec("COMMIT;")
        return {
          reassigned: false,
          outcome,
          previousTargetSessionId,
          delivery,
          existingProgress,
          grant,
          comment,
          output,
          receipt,
          replayed: false,
        }
      }

      // delivery_status === 'pending': optional CAS check on expectedTargetSessionId
      if (
        input.expectedTargetSessionId !== undefined &&
        grantRow.target_session_id !== input.expectedTargetSessionId
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Delivery "${deliveryId}" targetSessionId is "${grantRow.target_session_id ?? "null"}", expected "${input.expectedTargetSessionId ?? "null"}".`,
          {
            details: {
              reason: "DELIVERY_SESSION_MISMATCH",
              deliveryId,
              expectedTargetSessionId: input.expectedTargetSessionId,
              actualTargetSessionId: grantRow.target_session_id,
            },
          },
        )
      }

      const priorSessions: string[] = grantRow.previous_session_ids_json
        ? (JSON.parse(grantRow.previous_session_ids_json) as string[])
        : []
      if (previousTargetSessionId !== null) {
        priorSessions.push(previousTargetSessionId)
      }

      const upd = this.db
        .prepare(
          `UPDATE comment_grants
           SET target_session_id = ?,
               reassigned_count = reassigned_count + 1,
               reassigned_at = ?,
               reassigned_by = ?,
               previous_session_ids_json = ?,
               updated_at = ?
           WHERE delivery_id = ?
             AND workspace_id = ?
             AND delivery_status = 'pending'
             AND status = 'active'`,
        )
        .run(
          targetSessionId,
          now,
          actorId,
          JSON.stringify(priorSessions),
          now,
          deliveryId,
          this.workspaceId,
        )

      if (upd.changes !== 1) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Comment delivery "${deliveryId}" changed state concurrently before reassignment completed.`,
          { details: { reason: "DELIVERY_STATE_CONFLICT", deliveryId } },
        )
      }

      const refreshedGrant = this.hydrateCommentGrantRow(
        this.selectCommentGrantRowByDeliveryId(deliveryId)!,
      )
      const delivery = this.hydrateCommentDeliveryFromGrant(refreshedGrant)
      const output = input.buildOutput({
        reassigned: true,
        outcome: "reassigned",
        previousTargetSessionId,
        delivery,
        existingProgress: null,
        grant: refreshedGrant,
        comment,
      })

      const artifactRef: ArtifactRef = refreshedGrant.target ?? comment.volume
      const receipt = this.insertOperationReceiptRow({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "comment.reassignDelivery",
        operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef,
        result: output,
        createdAt: now,
        completedAt: now,
      })

      const eventPayload = {
        commentId: comment.commentId,
        grantId: refreshedGrant.grantId,
        deliveryId,
        deliveryStatus: "pending",
        previousTargetSessionId,
        targetSessionId,
        reassignedCount: refreshedGrant.reassignedCount,
        reason: input.reason ?? null,
      }

      const eventRes = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          "comment.delivery.reassigned",
          operationId,
          artifactRef.id,
          artifactRef.revision,
          actorId,
          JSON.stringify(eventPayload),
          now,
        )

      emittedEvent = WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: Number(eventRes.lastInsertRowid),
        workspaceId: this.workspaceId,
        projectId,
        eventType: "comment.delivery.reassigned",
        operationId,
        artifactRef,
        actorId,
        payload: eventPayload,
        createdAt: now,
      })

      this.db.exec("COMMIT;")
      this.emitEventToListeners(emittedEvent)
      return {
        reassigned: true,
        outcome: "reassigned",
        previousTargetSessionId,
        delivery,
        existingProgress: null,
        grant: refreshedGrant,
        comment,
        output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to reassign spatial comment delivery in SQLite.",
        { cause: err },
      )
    }
  }

  cancelCommentDelivery(
    input: CancelCommentDeliveryStoreInput,
  ): CancelCommentDeliveryStoreResult {
    this.assertOpen()
    this.assertSchemaV6("Comment delivery cancellation")
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const deliveryId = assertSafeSegment(input.deliveryId, "deliveryId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "idempotencyKey must be a non-empty string.",
      )
    }
    const operationVersion = (input.operationVersion ?? "1.0.0").trim()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 20)}`
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "comment.cancelDelivery",
        idempotencyKey,
      })
      if (existingReceipt) {
        this.db.exec("ROLLBACK;")
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${idempotencyKey}" for operation "comment.cancelDelivery" was already used with different input parameters.`,
            {
              details: {
                operationId: "comment.cancelDelivery",
                idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const receipt = this.rowToOperationReceipt(existingReceipt, true)
        const storedOutput = (receipt.result ?? {}) as Record<string, unknown>
        const grantRow = this.selectCommentGrantRowByDeliveryId(deliveryId)
        if (!grantRow) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Comment delivery "${deliveryId}" referenced by stored receipt does not exist.`,
          )
        }
        const commentRow = this.selectCommentRow(grantRow.comment_id)
        if (!commentRow) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Spatial comment "${grantRow.comment_id}" referenced by stored receipt does not exist.`,
          )
        }
        const grant = this.hydrateCommentGrantRow(grantRow)
        const delivery = this.hydrateCommentDeliveryFromGrant(grant)
        return {
          previousDeliveryStatus: (storedOutput.previousDeliveryStatus ??
            "pending") as CommentDeliveryStatus,
          delivery,
          grant,
          comment: this.hydrateCommentRow(commentRow),
          output: storedOutput,
          receipt,
          replayed: true,
        }
      }

      const grantRow = this.selectCommentGrantRowByDeliveryId(deliveryId)
      if (!grantRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Comment delivery "${deliveryId}" does not exist.`,
          { details: { reason: "DELIVERY_NOT_FOUND", deliveryId } },
        )
      }
      if (grantRow.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Comment delivery "${deliveryId}" does not belong to project "${projectId}".`,
          { details: { reason: "CROSS_PROJECT_DELIVERY", deliveryId, projectId } },
        )
      }
      if (grantRow.delivery_status === "replied") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Comment delivery "${deliveryId}" has already been replied to and cannot be cancelled.`,
          {
            details: {
              reason: "DELIVERY_ALREADY_REPLIED",
              deliveryId,
              grantId: grantRow.grant_id,
              replyId: grantRow.reply_id ?? null,
              repliedAt: grantRow.replied_at ?? null,
            },
          },
        )
      }
      if (grantRow.delivery_status === "cancelled") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Comment delivery "${deliveryId}" is already cancelled.`,
          {
            details: {
              reason: "DELIVERY_CANCELLED",
              deliveryId,
              grantId: grantRow.grant_id,
              cancelledAt: grantRow.cancelled_at ?? null,
            },
          },
        )
      }

      const commentRow = this.selectCommentRow(grantRow.comment_id)
      if (!commentRow) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Spatial comment "${grantRow.comment_id}" bound to delivery "${deliveryId}" does not exist.`,
        )
      }

      const previousDeliveryStatus = CommentDeliveryStatusSchema.parse(
        grantRow.delivery_status,
      )
      const upd = this.db
        .prepare(
          `UPDATE comment_grants
           SET delivery_status = 'cancelled',
               status = 'revoked',
               cancelled_at = ?,
               cancelled_by = ?,
               cancel_reason = ?,
               updated_at = ?
           WHERE delivery_id = ?
             AND workspace_id = ?
             AND delivery_status IN ('pending', 'claimed')`,
        )
        .run(
          now,
          actorId,
          input.reason ?? null,
          now,
          deliveryId,
          this.workspaceId,
        )

      if (upd.changes !== 1) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Comment delivery "${deliveryId}" changed state concurrently before cancellation completed.`,
          { details: { reason: "DELIVERY_STATE_CONFLICT", deliveryId } },
        )
      }

      const refreshedGrant = this.hydrateCommentGrantRow(
        this.selectCommentGrantRowByDeliveryId(deliveryId)!,
      )
      const delivery = this.hydrateCommentDeliveryFromGrant(refreshedGrant)
      const comment = this.hydrateCommentRow(commentRow)

      const output = input.buildOutput({
        previousDeliveryStatus,
        delivery,
        grant: refreshedGrant,
        comment,
      })

      const artifactRef: ArtifactRef = refreshedGrant.target ?? comment.volume
      const receipt = this.insertOperationReceiptRow({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "comment.cancelDelivery",
        operationVersion,
        idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef,
        result: output,
        createdAt: now,
        completedAt: now,
      })

      const eventPayload = {
        commentId: comment.commentId,
        grantId: refreshedGrant.grantId,
        deliveryId,
        previousDeliveryStatus,
        deliveryStatus: "cancelled",
        reason: input.reason ?? null,
      }

      const eventRes = this.db
        .prepare(
          `INSERT INTO events (
            workspace_id, project_id, event_type, operation_id,
            artifact_id, artifact_revision, actor_id, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          projectId,
          "comment.delivery.cancelled",
          operationId,
          artifactRef.id,
          artifactRef.revision,
          actorId,
          JSON.stringify(eventPayload),
          now,
        )

      emittedEvent = WorkspaceEventSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        sequence: Number(eventRes.lastInsertRowid),
        workspaceId: this.workspaceId,
        projectId,
        eventType: "comment.delivery.cancelled",
        operationId,
        artifactRef,
        actorId,
        payload: eventPayload,
        createdAt: now,
      })

      this.db.exec("COMMIT;")
      this.emitEventToListeners(emittedEvent)
      return {
        previousDeliveryStatus,
        delivery,
        grant: refreshedGrant,
        comment,
        output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to cancel spatial comment delivery in SQLite.",
        { cause: err },
      )
    }
  }

  // ===========================================================================
  // Research Runs & Monotonic Run Events (MS-38 / RUN-01.a, Migration v7)
  // ===========================================================================

  private selectResearchRunRow(runId: string):
    | {
        run_id: string
        workspace_id: string
        project_id: string
        title: string
        question: string | null
        initiator_actor_id: string
        initiator_actor_type: string
        status: string
        terminal_reason: string | null
        input_revisions_json: string
        comment_id: string | null
        delivery_id: string | null
        comment_grant_id: string | null
        budget_json: string
        latest_seq: number
        steps_used: number
        observations_used: number
        created_at: string
        updated_at: string
        completed_at: string | null
        cancelled_at: string | null
        cancelled_by: string | null
        derived_from_run_id?: string | null
        source_manifest_artifact_id?: string | null
        source_manifest_revision?: number | null
        latest_archive_artifact_id?: string | null
        latest_archive_revision?: number | null
      }
    | undefined {
    return this.db
      .prepare("SELECT * FROM research_runs WHERE run_id = ? AND workspace_id = ?")
      .get(runId, this.workspaceId) as
      | {
          run_id: string
          workspace_id: string
          project_id: string
          title: string
          question: string | null
          initiator_actor_id: string
          initiator_actor_type: string
          status: string
          terminal_reason: string | null
          input_revisions_json: string
          comment_id: string | null
          delivery_id: string | null
          comment_grant_id: string | null
          budget_json: string
          latest_seq: number
          steps_used: number
          observations_used: number
          created_at: string
          updated_at: string
          completed_at: string | null
          cancelled_at: string | null
          cancelled_by: string | null
          derived_from_run_id?: string | null
          source_manifest_artifact_id?: string | null
          source_manifest_revision?: number | null
          latest_archive_artifact_id?: string | null
          latest_archive_revision?: number | null
        }
      | undefined
  }

  private hydrateResearchRunEventRow(row: {
    event_id: string
    run_id: string
    workspace_id: string
    project_id: string
    seq: number
    workspace_event_seq: number | null
    event_kind: string
    step_id: string
    parent_step_id: string | null
    operation_id: string
    operation_version: string | null
    step_status: string
    actor_id: string
    params_json: string
    inputs_json: string
    outputs_json: string
    receipt_operation_id: string | null
    job_id: string | null
    review_id: string | null
    observation_ref_json: string | null
    duration_ms: number | null
    error_code: string | null
    error_message: string | null
    created_at: string
  }): ResearchRunEventRecord {
    return ResearchRunEventRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      eventId: row.event_id,
      runId: row.run_id,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      seq: row.seq,
      workspaceEventSeq: row.workspace_event_seq,
      eventKind: row.event_kind,
      stepId: row.step_id,
      parentStepId: row.parent_step_id,
      operationId: row.operation_id,
      operationVersion: row.operation_version,
      stepStatus: row.step_status,
      actorId: row.actor_id,
      params: JSON.parse(row.params_json) as Record<string, unknown>,
      inputs: JSON.parse(row.inputs_json) as ArtifactRef[],
      outputs: JSON.parse(row.outputs_json) as ArtifactRef[],
      receiptOperationId: row.receipt_operation_id,
      jobId: row.job_id,
      reviewId: row.review_id,
      observationRef: row.observation_ref_json
        ? (JSON.parse(row.observation_ref_json) as ResearchRunObservationRef)
        : null,
      durationMs: row.duration_ms,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      createdAt: row.created_at,
    })
  }

  private hydrateResearchRunRow(row: {
    run_id: string
    workspace_id: string
    project_id: string
    title: string
    question: string | null
    initiator_actor_id: string
    initiator_actor_type: string
    status: string
    terminal_reason: string | null
    input_revisions_json: string
    comment_id: string | null
    delivery_id: string | null
    comment_grant_id: string | null
    budget_json: string
    latest_seq: number
    steps_used: number
    observations_used: number
    created_at: string
    updated_at: string
    completed_at: string | null
    cancelled_at: string | null
    cancelled_by: string | null
    derived_from_run_id?: string | null
    source_manifest_artifact_id?: string | null
    source_manifest_revision?: number | null
    latest_archive_artifact_id?: string | null
    latest_archive_revision?: number | null
  }): ResearchRunRecord {
    const budget = ResearchRunBudgetSchema.parse(JSON.parse(row.budget_json))
    const inputRevisions = (
      JSON.parse(row.input_revisions_json) as unknown[]
    ).map((item) => ResearchRunInputRevisionSchema.parse(item))

    const jobRows = this.db
      .prepare(
        "SELECT job_id FROM research_run_jobs WHERE run_id = ? ORDER BY linked_at_seq ASC, job_id ASC",
      )
      .all(row.run_id) as Array<{ job_id: string }>
    const linkedJobIds = jobRows.map((r) => r.job_id)

    const reviewRows = this.db
      .prepare(
        "SELECT review_id FROM research_run_reviews WHERE run_id = ? ORDER BY linked_at_seq ASC, review_id ASC",
      )
      .all(row.run_id) as Array<{ review_id: string }>
    const linkedReviewIds = reviewRows.map((r) => r.review_id)

    const countRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM research_run_events WHERE run_id = ?")
      .get(row.run_id) as { cnt?: number } | undefined
    const eventCount = countRow?.cnt ?? row.latest_seq

    const endReferenceIso = row.completed_at ?? row.cancelled_at ?? this.nowFn()
    const elapsedMs = Math.max(
      0,
      Math.trunc(Date.parse(endReferenceIso) - Date.parse(row.created_at)),
    )
    const obsLedger = this.computeResearchRunObservationLedgerFromRow(
      row.run_id,
      budget,
      row.observations_used,
    )
    const exceeded =
      row.steps_used > budget.maxSteps ||
      row.observations_used > budget.maxObservations ||
      linkedJobIds.length > budget.maxJobs ||
      elapsedMs > budget.maxDurationMs ||
      obsLedger.exceeded

    const budgetUsage: ResearchRunBudgetUsage = ResearchRunBudgetUsageSchema.parse({
      stepsUsed: row.steps_used,
      observationsUsed: row.observations_used,
      jobsLinked: linkedJobIds.length,
      elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : 0,
      observationFramesUsed: obsLedger.totals.frames,
      observationPixelsUsed: obsLedger.totals.pixels,
      observationBytesUsed: obsLedger.totals.bytes,
      observationElapsedMsUsed: obsLedger.totals.elapsedMs,
      exceeded,
    })

    return ResearchRunRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      runId: row.run_id,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      title: row.title,
      question: row.question,
      initiatorActorId: row.initiator_actor_id,
      initiatorActorType: row.initiator_actor_type,
      status: row.status,
      terminalReason: row.terminal_reason,
      inputRevisions,
      commentId: row.comment_id,
      deliveryId: row.delivery_id,
      commentGrantId: row.comment_grant_id,
      budget,
      budgetUsage,
      latestSeq: row.latest_seq,
      eventCount,
      linkedJobIds,
      linkedReviewIds,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
      cancelledAt: row.cancelled_at,
      cancelledBy: row.cancelled_by,
      derivedFromRunId: row.derived_from_run_id ?? null,
      sourceManifestRef:
        row.source_manifest_artifact_id &&
        typeof row.source_manifest_revision === "number"
          ? {
              id: row.source_manifest_artifact_id,
              revision: row.source_manifest_revision,
            }
          : null,
      latestArchiveRef:
        row.latest_archive_artifact_id &&
        typeof row.latest_archive_revision === "number"
          ? {
              id: row.latest_archive_artifact_id,
              revision: row.latest_archive_revision,
            }
          : null,
    })
  }

  getResearchRun(runId: string): ResearchRunRecord | null {
    this.assertOpen()
    if (this.schemaUserVersion < 7) return null
    const row = this.selectResearchRunRow(runId)
    return row ? this.hydrateResearchRunRow(row) : null
  }

  listResearchRuns(options: {
    readonly projectId: string
    readonly status?: ResearchRunStatus
    readonly commentId?: string
    readonly deliveryId?: string
    readonly commentGrantId?: string
    readonly initiatorActorId?: string
    readonly limit?: number
    readonly cursor?: string
  }): {
    readonly items: ResearchRunRecord[]
    readonly totalCount: number
    readonly nextCursor: string | null
  } {
    this.assertOpen()
    if (this.schemaUserVersion < 7) {
      return { items: [], totalCount: 0, nextCursor: null }
    }
    const clauses = ["workspace_id = ?", "project_id = ?"]
    const params: Array<string | number> = [this.workspaceId, options.projectId]

    if (options.status) {
      clauses.push("status = ?")
      params.push(options.status)
    }
    if (options.commentId) {
      clauses.push("comment_id = ?")
      params.push(options.commentId)
    }
    if (options.deliveryId) {
      clauses.push("delivery_id = ?")
      params.push(options.deliveryId)
    }
    if (options.commentGrantId) {
      clauses.push("comment_grant_id = ?")
      params.push(options.commentGrantId)
    }
    if (options.initiatorActorId) {
      clauses.push("initiator_actor_id = ?")
      params.push(options.initiatorActorId)
    }

    const whereSql = clauses.join(" AND ")
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM research_runs WHERE ${whereSql}`)
      .get(...params) as { cnt?: number } | undefined
    const totalCount = totalRow?.cnt ?? 0

    let offset = 0
    if (options.cursor) {
      const parsedOffset = Number(options.cursor)
      if (!Number.isInteger(parsedOffset) || parsedOffset < 0) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Invalid pagination cursor for run.list.",
          { details: { field: "cursor" } },
        )
      }
      offset = parsedOffset
    }

    const limit = Math.min(200, Math.max(1, options.limit ?? 50))
    const rows = this.db
      .prepare(
        `SELECT * FROM research_runs WHERE ${whereSql} ORDER BY created_at DESC, run_id ASC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<
      NonNullable<ReturnType<WorkspaceStore["selectResearchRunRow"]>>
    >

    const items = rows.map((row) => this.hydrateResearchRunRow(row))
    const nextCursor =
      offset + items.length < totalCount ? String(offset + items.length) : null

    return { items, totalCount, nextCursor }
  }

  getRunEventSequenceWindow(
    runId: string,
    retentionLimit?: number,
  ): {
    readonly earliestRetainedSeq: number
    readonly latestSeq: number
    readonly totalCount: number
  } {
    this.assertOpen()
    if (this.schemaUserVersion < 7) {
      return { earliestRetainedSeq: 0, latestSeq: 0, totalCount: 0 }
    }
    const stats = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt, COALESCE(MIN(seq), 0) AS min_seq, COALESCE(MAX(seq), 0) AS max_seq FROM research_run_events WHERE run_id = ? AND workspace_id = ?",
      )
      .get(runId, this.workspaceId) as
      | { cnt?: number; min_seq?: number; max_seq?: number }
      | undefined
    const totalCount = stats?.cnt ?? 0
    const latestSeq = stats?.max_seq ?? 0
    if (totalCount === 0) {
      return { earliestRetainedSeq: 0, latestSeq: 0, totalCount: 0 }
    }
    if (
      retentionLimit !== undefined &&
      Number.isInteger(retentionLimit) &&
      retentionLimit > 0 &&
      totalCount > retentionLimit
    ) {
      const offset = totalCount - retentionLimit
      const row = this.db
        .prepare(
          "SELECT seq FROM research_run_events WHERE run_id = ? AND workspace_id = ? ORDER BY seq ASC LIMIT 1 OFFSET ?",
        )
        .get(runId, this.workspaceId, offset) as { seq?: number } | undefined
      return {
        earliestRetainedSeq: row?.seq ?? stats?.min_seq ?? 1,
        latestSeq,
        totalCount,
      }
    }
    return {
      earliestRetainedSeq: stats?.min_seq ?? 1,
      latestSeq,
      totalCount,
    }
  }

  listResearchRunEvents(
    runId: string,
    options?: {
      readonly afterSeq?: number
      readonly minSeq?: number
      readonly limit?: number
    },
  ): ResearchRunEventRecord[] {
    this.assertOpen()
    if (this.schemaUserVersion < 7) return []
    const afterSeq = Math.max(0, Math.trunc(options?.afterSeq ?? 0))
    const minSeq = Math.max(1, Math.trunc(options?.minSeq ?? 1))
    const effectiveMin = Math.max(afterSeq + 1, minSeq)
    const limit = Math.min(10_000, Math.max(1, options?.limit ?? 500))
    const rows = this.db
      .prepare(
        "SELECT * FROM research_run_events WHERE run_id = ? AND workspace_id = ? AND seq >= ? ORDER BY seq ASC LIMIT ?",
      )
      .all(runId, this.workspaceId, effectiveMin, limit) as Array<{
      event_id: string
      run_id: string
      workspace_id: string
      project_id: string
      seq: number
      workspace_event_seq: number | null
      event_kind: string
      step_id: string
      parent_step_id: string | null
      operation_id: string
      operation_version: string | null
      step_status: string
      actor_id: string
      params_json: string
      inputs_json: string
      outputs_json: string
      receipt_operation_id: string | null
      job_id: string | null
      review_id: string | null
      observation_ref_json: string | null
      duration_ms: number | null
      error_code: string | null
      error_message: string | null
      created_at: string
    }>
    return rows.map((row) => this.hydrateResearchRunEventRow(row))
  }

  listResearchRunJobs(runId: string): ResearchRunLinkedJob[] {
    this.assertOpen()
    if (this.schemaUserVersion < 7) return []
    const rows = this.db
      .prepare(
        `SELECT rj.job_id, rj.linked_at_seq, j.operation_name, j.status, j.operation_id, j.completed_at, j.error_json
         FROM research_run_jobs rj
         JOIN jobs j ON j.job_id = rj.job_id
         WHERE rj.run_id = ? AND rj.workspace_id = ?
         ORDER BY rj.linked_at_seq ASC, rj.job_id ASC`,
      )
      .all(runId, this.workspaceId) as Array<{
      job_id: string
      linked_at_seq: number
      operation_name: string
      status: string
      operation_id: string | null
      completed_at: string | null
      error_json: string | null
    }>

    return rows.map((r) => {
      let errorCode: string | null = null
      if (r.error_json) {
        try {
          const parsed = JSON.parse(r.error_json) as { code?: unknown }
          if (typeof parsed.code === "string" && parsed.code.length > 0) {
            errorCode = parsed.code
          }
        } catch {
          // ignore malformed error json
        }
      }
      return ResearchRunLinkedJobSchema.parse({
        jobId: r.job_id,
        operationName: r.operation_name,
        status: r.status,
        linkedAtSeq: r.linked_at_seq,
        receiptOperationId: r.operation_id,
        completedAt: r.completed_at,
        errorCode,
      })
    })
  }

  listResearchRunReviews(runId: string): ReviewRequestRecord[] {
    this.assertOpen()
    if (this.schemaUserVersion < 7) return []
    const rows = this.db
      .prepare(
        "SELECT review_id FROM research_run_reviews WHERE run_id = ? AND workspace_id = ? ORDER BY linked_at_seq ASC, review_id ASC",
      )
      .all(runId, this.workspaceId) as Array<{ review_id: string }>
    const results: ReviewRequestRecord[] = []
    for (const row of rows) {
      const review = this.getReviewRequest(row.review_id)
      if (review) results.push(review)
    }
    return results
  }

  buildResearchRunToolAuthorization(
    run: ResearchRunRecord,
  ): ResearchRunToolAuthorization {
    const grant = run.commentGrantId
      ? this.getCommentGrant(run.commentGrantId)
      : run.deliveryId
        ? this.getCommentGrantByDeliveryId(run.deliveryId)
        : null

    return ResearchRunToolAuthorizationSchema.parse({
      commentId: run.commentId ?? grant?.commentId ?? null,
      deliveryId: run.deliveryId ?? grant?.deliveryId ?? null,
      commentGrantId: run.commentGrantId ?? grant?.grantId ?? null,
      grantIntent: grant?.intent ?? null,
      grantStatus: grant?.status ?? null,
      allowMaskWrite: grant ? grant.allowMaskWrite && grant.status === "active" : false,
      allowDraftCreate: grant
        ? grant.allowDraftCreate && grant.status === "active"
        : false,
      allowSubmitReview: grant
        ? grant.allowSubmitReview && grant.status === "active"
        : false,
      allowReviewVerdict: false,
      allowedSegments: grant ? [...grant.allowedSegments] : [],
    })
  }

  buildResearchRunReviewSummary(runId: string): ResearchRunReviewSummary {
    const reviews = this.listResearchRunReviews(runId)
    const linkedReviewIds: string[] = []
    const pendingReviewIds: string[] = []
    const approvedReviewIds: string[] = []
    const rejectedReviewIds: string[] = []

    for (const review of reviews) {
      linkedReviewIds.push(review.reviewId)
      if (review.status === "pending") {
        pendingReviewIds.push(review.reviewId)
      } else if (review.status === "approved") {
        approvedReviewIds.push(review.reviewId)
      } else if (review.status === "rejected") {
        rejectedReviewIds.push(review.reviewId)
      }
    }

    return ResearchRunReviewSummarySchema.parse({
      linkedReviewIds,
      pendingReviewIds,
      approvedReviewIds,
      rejectedReviewIds,
      approvedHeadMutatedByRun: false,
    })
  }

  buildResearchRunPreservedOutputs(
    runId: string,
  ): ResearchRunPreservedOutputs {
    const allEvents = this.listResearchRunEvents(runId, {
      afterSeq: 0,
      limit: 10_000,
    })
    let succeededStepCount = 0
    let failedStepCount = 0
    let cancelledStepCount = 0
    const outputMap = new Map<string, ArtifactRef>()
    const receiptSet = new Set<string>()
    const obsSet = new Set<string>()
    const reviewSet = new Set<string>()

    for (const evt of allEvents) {
      const isUserStep =
        evt.eventKind !== "run.started" &&
        evt.eventKind !== "run.cancelling" &&
        evt.eventKind !== "run.completed" &&
        evt.eventKind !== "run.cancelled" &&
        evt.eventKind !== "run.failed"
      if (isUserStep) {
        if (evt.stepStatus === "succeeded") {
          succeededStepCount += 1
        } else if (evt.stepStatus === "failed") {
          failedStepCount += 1
        } else if (evt.stepStatus === "cancelled") {
          cancelledStepCount += 1
        }
      }
      if (evt.stepStatus === "succeeded" || evt.stepStatus === "partial") {
        for (const out of evt.outputs) {
          outputMap.set(`${out.id}@${out.revision}`, out)
        }
        if (evt.receiptOperationId) {
          receiptSet.add(evt.receiptOperationId)
        }
        if (evt.observationRef?.observationId) {
          obsSet.add(evt.observationRef.observationId)
        }
        if (evt.reviewId) {
          reviewSet.add(evt.reviewId)
        }
      }
    }

    return ResearchRunPreservedOutputsSchema.parse({
      succeededStepCount,
      failedStepCount,
      cancelledStepCount,
      outputArtifacts: [...outputMap.values()],
      receiptOperationIds: [...receiptSet],
      observationIds: [...obsSet],
      linkedReviewIds: [...reviewSet],
    })
  }

  buildResearchRunSnapshot(
    runId: string,
    options?: {
      readonly includeEvents?: boolean
      readonly afterSeq?: number
      readonly limit?: number
      readonly retentionLimit?: number
    },
  ): ResearchRunSnapshotData | null {
    const run = this.getResearchRun(runId)
    if (!run) return null
    const windowInfo = this.getRunEventSequenceWindow(
      runId,
      options?.retentionLimit,
    )
    const includeEvents = options?.includeEvents ?? true
    const events = includeEvents
      ? this.listResearchRunEvents(runId, {
          afterSeq: options?.afterSeq ?? 0,
          minSeq:
            options?.retentionLimit !== undefined
              ? Math.max(1, windowInfo.earliestRetainedSeq)
              : 1,
          limit: options?.limit ?? 500,
        })
      : []

    return ResearchRunSnapshotDataSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: run.workspaceId,
      projectId: run.projectId,
      run,
      toolAuthorization: this.buildResearchRunToolAuthorization(run),
      reviewSummary: this.buildResearchRunReviewSummary(runId),
      linkedJobs: this.listResearchRunJobs(runId),
      preservedOutputs: this.buildResearchRunPreservedOutputs(runId),
      observationLedger: this.computeResearchRunObservationLedger(runId) ?? undefined,
      earliestRetainedSeq: windowInfo.earliestRetainedSeq,
      latestSeq: windowInfo.latestSeq,
      events,
    })
  }

  private computeResearchRunObservationLedgerFromRow(
    runId: string,
    budget: ResearchRunBudget,
    observationsUsedCount: number,
  ): ResearchRunObservationLedger {
    const obsRows = this.db
      .prepare(
        `SELECT seq, step_id, operation_id, observation_ref_json, duration_ms, created_at
         FROM research_run_events
         WHERE run_id = ? AND observation_ref_json IS NOT NULL
         ORDER BY seq ASC`,
      )
      .all(runId) as Array<{
      seq: number
      step_id: string
      operation_id: string
      observation_ref_json: string
      duration_ms: number | null
      created_at: string
    }>

    let totalFrames = 0
    let totalPixels = 0
    let totalBytes = 0
    let totalElapsedMs = 0
    const entries: ResearchRunObservationLedgerEntry[] = []

    for (const r of obsRows) {
      let parsed: ResearchRunObservationRef | null = null
      try {
        const res = ResearchRunObservationRefSchema.safeParse(
          JSON.parse(r.observation_ref_json),
        )
        if (res.success) parsed = res.data
      } catch {
        parsed = null
      }
      if (!parsed) continue
      const frameCount = parsed.frameCount ?? 1
      const pixelCount =
        parsed.pixelCount ??
        (parsed.widthPx !== undefined && parsed.heightPx !== undefined
          ? parsed.widthPx * parsed.heightPx
          : 0)
      const byteLength = parsed.byteLength ?? 0
      const durationMs = parsed.durationMs ?? r.duration_ms ?? 0

      totalFrames += frameCount
      totalPixels += pixelCount
      totalBytes += byteLength
      totalElapsedMs += durationMs

      entries.push({
        seq: r.seq,
        stepId: r.step_id,
        observationId: parsed.observationId,
        operationId: r.operation_id,
        samplingScale: parsed.samplingScale ?? null,
        plane: parsed.plane ?? null,
        sliceIndex: parsed.sliceIndex ?? null,
        coveredSliceIndices: parsed.coveredSliceIndices ?? [],
        imageAssetId: parsed.imageAssetId ?? null,
        widthPx: parsed.widthPx ?? null,
        heightPx: parsed.heightPx ?? null,
        frameCount,
        pixelCount,
        byteLength,
        durationMs,
        suitableForPreciseWrite: parsed.suitableForPreciseWrite ?? null,
        missingFrameCount: parsed.missingFrameCount ?? 0,
        createdAt: r.created_at,
      })
    }

    const obsCount = Math.max(observationsUsedCount, entries.length)
    const maxFrames = budget.maxObservationFrames ?? null
    const maxPixels = budget.maxObservationPixels ?? null
    const maxBytes = budget.maxObservationBytes ?? budget.maxOutputBytes ?? null
    const maxElapsedMs = budget.maxObservationElapsedMs ?? null

    const remaining: ObservationBudgetRemaining = {
      observations: Math.max(0, budget.maxObservations - obsCount),
      frames: maxFrames !== null ? Math.max(0, maxFrames - totalFrames) : null,
      pixels: maxPixels !== null ? Math.max(0, maxPixels - totalPixels) : null,
      bytes: maxBytes !== null ? Math.max(0, maxBytes - totalBytes) : null,
      elapsedMs:
        maxElapsedMs !== null ? Math.max(0, maxElapsedMs - totalElapsedMs) : null,
    }

    const exceeded =
      obsCount > budget.maxObservations ||
      (maxFrames !== null && totalFrames > maxFrames) ||
      (maxPixels !== null && totalPixels > maxPixels) ||
      (maxBytes !== null && totalBytes > maxBytes) ||
      (maxElapsedMs !== null && totalElapsedMs > maxElapsedMs)

    return ResearchRunObservationLedgerSchema.parse({
      runId,
      totals: {
        observations: obsCount,
        frames: totalFrames,
        pixels: totalPixels,
        bytes: totalBytes,
        elapsedMs: totalElapsedMs,
      },
      limits: {
        maxObservations: budget.maxObservations,
        maxFrames,
        maxPixels,
        maxBytes,
        maxElapsedMs,
      },
      remaining,
      exceeded,
      entries,
    })
  }

  computeResearchRunObservationLedger(
    runId: string,
  ): ResearchRunObservationLedger | null {
    this.assertOpen()
    if (this.schemaUserVersion < 7) return null
    const row = this.selectResearchRunRow(runId)
    if (!row) return null
    const budget = ResearchRunBudgetSchema.parse(JSON.parse(row.budget_json))
    return this.computeResearchRunObservationLedgerFromRow(
      row.run_id,
      budget,
      row.observations_used,
    )
  }

  recordResearchRunObservation(input: {
    readonly projectId: string
    readonly runId: string
    readonly actorId: string
    readonly stepId?: string
    readonly parentStepId: string | null
    readonly operationId: string
    readonly operationVersion: string
    readonly params: Record<string, unknown>
    readonly inputs: readonly ArtifactRef[]
    readonly observationRef: ResearchRunObservationRef
    readonly delta: ObservationBudgetCounters
    readonly buildBudgetExceededError: (ctx: {
      readonly exceededBudgetField: ObservationBudgetExceededDetails["exceededBudgetField"]
      readonly currentUsage: ObservationBudgetCounters
      readonly requestedDelta: ObservationBudgetCounters
      readonly limits: ResearchRunObservationLedger["limits"]
      readonly remainingBudget: ObservationBudgetRemaining
    }) => {
      readonly message: string
      readonly details: ObservationBudgetExceededDetails
      readonly suggestions: string[]
    }
  }): ObservationRunAccounting {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const runId = assertSafeSegment(input.runId, "runId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const now = this.nowFn()
    const eventId = `runevt-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    const stepId = input.stepId
      ? assertSafeSegment(input.stepId, "stepId")
      : `step-${randomUUID().replaceAll("-", "").slice(0, 12)}`

    let emittedWorkspaceEvent: WorkspaceEvent | null = null
    let emittedRunEvent: ResearchRunEventRecord | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const row = this.selectResearchRunRow(runId)
      if (!row) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Research run "${runId}" does not exist.`,
          { details: { reason: "RUN_NOT_FOUND", runId } },
        )
      }
      if (row.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Research run "${runId}" does not belong to project "${projectId}".`,
          { details: { reason: "CROSS_PROJECT_RUN", runId, projectId } },
        )
      }
      if (row.status !== "running") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Research run "${runId}" has status "${row.status}" and cannot record new observations.`,
          {
            details: {
              reason: "RUN_NOT_ACTIVE",
              runId,
              runStatus: row.status,
              terminalReason: row.terminal_reason,
            },
          },
        )
      }

      const budget = ResearchRunBudgetSchema.parse(JSON.parse(row.budget_json))
      const ledger = this.computeResearchRunObservationLedgerFromRow(
        runId,
        budget,
        row.observations_used,
      )
      const currentUsage = ledger.totals
      const limits = ledger.limits
      const remainingBudget = ledger.remaining
      const delta = input.delta

      const checkCap = (
        exceeded: boolean,
        field: ObservationBudgetExceededDetails["exceededBudgetField"],
      ) => {
        if (!exceeded) return
        const errSpec = input.buildBudgetExceededError({
          exceededBudgetField: field,
          currentUsage,
          requestedDelta: delta,
          limits,
          remainingBudget,
        })
        throw new CoreStoreError("LIMIT_EXCEEDED", errSpec.message, {
          details: errSpec.details,
          suggestions: errSpec.suggestions,
        })
      }

      checkCap(row.steps_used + 1 > budget.maxSteps, "maxSteps")
      checkCap(
        currentUsage.observations + delta.observations > budget.maxObservations,
        "maxObservations",
      )
      checkCap(
        limits.maxFrames !== null &&
          currentUsage.frames + delta.frames > limits.maxFrames,
        "maxObservationFrames",
      )
      checkCap(
        limits.maxPixels !== null &&
          currentUsage.pixels + delta.pixels > limits.maxPixels,
        "maxObservationPixels",
      )
      checkCap(
        limits.maxBytes !== null &&
          currentUsage.bytes + delta.bytes > limits.maxBytes,
        "maxObservationBytes",
      )
      checkCap(
        limits.maxElapsedMs !== null &&
          currentUsage.elapsedMs + delta.elapsedMs > limits.maxElapsedMs,
        "maxObservationElapsedMs",
      )

      const runElapsedMs = Math.max(
        0,
        Math.trunc(Date.parse(now) - Date.parse(row.created_at)),
      )
      checkCap(
        Number.isFinite(runElapsedMs) && runElapsedMs > budget.maxDurationMs,
        "maxDurationMs",
      )

      if (input.parentStepId !== null) {
        const parentExists = this.db
          .prepare(
            "SELECT 1 FROM research_run_events WHERE run_id = ? AND step_id = ? LIMIT 1",
          )
          .get(runId, input.parentStepId)
        if (!parentExists) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Parent step "${input.parentStepId}" does not exist in research run "${runId}".`,
            {
              details: {
                reason: "PARENT_STEP_NOT_FOUND",
                runId,
                parentStepId: input.parentStepId,
              },
            },
          )
        }
      }

      const nextSeq = row.latest_seq + 1
      const nextStepsUsed = row.steps_used + 1
      const nextObsUsed = row.observations_used + delta.observations

      this.db
        .prepare(
          `UPDATE research_runs
           SET latest_seq = ?, steps_used = ?, observations_used = ?, updated_at = ?
           WHERE run_id = ? AND status = 'running'`,
        )
        .run(nextSeq, nextStepsUsed, nextObsUsed, now, runId)

      const primaryArtifact: ArtifactRef | null = input.inputs[0] ?? null
      emittedWorkspaceEvent = this.insertEventRowInTx({
        projectId,
        eventType: "run.step.recorded",
        operationId: null,
        artifactRef: primaryArtifact,
        actorId,
        payload: {
          runId,
          seq: nextSeq,
          eventKind: "observation.recorded",
          stepId,
          parentStepId: input.parentStepId,
          operationId: input.operationId,
          stepStatus: "succeeded",
          observationId: input.observationRef.observationId,
          inputs: input.inputs,
          outputs: [],
        },
        createdAt: now,
      })

      this.db
        .prepare(
          `INSERT INTO research_run_events (
            event_id, run_id, workspace_id, project_id, seq, workspace_event_seq,
            event_kind, step_id, parent_step_id, operation_id, operation_version,
            step_status, actor_id, params_json, inputs_json, outputs_json,
            receipt_operation_id, job_id, review_id, observation_ref_json,
            duration_ms, error_code, error_message, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          eventId,
          runId,
          this.workspaceId,
          projectId,
          nextSeq,
          emittedWorkspaceEvent.sequence,
          "observation.recorded",
          stepId,
          input.parentStepId,
          input.operationId,
          input.operationVersion,
          "succeeded",
          actorId,
          JSON.stringify(input.params),
          JSON.stringify(input.inputs),
          JSON.stringify([]),
          null,
          null,
          null,
          JSON.stringify(input.observationRef),
          delta.elapsedMs,
          null,
          null,
          now,
        )

      emittedRunEvent = this.listResearchRunEvents(runId, {
        afterSeq: nextSeq - 1,
        limit: 1,
      })[0]

      const cumulative: ObservationBudgetCounters = {
        observations: currentUsage.observations + delta.observations,
        frames: currentUsage.frames + delta.frames,
        pixels: currentUsage.pixels + delta.pixels,
        bytes: currentUsage.bytes + delta.bytes,
        elapsedMs: currentUsage.elapsedMs + delta.elapsedMs,
      }
      const remaining: ObservationBudgetRemaining = {
        observations: Math.max(0, limits.maxObservations - cumulative.observations),
        frames:
          limits.maxFrames !== null
            ? Math.max(0, limits.maxFrames - cumulative.frames)
            : null,
        pixels:
          limits.maxPixels !== null
            ? Math.max(0, limits.maxPixels - cumulative.pixels)
            : null,
        bytes:
          limits.maxBytes !== null
            ? Math.max(0, limits.maxBytes - cumulative.bytes)
            : null,
        elapsedMs:
          limits.maxElapsedMs !== null
            ? Math.max(0, limits.maxElapsedMs - cumulative.elapsedMs)
            : null,
      }

      this.db.exec("COMMIT;")
      if (emittedWorkspaceEvent) this.emitEventToListeners(emittedWorkspaceEvent)
      if (emittedRunEvent) this.emitRunEventToListeners(emittedRunEvent)

      return ObservationRunAccountingSchema.parse({
        runId,
        seq: nextSeq,
        stepId,
        delta,
        cumulative,
        remaining,
      })
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) throw err
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to record observation into research run in SQLite.",
        { cause: err },
      )
    }
  }

  createResearchRun<TOutput extends Record<string, unknown>>(input: {
    readonly projectId: string
    readonly runId?: string
    readonly title: string
    readonly question: string | null
    readonly initiatorActorId: string
    readonly initiatorActorType: ActorType
    readonly inputRevisions: readonly ResearchRunInputRevision[]
    readonly commentId: string | null
    readonly deliveryId: string | null
    readonly commentGrantId: string | null
    readonly rejectTerminalDelivery?: boolean
    readonly budget: ResearchRunBudget
    readonly derivedFromRunId?: string | null
    readonly sourceManifestRef?: ArtifactRef | null
    readonly idempotencyKey: string
    readonly inputHash: string
    readonly operationVersion?: string
    readonly buildOutput: (created: {
      readonly run: ResearchRunRecord
      readonly initialEvent: ResearchRunEventRecord
      readonly toolAuthorization: ResearchRunToolAuthorization
      readonly reviewSummary: ResearchRunReviewSummary
    }) => TOutput
  }): {
    readonly run: ResearchRunRecord
    readonly initialEvent: ResearchRunEventRecord
    readonly output: TOutput
    readonly receipt: OperationReceipt
    readonly replayed: boolean
  } {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const runId = input.runId
      ? assertSafeSegment(input.runId, "runId")
      : `run-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    const actorId = assertSafeSegment(input.initiatorActorId, "actorId")
    const operationVersion = input.operationVersion ?? "1.0.0"
    const now = this.nowFn()
    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    const initEventId = `runevt-${randomUUID().replaceAll("-", "").slice(0, 16)}`

    let emittedWorkspaceEvent: WorkspaceEvent | null = null
    let emittedRunEvent: ResearchRunEventRecord | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "run.create",
        idempotencyKey: input.idempotencyKey,
      })
      if (existingReceipt) {
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${input.idempotencyKey}" for operation "run.create" was already used with different input parameters.`,
            {
              details: {
                operationId: "run.create",
                idempotencyKey: input.idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const replayedReceipt = this.rowToOperationReceipt(
          existingReceipt,
          true,
        )
        const replayedOutput = (replayedReceipt.result ?? {}) as TOutput
        const existingRunField = (
          replayedOutput as unknown as { run?: { runId?: unknown } }
        ).run
        const existingRunId =
          typeof existingRunField?.runId === "string"
            ? existingRunField.runId
            : runId
        const existingRun = this.hydrateResearchRunRow(
          this.selectResearchRunRow(existingRunId)!,
        )
        const existingInit = this.listResearchRunEvents(existingRunId, {
          afterSeq: 0,
          limit: 1,
        })[0]
        this.db.exec("COMMIT;")
        return {
          run: existingRun,
          initialEvent: existingInit,
          output: replayedOutput,
          receipt: replayedReceipt,
          replayed: true,
        }
      }

      if (this.selectResearchRunRow(runId)) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Research run "${runId}" already exists.`,
          { details: { reason: "RUN_ALREADY_EXISTS", runId } },
        )
      }

      // Authoritative transactional guard inside BEGIN IMMEDIATE (prevents TOCTOU race
      // against concurrent cancelDelivery/reply commits while preserving idempotent replay above).
      if (
        input.rejectTerminalDelivery &&
        (input.deliveryId !== null || input.commentGrantId !== null) &&
        this.schemaUserVersion >= 5
      ) {
        const grantRow = input.deliveryId
          ? this.selectCommentGrantRowByDeliveryId(input.deliveryId)
          : input.commentGrantId
            ? this.selectCommentGrantRow(input.commentGrantId)
            : undefined
        if (grantRow) {
          if (
            grantRow.delivery_status === "cancelled" ||
            grantRow.status === "revoked"
          ) {
            throw new CoreStoreError(
              "REVISION_CONFLICT",
              `Comment delivery "${grantRow.delivery_id}" has been cancelled and cannot bind a new research run.`,
              {
                details: {
                  reason: "DELIVERY_CANCELLED",
                  deliveryId: grantRow.delivery_id,
                  grantId: grantRow.grant_id,
                  deliveryStatus: grantRow.delivery_status,
                  cancelledAt: grantRow.cancelled_at ?? null,
                },
              },
            )
          }
          if (grantRow.delivery_status === "replied") {
            throw new CoreStoreError(
              "REVISION_CONFLICT",
              `Comment delivery "${grantRow.delivery_id}" has already been replied to and cannot bind a new research run.`,
              {
                details: {
                  reason: "DELIVERY_ALREADY_REPLIED",
                  deliveryId: grantRow.delivery_id,
                  grantId: grantRow.grant_id,
                  deliveryStatus: grantRow.delivery_status,
                  replyId: grantRow.reply_id ?? null,
                  repliedAt: grantRow.replied_at ?? null,
                },
              },
            )
          }
        }
      }

      const primaryArtifact: ArtifactRef | null =
        input.inputRevisions[0]?.artifact ?? null

      if (this.schemaUserVersion >= 8) {
        this.db
          .prepare(
            `INSERT INTO research_runs (
              run_id, workspace_id, project_id, title, question,
              initiator_actor_id, initiator_actor_type, status, terminal_reason,
              input_revisions_json, comment_id, delivery_id, comment_grant_id,
              budget_json, latest_seq, steps_used, observations_used,
              created_at, updated_at, completed_at, cancelled_at, cancelled_by,
              derived_from_run_id, source_manifest_artifact_id, source_manifest_revision,
              latest_archive_artifact_id, latest_archive_revision
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', NULL, ?, ?, ?, ?, ?, 1, 0, 0, ?, ?, NULL, NULL, NULL, ?, ?, ?, NULL, NULL)`,
          )
          .run(
            runId,
            this.workspaceId,
            projectId,
            input.title,
            input.question,
            actorId,
            input.initiatorActorType,
            JSON.stringify(input.inputRevisions),
            input.commentId,
            input.deliveryId,
            input.commentGrantId,
            JSON.stringify(input.budget),
            now,
            now,
            input.derivedFromRunId ?? null,
            input.sourceManifestRef?.id ?? null,
            input.sourceManifestRef?.revision ?? null,
          )
      } else {
        this.db
          .prepare(
            `INSERT INTO research_runs (
              run_id, workspace_id, project_id, title, question,
              initiator_actor_id, initiator_actor_type, status, terminal_reason,
              input_revisions_json, comment_id, delivery_id, comment_grant_id,
              budget_json, latest_seq, steps_used, observations_used,
              created_at, updated_at, completed_at, cancelled_at, cancelled_by
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', NULL, ?, ?, ?, ?, ?, 1, 0, 0, ?, ?, NULL, NULL, NULL)`,
          )
          .run(
            runId,
            this.workspaceId,
            projectId,
            input.title,
            input.question,
            actorId,
            input.initiatorActorType,
            JSON.stringify(input.inputRevisions),
            input.commentId,
            input.deliveryId,
            input.commentGrantId,
            JSON.stringify(input.budget),
            now,
            now,
          )
      }

      emittedWorkspaceEvent = this.insertEventRowInTx({
        projectId,
        eventType: "run.started",
        operationId,
        artifactRef: primaryArtifact,
        actorId,
        payload: {
          runId,
          seq: 1,
          stepId: "step-init",
          operationId: "run.create",
          status: "running",
          commentId: input.commentId,
          deliveryId: input.deliveryId,
          commentGrantId: input.commentGrantId,
        },
        createdAt: now,
      })

      const initInputs = input.inputRevisions.map((r) => r.artifact)
      const initParams: Record<string, unknown> = {
        title: input.title,
        ...(input.question ? { question: input.question } : {}),
        ...(input.commentId ? { commentId: input.commentId } : {}),
        ...(input.deliveryId ? { deliveryId: input.deliveryId } : {}),
        ...(input.commentGrantId ? { commentGrantId: input.commentGrantId } : {}),
        budget: input.budget,
      }

      this.db
        .prepare(
          `INSERT INTO research_run_events (
            event_id, run_id, workspace_id, project_id, seq, workspace_event_seq,
            event_kind, step_id, parent_step_id, operation_id, operation_version,
            step_status, actor_id, params_json, inputs_json, outputs_json,
            receipt_operation_id, job_id, review_id, observation_ref_json,
            duration_ms, error_code, error_message, created_at
          ) VALUES (?, ?, ?, ?, 1, ?, 'run.started', 'step-init', NULL, 'run.create', ?, 'succeeded', ?, ?, ?, '[]', ?, NULL, NULL, NULL, 0, NULL, NULL, ?)`,
        )
        .run(
          initEventId,
          runId,
          this.workspaceId,
          projectId,
          emittedWorkspaceEvent.sequence,
          operationVersion,
          actorId,
          JSON.stringify(initParams),
          JSON.stringify(initInputs),
          operationId,
          now,
        )

      const run = this.hydrateResearchRunRow(this.selectResearchRunRow(runId)!)
      const initialEvent = this.listResearchRunEvents(runId, {
        afterSeq: 0,
        limit: 1,
      })[0]
      emittedRunEvent = initialEvent
      const toolAuthorization = this.buildResearchRunToolAuthorization(run)
      const reviewSummary = this.buildResearchRunReviewSummary(runId)
      const output = input.buildOutput({
        run,
        initialEvent,
        toolAuthorization,
        reviewSummary,
      })

      const receipt = this.insertOperationReceiptRow({
        operationId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "run.create",
        operationVersion,
        idempotencyKey: input.idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: primaryArtifact,
        result: output,
        createdAt: now,
        completedAt: now,
      })

      this.db.exec("COMMIT;")
      if (emittedWorkspaceEvent) this.emitEventToListeners(emittedWorkspaceEvent)
      if (emittedRunEvent) this.emitRunEventToListeners(emittedRunEvent)

      return {
        run,
        initialEvent,
        output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) throw err
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to create research run in SQLite.",
        { cause: err },
      )
    }
  }

  recordResearchRunStep<TOutput extends Record<string, unknown>>(input: {
    readonly projectId: string
    readonly runId: string
    readonly actorId: string
    readonly stepId?: string
    readonly parentStepId: string | null
    readonly eventKind: ResearchRunEventKind
    readonly operationId: string
    readonly operationVersion: string | null
    readonly stepStatus: ResearchRunStepStatus
    readonly params: Record<string, unknown>
    readonly inputs: readonly ArtifactRef[]
    readonly outputs: readonly ArtifactRef[]
    readonly receiptOperationId: string | null
    readonly jobId: string | null
    readonly reviewId: string | null
    readonly observationRef: ResearchRunObservationRef | null
    readonly durationMs: number | null
    readonly errorCode: string | null
    readonly errorMessage: string | null
    readonly idempotencyKey: string
    readonly inputHash: string
    readonly recordOperationVersion?: string
    readonly buildOutput: (recorded: {
      readonly run: ResearchRunRecord
      readonly event: ResearchRunEventRecord
    }) => TOutput
  }): {
    readonly run: ResearchRunRecord
    readonly event: ResearchRunEventRecord
    readonly output: TOutput
    readonly receipt: OperationReceipt
    readonly replayed: boolean
  } {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const runId = assertSafeSegment(input.runId, "runId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const recordOpVersion = input.recordOperationVersion ?? "1.0.0"
    const now = this.nowFn()
    const opReceiptId = `op-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    const eventId = `runevt-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    const stepId = input.stepId
      ? assertSafeSegment(input.stepId, "stepId")
      : `step-${randomUUID().replaceAll("-", "").slice(0, 12)}`

    let emittedWorkspaceEvent: WorkspaceEvent | null = null
    let emittedRunEvent: ResearchRunEventRecord | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "run.recordStep",
        idempotencyKey: input.idempotencyKey,
      })
      if (existingReceipt) {
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${input.idempotencyKey}" for operation "run.recordStep" was already used with different input parameters.`,
            {
              details: {
                operationId: "run.recordStep",
                idempotencyKey: input.idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const replayedReceipt = this.rowToOperationReceipt(
          existingReceipt,
          true,
        )
        const replayedOutput = (replayedReceipt.result ?? {}) as TOutput
        const run = this.hydrateResearchRunRow(this.selectResearchRunRow(runId)!)
        const replayedEventField = (
          replayedOutput as unknown as { event?: { seq?: unknown } }
        ).event
        const replayedSeq =
          typeof replayedEventField?.seq === "number"
            ? replayedEventField.seq
            : run.latestSeq
        const event = this.listResearchRunEvents(runId, {
          afterSeq: Math.max(0, replayedSeq - 1),
          limit: 1,
        })[0]
        this.db.exec("COMMIT;")
        return {
          run,
          event,
          output: replayedOutput,
          receipt: replayedReceipt,
          replayed: true,
        }
      }

      const row = this.selectResearchRunRow(runId)
      if (!row) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Research run "${runId}" does not exist.`,
          { details: { reason: "RUN_NOT_FOUND", runId } },
        )
      }
      if (row.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Research run "${runId}" does not belong to project "${projectId}".`,
          { details: { reason: "CROSS_PROJECT_RUN", runId, projectId } },
        )
      }

      // Atomic stop-race guard: reject all new steps once run is no longer 'running'!
      if (row.status !== "running") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Research run "${runId}" has status "${row.status}" and cannot accept new steps.`,
          {
            details: {
              reason: "RUN_NOT_ACTIVE",
              runId,
              runStatus: row.status,
              terminalReason: row.terminal_reason,
            },
          },
        )
      }

      const budget = ResearchRunBudgetSchema.parse(JSON.parse(row.budget_json))
      const nextStepsUsed = row.steps_used + 1
      if (nextStepsUsed > budget.maxSteps) {
        throw new CoreStoreError(
          "LIMIT_EXCEEDED",
          `Research run "${runId}" exceeded maxSteps budget (${budget.maxSteps}).`,
          {
            details: {
              reason: "RUN_BUDGET_EXCEEDED",
              runId,
              budgetField: "maxSteps",
              limit: budget.maxSteps,
              current: row.steps_used,
            },
          },
        )
      }

      const countsAsObservation =
        input.observationRef !== null ||
        input.eventKind === "observation.recorded"
      const nextObsUsed = row.observations_used + (countsAsObservation ? 1 : 0)
      if (countsAsObservation && nextObsUsed > budget.maxObservations) {
        throw new CoreStoreError(
          "LIMIT_EXCEEDED",
          `Research run "${runId}" exceeded maxObservations budget (${budget.maxObservations}).`,
          {
            details: {
              reason: "RUN_BUDGET_EXCEEDED",
              runId,
              budgetField: "maxObservations",
              limit: budget.maxObservations,
              current: row.observations_used,
            },
          },
        )
      }

      const elapsedMs = Math.max(
        0,
        Math.trunc(Date.parse(now) - Date.parse(row.created_at)),
      )
      if (Number.isFinite(elapsedMs) && elapsedMs > budget.maxDurationMs) {
        throw new CoreStoreError(
          "LIMIT_EXCEEDED",
          `Research run "${runId}" exceeded maxDurationMs budget (${budget.maxDurationMs} ms).`,
          {
            details: {
              reason: "RUN_BUDGET_EXCEEDED",
              runId,
              budgetField: "maxDurationMs",
              limit: budget.maxDurationMs,
              elapsedMs,
            },
          },
        )
      }

      let isNewJobLink = false
      if (input.jobId !== null) {
        const existingLink = this.db
          .prepare(
            "SELECT 1 FROM research_run_jobs WHERE run_id = ? AND job_id = ?",
          )
          .get(runId, input.jobId)
        if (!existingLink) {
          isNewJobLink = true
          const linkedJobCountRow = this.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM research_run_jobs WHERE run_id = ?",
            )
            .get(runId) as { cnt?: number } | undefined
          const linkedCount = linkedJobCountRow?.cnt ?? 0
          if (linkedCount + 1 > budget.maxJobs) {
            throw new CoreStoreError(
              "LIMIT_EXCEEDED",
              `Research run "${runId}" exceeded maxJobs budget (${budget.maxJobs}).`,
              {
                details: {
                  reason: "RUN_BUDGET_EXCEEDED",
                  runId,
                  budgetField: "maxJobs",
                  limit: budget.maxJobs,
                  current: linkedCount,
                },
              },
            )
          }
        }
      }

      if (input.parentStepId !== null) {
        const parentExists = this.db
          .prepare(
            "SELECT 1 FROM research_run_events WHERE run_id = ? AND step_id = ? LIMIT 1",
          )
          .get(runId, input.parentStepId)
        if (!parentExists) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Parent step "${input.parentStepId}" does not exist in research run "${runId}".`,
            {
              details: {
                reason: "PARENT_STEP_NOT_FOUND",
                runId,
                parentStepId: input.parentStepId,
              },
            },
          )
        }
      }

      const nextSeq = row.latest_seq + 1
      this.db
        .prepare(
          `UPDATE research_runs
           SET latest_seq = ?, steps_used = ?, observations_used = ?, updated_at = ?
           WHERE run_id = ? AND status = 'running'`,
        )
        .run(nextSeq, nextStepsUsed, nextObsUsed, now, runId)

      if (input.jobId !== null && isNewJobLink) {
        this.db
          .prepare(
            `INSERT INTO research_run_jobs (
              run_id, job_id, workspace_id, project_id, linked_at_seq, created_at
            ) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(runId, input.jobId, this.workspaceId, projectId, nextSeq, now)
      }

      if (input.reviewId !== null) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO research_run_reviews (
              run_id, review_id, workspace_id, project_id, linked_at_seq, created_at
            ) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(runId, input.reviewId, this.workspaceId, projectId, nextSeq, now)
      }

      const primaryArtifact: ArtifactRef | null =
        input.outputs[0] ?? input.inputs[0] ?? null

      emittedWorkspaceEvent = this.insertEventRowInTx({
        projectId,
        eventType: "run.step.recorded",
        operationId: opReceiptId,
        artifactRef: primaryArtifact,
        actorId,
        payload: {
          runId,
          seq: nextSeq,
          eventKind: input.eventKind,
          stepId,
          parentStepId: input.parentStepId,
          operationId: input.operationId,
          stepStatus: input.stepStatus,
          commentId: row.comment_id,
          deliveryId: row.delivery_id,
          commentGrantId: row.comment_grant_id,
          receiptOperationId: input.receiptOperationId,
          jobId: input.jobId,
          reviewId: input.reviewId,
          inputs: input.inputs,
          outputs: input.outputs,
        },
        createdAt: now,
      })

      this.db
        .prepare(
          `INSERT INTO research_run_events (
            event_id, run_id, workspace_id, project_id, seq, workspace_event_seq,
            event_kind, step_id, parent_step_id, operation_id, operation_version,
            step_status, actor_id, params_json, inputs_json, outputs_json,
            receipt_operation_id, job_id, review_id, observation_ref_json,
            duration_ms, error_code, error_message, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          eventId,
          runId,
          this.workspaceId,
          projectId,
          nextSeq,
          emittedWorkspaceEvent.sequence,
          input.eventKind,
          stepId,
          input.parentStepId,
          input.operationId,
          input.operationVersion,
          input.stepStatus,
          actorId,
          JSON.stringify(input.params),
          JSON.stringify(input.inputs),
          JSON.stringify(input.outputs),
          input.receiptOperationId,
          input.jobId,
          input.reviewId,
          input.observationRef ? JSON.stringify(input.observationRef) : null,
          input.durationMs,
          input.errorCode,
          input.errorMessage,
          now,
        )

      const updatedRun = this.hydrateResearchRunRow(
        this.selectResearchRunRow(runId)!,
      )
      const recordedEvent = this.listResearchRunEvents(runId, {
        afterSeq: nextSeq - 1,
        limit: 1,
      })[0]
      emittedRunEvent = recordedEvent

      const output = input.buildOutput({
        run: updatedRun,
        event: recordedEvent,
      })

      const receipt = this.insertOperationReceiptRow({
        operationId: opReceiptId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "run.recordStep",
        operationVersion: recordOpVersion,
        idempotencyKey: input.idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: primaryArtifact,
        result: output,
        createdAt: now,
        completedAt: now,
      })

      this.db.exec("COMMIT;")
      if (emittedWorkspaceEvent) this.emitEventToListeners(emittedWorkspaceEvent)
      if (emittedRunEvent) this.emitRunEventToListeners(emittedRunEvent)

      return {
        run: updatedRun,
        event: recordedEvent,
        output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) throw err
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to record research run step in SQLite.",
        { cause: err },
      )
    }
  }

  completeResearchRun<TOutput extends Record<string, unknown>>(input: {
    readonly projectId: string
    readonly runId: string
    readonly actorId: string
    readonly status: ResearchRunCompleteStatus
    readonly terminalReason: string
    readonly idempotencyKey: string
    readonly inputHash: string
    readonly operationVersion?: string
    readonly buildOutput: (completed: {
      readonly run: ResearchRunRecord
      readonly terminalEvent: ResearchRunEventRecord
      readonly toolAuthorization: ResearchRunToolAuthorization
      readonly reviewSummary: ResearchRunReviewSummary
      readonly linkedJobs: ResearchRunLinkedJob[]
      readonly preservedOutputs: ResearchRunPreservedOutputs
    }) => TOutput
  }): {
    readonly run: ResearchRunRecord
    readonly terminalEvent: ResearchRunEventRecord
    readonly output: TOutput
    readonly receipt: OperationReceipt
    readonly replayed: boolean
  } {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const runId = assertSafeSegment(input.runId, "runId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const operationVersion = input.operationVersion ?? "1.0.0"
    const now = this.nowFn()
    const opReceiptId = `op-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    const eventId = `runevt-${randomUUID().replaceAll("-", "").slice(0, 16)}`

    let emittedWorkspaceEvent: WorkspaceEvent | null = null
    let emittedRunEvent: ResearchRunEventRecord | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "run.complete",
        idempotencyKey: input.idempotencyKey,
      })
      if (existingReceipt) {
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${input.idempotencyKey}" for operation "run.complete" was already used with different input parameters.`,
            {
              details: {
                operationId: "run.complete",
                idempotencyKey: input.idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const replayedReceipt = this.rowToOperationReceipt(
          existingReceipt,
          true,
        )
        const replayedOutput = (replayedReceipt.result ?? {}) as TOutput
        const run = this.hydrateResearchRunRow(this.selectResearchRunRow(runId)!)
        const terminalEvent = this.listResearchRunEvents(runId, {
          afterSeq: Math.max(0, run.latestSeq - 1),
          limit: 1,
        })[0]
        this.db.exec("COMMIT;")
        return {
          run,
          terminalEvent,
          output: replayedOutput,
          receipt: replayedReceipt,
          replayed: true,
        }
      }

      const row = this.selectResearchRunRow(runId)
      if (!row) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Research run "${runId}" does not exist.`,
          { details: { reason: "RUN_NOT_FOUND", runId } },
        )
      }
      if (row.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Research run "${runId}" does not belong to project "${projectId}".`,
          { details: { reason: "CROSS_PROJECT_RUN", runId, projectId } },
        )
      }

      if (row.status !== "running") {
        const isCancelled =
          row.status === "cancelling" || row.status === "cancelled"
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Research run "${runId}" has status "${row.status}" and cannot be completed.`,
          {
            details: {
              reason: isCancelled
                ? "RUN_ALREADY_CANCELLED"
                : "RUN_ALREADY_TERMINAL",
              runId,
              runStatus: row.status,
              terminalReason: row.terminal_reason,
            },
          },
        )
      }

      const nextSeq = row.latest_seq + 1
      const eventKind: ResearchRunEventKind =
        input.status === "failed" ? "run.failed" : "run.completed"
      const stepStatus: ResearchRunStepStatus =
        input.status === "failed"
          ? "failed"
          : input.status === "partial_failure"
            ? "partial"
            : "succeeded"

      this.db
        .prepare(
          `UPDATE research_runs
           SET status = ?, terminal_reason = ?, latest_seq = ?, completed_at = ?, updated_at = ?
           WHERE run_id = ? AND status = 'running'`,
        )
        .run(input.status, input.terminalReason, nextSeq, now, now, runId)

      emittedWorkspaceEvent = this.insertEventRowInTx({
        projectId,
        eventType: eventKind,
        operationId: opReceiptId,
        actorId,
        payload: {
          runId,
          seq: nextSeq,
          status: input.status,
          terminalReason: input.terminalReason,
          commentId: row.comment_id,
          deliveryId: row.delivery_id,
          commentGrantId: row.comment_grant_id,
        },
        createdAt: now,
      })

      this.db
        .prepare(
          `INSERT INTO research_run_events (
            event_id, run_id, workspace_id, project_id, seq, workspace_event_seq,
            event_kind, step_id, parent_step_id, operation_id, operation_version,
            step_status, actor_id, params_json, inputs_json, outputs_json,
            receipt_operation_id, job_id, review_id, observation_ref_json,
            duration_ms, error_code, error_message, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'step-complete', NULL, 'run.complete', ?, ?, ?, ?, '[]', '[]', ?, NULL, NULL, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          eventId,
          runId,
          this.workspaceId,
          projectId,
          nextSeq,
          emittedWorkspaceEvent.sequence,
          eventKind,
          operationVersion,
          stepStatus,
          actorId,
          JSON.stringify({
            status: input.status,
            terminalReason: input.terminalReason,
          }),
          opReceiptId,
          input.status === "failed" ? "WORKER_FAILED" : null,
          input.status === "failed" ? input.terminalReason : null,
          now,
        )

      const updatedRun = this.hydrateResearchRunRow(
        this.selectResearchRunRow(runId)!,
      )
      const terminalEvent = this.listResearchRunEvents(runId, {
        afterSeq: nextSeq - 1,
        limit: 1,
      })[0]
      emittedRunEvent = terminalEvent

      const toolAuthorization = this.buildResearchRunToolAuthorization(updatedRun)
      const reviewSummary = this.buildResearchRunReviewSummary(runId)
      const linkedJobs = this.listResearchRunJobs(runId)
      const preservedOutputs = this.buildResearchRunPreservedOutputs(runId)

      const output = input.buildOutput({
        run: updatedRun,
        terminalEvent,
        toolAuthorization,
        reviewSummary,
        linkedJobs,
        preservedOutputs,
      })

      const receipt = this.insertOperationReceiptRow({
        operationId: opReceiptId,
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "run.complete",
        operationVersion,
        idempotencyKey: input.idempotencyKey,
        inputHash: input.inputHash,
        status: "succeeded",
        artifactRef: null,
        result: output,
        createdAt: now,
        completedAt: now,
      })

      this.db.exec("COMMIT;")
      if (emittedWorkspaceEvent) this.emitEventToListeners(emittedWorkspaceEvent)
      if (emittedRunEvent) this.emitRunEventToListeners(emittedRunEvent)

      return {
        run: updatedRun,
        terminalEvent,
        output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) throw err
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to complete research run in SQLite.",
        { cause: err },
      )
    }
  }

  requestResearchRunCancellation(input: {
    readonly projectId: string
    readonly runId: string
    readonly actorId: string
    readonly reason: string
    readonly operationVersion?: string
  }): {
    readonly run: ResearchRunRecord
    readonly cancelEvent: ResearchRunEventRecord
    readonly activeLinkedJobIds: string[]
    readonly alreadyCancelled: boolean
  } {
    this.assertOpen()
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const runId = assertSafeSegment(input.runId, "runId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const operationVersion = input.operationVersion ?? "1.0.0"
    const now = this.nowFn()
    const eventId = `runevt-${randomUUID().replaceAll("-", "").slice(0, 16)}`

    let emittedWorkspaceEvent: WorkspaceEvent | null = null
    let emittedRunEvent: ResearchRunEventRecord | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const row = this.selectResearchRunRow(runId)
      if (!row) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Research run "${runId}" does not exist.`,
          { details: { reason: "RUN_NOT_FOUND", runId } },
        )
      }
      if (row.project_id !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Research run "${runId}" does not belong to project "${projectId}".`,
          { details: { reason: "CROSS_PROJECT_RUN", runId, projectId } },
        )
      }

      if (
        row.status === "completed" ||
        row.status === "completed_no_changes" ||
        row.status === "partial_failure" ||
        row.status === "failed"
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Research run "${runId}" already reached terminal status "${row.status}" and cannot be cancelled.`,
          {
            details: {
              reason: "RUN_ALREADY_TERMINAL",
              runId,
              runStatus: row.status,
              terminalReason: row.terminal_reason,
            },
          },
        )
      }

      const activeJobRows = this.db
        .prepare(
          `SELECT rj.job_id
           FROM research_run_jobs rj
           JOIN jobs j ON j.job_id = rj.job_id
           WHERE rj.run_id = ? AND j.status IN ('queued', 'running', 'validating', 'cancelling')
           ORDER BY rj.linked_at_seq ASC, rj.job_id ASC`,
        )
        .all(runId) as Array<{ job_id: string }>
      const activeLinkedJobIds = activeJobRows.map((r) => r.job_id)

      if (row.status === "cancelled") {
        const existingRun = this.hydrateResearchRunRow(row)
        const latestEvent = this.listResearchRunEvents(runId, {
          afterSeq: Math.max(0, existingRun.latestSeq - 1),
          limit: 1,
        })[0]
        this.db.exec("COMMIT;")
        return {
          run: existingRun,
          cancelEvent: latestEvent,
          activeLinkedJobIds: [],
          alreadyCancelled: true,
        }
      }

      if (row.status === "cancelling") {
        if (activeLinkedJobIds.length === 0) {
          const nextSeq = row.latest_seq + 1
          this.db
            .prepare(
              `UPDATE research_runs
               SET status = 'cancelled', latest_seq = ?, completed_at = ?, updated_at = ?
               WHERE run_id = ? AND status = 'cancelling'`,
            )
            .run(nextSeq, now, now, runId)

          emittedWorkspaceEvent = this.insertEventRowInTx({
            projectId,
            eventType: "run.cancelled",
            operationId: "run.cancel",
            actorId,
            payload: {
              runId,
              seq: nextSeq,
              status: "cancelled",
              terminalReason: row.terminal_reason ?? input.reason,
              commentId: row.comment_id,
              deliveryId: row.delivery_id,
              commentGrantId: row.comment_grant_id,
            },
            createdAt: now,
          })

          this.db
            .prepare(
              `INSERT INTO research_run_events (
                event_id, run_id, workspace_id, project_id, seq, workspace_event_seq,
                event_kind, step_id, parent_step_id, operation_id, operation_version,
                step_status, actor_id, params_json, inputs_json, outputs_json,
                receipt_operation_id, job_id, review_id, observation_ref_json,
                duration_ms, error_code, error_message, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, 'run.cancelled', 'step-cancelled', NULL, 'run.cancel', ?, 'cancelled', ?, ?, '[]', '[]', NULL, NULL, NULL, NULL, NULL, 'CANCELLED', ?, ?)`,
            )
            .run(
              eventId,
              runId,
              this.workspaceId,
              projectId,
              nextSeq,
              emittedWorkspaceEvent.sequence,
              operationVersion,
              actorId,
              JSON.stringify({
                reason: row.terminal_reason ?? input.reason,
                finalizedAfterJobs: true,
              }),
              row.terminal_reason ?? input.reason,
              now,
            )

          const finalizedRun = this.hydrateResearchRunRow(
            this.selectResearchRunRow(runId)!,
          )
          const finalizedEvent = this.listResearchRunEvents(runId, {
            afterSeq: nextSeq - 1,
            limit: 1,
          })[0]
          emittedRunEvent = finalizedEvent
          this.db.exec("COMMIT;")
          if (emittedWorkspaceEvent)
            this.emitEventToListeners(emittedWorkspaceEvent)
          if (emittedRunEvent) this.emitRunEventToListeners(emittedRunEvent)
          return {
            run: finalizedRun,
            cancelEvent: finalizedEvent,
            activeLinkedJobIds: [],
            alreadyCancelled: true,
          }
        }

        const existingRun = this.hydrateResearchRunRow(row)
        const latestEvent = this.listResearchRunEvents(runId, {
          afterSeq: Math.max(0, existingRun.latestSeq - 1),
          limit: 1,
        })[0]
        this.db.exec("COMMIT;")
        return {
          run: existingRun,
          cancelEvent: latestEvent,
          activeLinkedJobIds,
          alreadyCancelled: true,
        }
      }

      // Transition 'running' -> 'cancelling' (if active linked jobs) or 'cancelled' (if zero active linked jobs)
      const targetStatus: ResearchRunStatus =
        activeLinkedJobIds.length > 0 ? "cancelling" : "cancelled"
      const eventKind: ResearchRunEventKind =
        targetStatus === "cancelled" ? "run.cancelled" : "run.cancelling"
      const nextSeq = row.latest_seq + 1

      this.db
        .prepare(
          `UPDATE research_runs
           SET status = ?, terminal_reason = ?, latest_seq = ?,
               cancelled_at = ?, cancelled_by = ?,
               completed_at = ?, updated_at = ?
           WHERE run_id = ? AND status = 'running'`,
        )
        .run(
          targetStatus,
          input.reason,
          nextSeq,
          now,
          actorId,
          targetStatus === "cancelled" ? now : null,
          now,
          runId,
        )

      emittedWorkspaceEvent = this.insertEventRowInTx({
        projectId,
        eventType: eventKind,
        operationId: "run.cancel",
        actorId,
        payload: {
          runId,
          seq: nextSeq,
          status: targetStatus,
          terminalReason: input.reason,
          activeLinkedJobIds,
          commentId: row.comment_id,
          deliveryId: row.delivery_id,
          commentGrantId: row.comment_grant_id,
        },
        createdAt: now,
      })

      this.db
        .prepare(
          `INSERT INTO research_run_events (
            event_id, run_id, workspace_id, project_id, seq, workspace_event_seq,
            event_kind, step_id, parent_step_id, operation_id, operation_version,
            step_status, actor_id, params_json, inputs_json, outputs_json,
            receipt_operation_id, job_id, review_id, observation_ref_json,
            duration_ms, error_code, error_message, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'run.cancel', ?, 'cancelled', ?, ?, '[]', '[]', NULL, NULL, NULL, NULL, NULL, 'CANCELLED', ?, ?)`,
        )
        .run(
          eventId,
          runId,
          this.workspaceId,
          projectId,
          nextSeq,
          emittedWorkspaceEvent.sequence,
          eventKind,
          targetStatus === "cancelled" ? "step-cancelled" : "step-cancelling",
          operationVersion,
          actorId,
          JSON.stringify({
            reason: input.reason,
            activeLinkedJobIds,
          }),
          input.reason,
          now,
        )

      const updatedRun = this.hydrateResearchRunRow(
        this.selectResearchRunRow(runId)!,
      )
      const cancelEvent = this.listResearchRunEvents(runId, {
        afterSeq: nextSeq - 1,
        limit: 1,
      })[0]
      emittedRunEvent = cancelEvent

      this.db.exec("COMMIT;")
      if (emittedWorkspaceEvent) this.emitEventToListeners(emittedWorkspaceEvent)
      if (emittedRunEvent) this.emitRunEventToListeners(emittedRunEvent)

      return {
        run: updatedRun,
        cancelEvent,
        activeLinkedJobIds,
        alreadyCancelled: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) throw err
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to cancel research run in SQLite.",
        { cause: err },
      )
    }
  }

  tryFinalizeCancellingRun(
    runId: string,
    actorId: string,
  ): {
    readonly finalized: boolean
    readonly run: ResearchRunRecord | null
    readonly cancelEvent: ResearchRunEventRecord | null
  } {
    this.assertOpen()
    if (this.schemaUserVersion < 7) {
      return { finalized: false, run: null, cancelEvent: null }
    }
    const now = this.nowFn()
    let emittedWorkspaceEvent: WorkspaceEvent | null = null
    let emittedRunEvent: ResearchRunEventRecord | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const row = this.selectResearchRunRow(runId)
      if (!row) {
        this.db.exec("COMMIT;")
        return { finalized: false, run: null, cancelEvent: null }
      }
      if (row.status !== "cancelling") {
        const existingRun = this.hydrateResearchRunRow(row)
        const latestEvent = this.listResearchRunEvents(runId, {
          afterSeq: Math.max(0, existingRun.latestSeq - 1),
          limit: 1,
        })[0] ?? null
        this.db.exec("COMMIT;")
        return { finalized: false, run: existingRun, cancelEvent: latestEvent }
      }

      const remaining = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM research_run_jobs rj
           JOIN jobs j ON j.job_id = rj.job_id
           WHERE rj.run_id = ? AND j.status IN ('queued', 'running', 'validating', 'cancelling')`,
        )
        .get(runId) as { cnt?: number } | undefined

      if ((remaining?.cnt ?? 0) > 0) {
        const currentRun = this.hydrateResearchRunRow(row)
        const latestEvent = this.listResearchRunEvents(runId, {
          afterSeq: Math.max(0, currentRun.latestSeq - 1),
          limit: 1,
        })[0] ?? null
        this.db.exec("COMMIT;")
        return { finalized: false, run: currentRun, cancelEvent: latestEvent }
      }

      const nextSeq = row.latest_seq + 1
      const eventId = `runevt-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const reason =
        row.terminal_reason ?? "Run cancelled and all linked jobs terminated."

      this.db
        .prepare(
          `UPDATE research_runs
           SET status = 'cancelled', latest_seq = ?, completed_at = ?, updated_at = ?
           WHERE run_id = ? AND status = 'cancelling'`,
        )
        .run(nextSeq, now, now, runId)

      emittedWorkspaceEvent = this.insertEventRowInTx({
        projectId: row.project_id,
        eventType: "run.cancelled",
        operationId: "run.cancel",
        actorId,
        payload: {
          runId,
          seq: nextSeq,
          status: "cancelled",
          terminalReason: reason,
          commentId: row.comment_id,
          deliveryId: row.delivery_id,
          commentGrantId: row.comment_grant_id,
        },
        createdAt: now,
      })

      this.db
        .prepare(
          `INSERT INTO research_run_events (
            event_id, run_id, workspace_id, project_id, seq, workspace_event_seq,
            event_kind, step_id, parent_step_id, operation_id, operation_version,
            step_status, actor_id, params_json, inputs_json, outputs_json,
            receipt_operation_id, job_id, review_id, observation_ref_json,
            duration_ms, error_code, error_message, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'run.cancelled', 'step-cancelled', NULL, 'run.cancel', '1.0.0', 'cancelled', ?, ?, '[]', '[]', NULL, NULL, NULL, NULL, NULL, 'CANCELLED', ?, ?)`,
        )
        .run(
          eventId,
          runId,
          this.workspaceId,
          row.project_id,
          nextSeq,
          emittedWorkspaceEvent.sequence,
          actorId,
          JSON.stringify({ reason, finalizedAfterJobs: true }),
          reason,
          now,
        )

      const finalizedRun = this.hydrateResearchRunRow(
        this.selectResearchRunRow(runId)!,
      )
      const cancelEvent = this.listResearchRunEvents(runId, {
        afterSeq: nextSeq - 1,
        limit: 1,
      })[0]
      emittedRunEvent = cancelEvent

      this.db.exec("COMMIT;")
      if (emittedWorkspaceEvent) this.emitEventToListeners(emittedWorkspaceEvent)
      if (emittedRunEvent) this.emitRunEventToListeners(emittedRunEvent)

      return { finalized: true, run: finalizedRun, cancelEvent }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      throw err
    }
  }

  private tryFinalizeCancellingRunsForJob(jobId: string, actorId: string): void {
    if (this.closed || this.schemaUserVersion < 7) return
    try {
      const rows = this.db
        .prepare(
          `SELECT r.run_id
           FROM research_run_jobs rj
           JOIN research_runs r ON r.run_id = rj.run_id
           WHERE rj.job_id = ? AND r.workspace_id = ? AND r.status = 'cancelling'`,
        )
        .all(jobId, this.workspaceId) as Array<{ run_id: string }>
      for (const row of rows) {
        this.tryFinalizeCancellingRun(row.run_id, actorId)
      }
    } catch {
      // isolate background run finalization errors when store is closing
    }
  }

  // ===========================================================================
  // Research Run Evidence Archiving, Retention Protection & Ephemeral Cache (MS-39 / RUN-01.b, Migration v8)
  // ===========================================================================

  private parsePngDimensions(
    bytes: Uint8Array,
  ): { readonly widthPx: number; readonly heightPx: number } | null {
    if (bytes.byteLength < 24) return null
    if (
      bytes[0] !== 0x89 ||
      bytes[1] !== 0x50 ||
      bytes[2] !== 0x4e ||
      bytes[3] !== 0x47 ||
      bytes[4] !== 0x0d ||
      bytes[5] !== 0x0a ||
      bytes[6] !== 0x1a ||
      bytes[7] !== 0x0a
    ) {
      return null
    }
    // Check IHDR chunk signature at bytes 12..15
    if (
      bytes[12] !== 0x49 ||
      bytes[13] !== 0x48 ||
      bytes[14] !== 0x44 ||
      bytes[15] !== 0x52
    ) {
      return null
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const widthPx = view.getUint32(16, false)
    const heightPx = view.getUint32(20, false)
    if (widthPx < 1 || heightPx < 1) return null
    return { widthPx, heightPx }
  }

  private promoteBytesToImmutableCas(
    bytes: Uint8Array,
    mediaType: string,
  ): AssetRef {
    const safeMediaType = validateMediaType(mediaType)
    const sha256 = sha256Bytes(bytes)
    const byteLength = bytes.byteLength
    const assetId = assetIdFromSha256(sha256)
    const targetPath = assetDiskPath(this.paths.rootDir, sha256)
    const parentDir = resolveContainedPath(
      this.paths.rootDir,
      "assets",
      "sha256",
      sha256.slice(0, 2),
      sha256.slice(2, 4),
    )
    mkdirSync(parentDir, { recursive: true })

    if (existsSync(targetPath)) {
      const existing = readFileSync(targetPath)
      const existingSha = sha256Bytes(existing)
      if (existing.byteLength !== byteLength || existingSha !== sha256) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          "Existing content-addressed asset on disk failed integrity check while promoting archive evidence.",
          {
            details: {
              expectedSha256: sha256,
              actualSha256: existingSha,
              expectedByteLength: byteLength,
              actualByteLength: existing.byteLength,
            },
          },
        )
      }
    } else {
      const tmpPath = resolveContainedPath(
        this.paths.rootDir,
        "assets",
        "sha256",
        sha256.slice(0, 2),
        sha256.slice(2, 4),
        `.${sha256}.${randomUUID().replaceAll("-", "").slice(0, 8)}.tmp`,
      )
      writeFileDurably(tmpPath, bytes)
      try {
        renameSync(tmpPath, targetPath)
      } catch (err) {
        try {
          if (existsSync(tmpPath)) unlinkSync(tmpPath)
        } catch {
          // ignore
        }
        if (!existsSync(targetPath)) {
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            "Failed to promote archived evidence asset into immutable CAS storage.",
            { retryable: true, cause: err },
          )
        }
      }
    }

    return AssetRefSchema.parse({
      assetId,
      sha256,
      mediaType: safeMediaType,
      byteLength,
    })
  }

  private extractSegmentIdsForArchiveOutput(rev: RevisionRecord): string[] {
    const ids = new Set<string>()
    const payload = rev.payload as Record<string, unknown>
    if (Array.isArray(payload.segments)) {
      for (const seg of payload.segments) {
        if (
          seg &&
          typeof seg === "object" &&
          typeof (seg as { segmentId?: unknown }).segmentId === "string"
        ) {
          ids.add((seg as { segmentId: string }).segmentId)
        }
      }
    }
    if (typeof payload.segmentId === "string" && payload.segmentId.length > 0) {
      ids.add(payload.segmentId)
    }
    if (
      typeof payload.sourceSegmentId === "string" &&
      payload.sourceSegmentId.length > 0
    ) {
      ids.add(payload.sourceSegmentId)
    }
    for (const key of ["endpointA", "endpointB", "positiveOutput", "negativeOutput"]) {
      const sub = payload[key] as { segmentId?: unknown } | undefined
      if (sub && typeof sub.segmentId === "string" && sub.segmentId.length > 0) {
        ids.add(sub.segmentId)
      }
    }
    if (Array.isArray(payload.sourceProvenance)) {
      for (const src of payload.sourceProvenance) {
        if (
          src &&
          typeof src === "object" &&
          typeof (src as { segmentId?: unknown }).segmentId === "string"
        ) {
          ids.add((src as { segmentId: string }).segmentId)
        }
      }
    }
    return [...ids].sort()
  }

  clearEphemeralCache(): {
    readonly clearedFilesCount: number
    readonly clearedBytes: number
    readonly protectedArchivedAssetsCount: number
  } {
    this.assertOpen()
    let clearedFilesCount = 0
    let clearedBytes = 0

    const countDir = (dir: string): void => {
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        const st = statSync(full)
        if (st.isDirectory()) {
          countDir(full)
        } else if (st.isFile()) {
          clearedFilesCount += 1
          clearedBytes += st.size
        }
      }
    }

    countDir(this.paths.cacheDerivedDir)
    if (existsSync(this.paths.cacheDerivedDir)) {
      for (const entry of readdirSync(this.paths.cacheDerivedDir)) {
        rmSync(join(this.paths.cacheDerivedDir, entry), {
          recursive: true,
          force: true,
        })
      }
    }
    mkdirSync(this.paths.cacheDerivedDir, { recursive: true })

    let protectedArchivedAssetsCount = 0
    if (this.schemaUserVersion >= 8) {
      const row = this.db
        .prepare(
          "SELECT COUNT(DISTINCT asset_id) AS cnt FROM asset_retention_pins WHERE workspace_id = ?",
        )
        .get(this.workspaceId) as { cnt?: number } | undefined
      protectedArchivedAssetsCount = row?.cnt ?? 0
    }

    return {
      clearedFilesCount,
      clearedBytes,
      protectedArchivedAssetsCount,
    }
  }

  getSqliteMutationCounters(): {
    readonly jobsCount: number
    readonly operationsCount: number
    readonly artifactsCount: number
    readonly revisionsCount: number
    readonly eventsCount: number
    readonly runEventsCount: number
  } {
    this.assertOpen()
    const countOf = (table: string): number => {
      const row = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${table}`)
        .get() as { cnt?: number } | undefined
      return row?.cnt ?? 0
    }
    return {
      jobsCount: countOf("jobs"),
      operationsCount: countOf("operations"),
      artifactsCount: countOf("artifacts"),
      revisionsCount: countOf("revisions"),
      eventsCount: countOf("events"),
      runEventsCount:
        this.schemaUserVersion >= 7 ? countOf("research_run_events") : 0,
    }
  }

  listResearchRunArchiveRevisions(runId: string): Array<{
    readonly runId: string
    readonly manifestRef: ArtifactRef
    readonly fromSequence: number
    readonly toSequence: number
    readonly manifestSha256: string
    readonly archivedBy: string
    readonly reason: string | null
    readonly createdAt: string
  }> {
    this.assertOpen()
    if (this.schemaUserVersion < 8) return []
    const rows = this.db
      .prepare(
        `SELECT run_id, manifest_artifact_id, manifest_revision,
                from_sequence, to_sequence, manifest_sha256,
                archived_by, reason, created_at
         FROM research_run_archives
         WHERE run_id = ? AND workspace_id = ?
         ORDER BY manifest_revision ASC`,
      )
      .all(runId, this.workspaceId) as Array<{
      run_id: string
      manifest_artifact_id: string
      manifest_revision: number
      from_sequence: number
      to_sequence: number
      manifest_sha256: string
      archived_by: string
      reason: string | null
      created_at: string
    }>
    return rows.map((row) => ({
      runId: row.run_id,
      manifestRef: {
        id: row.manifest_artifact_id,
        revision: row.manifest_revision,
      },
      fromSequence: row.from_sequence,
      toSequence: row.to_sequence,
      manifestSha256: row.manifest_sha256,
      archivedBy: row.archived_by,
      reason: row.reason,
      createdAt: row.created_at,
    }))
  }

  getLatestResearchRunArchiveRef(runId: string): ArtifactRef | null {
    this.assertOpen()
    const archives = this.listResearchRunArchiveRevisions(runId)
    if (archives.length === 0) return null
    return archives[archives.length - 1]!.manifestRef
  }

  getResearchRunArchiveByManifest(manifestRef: ArtifactRef): {
    readonly runId: string
    readonly projectId: string
    readonly manifestRef: ArtifactRef
    readonly fromSequence: number
    readonly toSequence: number
    readonly manifestSha256: string
  } | null {
    this.assertOpen()
    if (this.schemaUserVersion < 8) return null
    const row = this.db
      .prepare(
        `SELECT run_id, project_id, manifest_artifact_id, manifest_revision,
                from_sequence, to_sequence, manifest_sha256
         FROM research_run_archives
         WHERE manifest_artifact_id = ? AND manifest_revision = ? AND workspace_id = ?`,
      )
      .get(manifestRef.id, manifestRef.revision, this.workspaceId) as
      | {
          run_id: string
          project_id: string
          manifest_artifact_id: string
          manifest_revision: number
          from_sequence: number
          to_sequence: number
          manifest_sha256: string
        }
      | undefined
    if (!row) return null
    return {
      runId: row.run_id,
      projectId: row.project_id,
      manifestRef: {
        id: row.manifest_artifact_id,
        revision: row.manifest_revision,
      },
      fromSequence: row.from_sequence,
      toSequence: row.to_sequence,
      manifestSha256: row.manifest_sha256,
    }
  }

  isAssetRetentionProtected(assetId: string): boolean {
    this.assertOpen()
    if (this.schemaUserVersion < 8) return false
    const row = this.db
      .prepare(
        `SELECT 1 AS ok
         FROM asset_retention_pins
         WHERE workspace_id = ? AND (asset_id = ? OR source_asset_id = ?)
         LIMIT 1`,
      )
      .get(this.workspaceId, assetId, assetId) as { ok?: number } | undefined
    return row?.ok === 1
  }

  getAssetAuthorizationBindings(assetId: string): {
    readonly revisions: Array<{
      readonly revision: RevisionRecord
      readonly role: string
    }>
    readonly retentionPins: Array<{
      readonly runId: string | null
      readonly manifestRef: ArtifactRef
      readonly projectId: string
      readonly assetId: string
      readonly sourceAssetId: string | null
    }>
    readonly runObservationEvents: Array<{
      readonly runId: string
      readonly projectId: string
      readonly commentGrantId: string | null
      readonly segmentIds: string[]
    }>
  } {
    this.assertOpen()

    // Resolve all revisions referencing this asset (directly or via promoted retention pin)
    const revRows = this.db
      .prepare(
        `SELECT DISTINCT ra.artifact_id, ra.revision, ra.role
         FROM revision_assets ra
         WHERE ra.asset_id = ?
         ORDER BY ra.artifact_id ASC, ra.revision ASC`,
      )
      .all(assetId) as Array<{
      artifact_id: string
      revision: number
      role: string
    }>
    const revisions: Array<{ revision: RevisionRecord; role: string }> = []
    for (const r of revRows) {
      const rev = this.getRevision({ id: r.artifact_id, revision: r.revision })
      if (rev) {
        revisions.push({ revision: rev, role: r.role })
      }
    }

    const retentionPins: Array<{
      runId: string | null
      manifestRef: ArtifactRef
      projectId: string
      assetId: string
      sourceAssetId: string | null
    }> = []
    if (this.schemaUserVersion >= 8) {
      const pinRows = this.db
        .prepare(
          `SELECT run_id, manifest_artifact_id, manifest_revision, project_id, asset_id, source_asset_id
           FROM asset_retention_pins
           WHERE workspace_id = ?
             AND (asset_id = ? OR source_asset_id = ?)
             AND retention_policy NOT LIKE 'export-snapshot:%'
           ORDER BY manifest_revision ASC`,
        )
        .all(this.workspaceId, assetId, assetId) as Array<{
        run_id: string | null
        manifest_artifact_id: string
        manifest_revision: number
        project_id: string
        asset_id: string
        source_asset_id: string | null
      }>
      for (const p of pinRows) {
        retentionPins.push({
          runId: p.run_id,
          manifestRef: {
            id: p.manifest_artifact_id,
            revision: p.manifest_revision,
          },
          projectId: p.project_id,
          assetId: p.asset_id,
          sourceAssetId: p.source_asset_id,
        })
      }
    }

    const runObservationEvents: Array<{
      runId: string
      projectId: string
      commentGrantId: string | null
      segmentIds: string[]
    }> = []
    if (this.schemaUserVersion >= 7) {
      const evtRows = this.db
        .prepare(
          `SELECT e.run_id, e.project_id, r.comment_grant_id, e.observation_ref_json
           FROM research_run_events e
           JOIN research_runs r ON r.run_id = e.run_id
           WHERE e.workspace_id = ? AND e.observation_ref_json IS NOT NULL`,
        )
        .all(this.workspaceId) as Array<{
        run_id: string
        project_id: string
        comment_grant_id: string | null
        observation_ref_json: string
      }>
      for (const row of evtRows) {
        try {
          const parsed = JSON.parse(row.observation_ref_json) as {
            imageAssetId?: unknown
            companionImageAssetIds?: unknown
            segmentIds?: unknown
          }
          const companionIds = Array.isArray(parsed.companionImageAssetIds)
            ? parsed.companionImageAssetIds.filter(
                (s): s is string => typeof s === "string" && s.length > 0,
              )
            : []
          if (parsed.imageAssetId === assetId || companionIds.includes(assetId)) {
            const segIds = Array.isArray(parsed.segmentIds)
              ? parsed.segmentIds.filter(
                  (s): s is string => typeof s === "string" && s.length > 0,
                )
              : []
            runObservationEvents.push({
              runId: row.run_id,
              projectId: row.project_id,
              commentGrantId: row.comment_grant_id,
              segmentIds: segIds,
            })
          }
        } catch {
          // ignore malformed json
        }
      }
    }

    return { revisions, retentionPins, runObservationEvents }
  }

  archiveResearchRun<TOutput extends Record<string, unknown>>(input: {
    readonly projectId: string
    readonly runId: string
    readonly manifestArtifactId?: string
    readonly toSequence?: number
    readonly actorId: string
    readonly reason?: string | null
    readonly environmentVersion?: string
    readonly evidenceMetadata?: Readonly<
      Record<string, RunArchiveEvidenceOverride>
    >
    readonly idempotencyKey?: string | null
    readonly inputHash?: string | null
    readonly operationVersion?: string
    readonly buildOutput: (archived: {
      readonly manifestRef: ArtifactRef
      readonly manifestSha256: string
      readonly manifest: ResearchRunManifestPayload
      readonly pinnedAssetCount: number
      readonly retentionPinIds: readonly string[]
    }) => TOutput
  }): {
    readonly manifestRef: ArtifactRef
    readonly manifestSha256: string
    readonly manifest: ResearchRunManifestPayload
    readonly pinnedAssetCount: number
    readonly retentionPinIds: readonly string[]
    readonly output: TOutput
    readonly receipt: OperationReceipt | null
    readonly replayed: boolean
  } {
    this.assertOpen()
    if (this.schemaUserVersion < 8) {
      throw new CoreStoreError(
        "UNSUPPORTED_SCHEMA_VERSION",
        "Research run archiving requires workspace schema version >= 8.",
      )
    }

    const projectId = assertSafeSegment(input.projectId, "projectId")
    const runId = assertSafeSegment(input.runId, "runId")
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const operationVersion = input.operationVersion ?? "1.0.0"

    // Fast-path idempotency replay before any asset promotion or writes
    if (input.idempotencyKey && input.inputHash) {
      const existingReceipt = this.findOperationReceiptRow({
        scopeKey: projectId,
        projectId,
        actorId,
        operationName: "run.archive",
        idempotencyKey: input.idempotencyKey,
      })
      if (existingReceipt) {
        if (existingReceipt.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${input.idempotencyKey}" for operation "run.archive" was already used with different input parameters.`,
            {
              details: {
                operationId: "run.archive",
                idempotencyKey: input.idempotencyKey,
                existingOperationId: existingReceipt.operation_id,
              },
            },
          )
        }
        const replayedReceipt = this.rowToOperationReceipt(existingReceipt, true)
        const replayedOutput = (replayedReceipt.result ?? {}) as TOutput
        const parsedOut = replayedOutput as unknown as {
          manifestRef: ArtifactRef
          manifestSha256: string
          manifest: ResearchRunManifestPayload
          pinnedAssetCount: number
          retentionPinIds: string[]
        }
        return {
          manifestRef: parsedOut.manifestRef,
          manifestSha256: parsedOut.manifestSha256,
          manifest: parsedOut.manifest,
          pinnedAssetCount: parsedOut.pinnedAssetCount ?? 0,
          retentionPinIds: parsedOut.retentionPinIds ?? [],
          output: replayedOutput,
          receipt: replayedReceipt,
          replayed: true,
        }
      }
    }

    const run = this.getResearchRun(runId)
    if (!run) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Research run "${runId}" does not exist.`,
        { details: { reason: "RUN_NOT_FOUND", runId } },
      )
    }
    if (run.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Research run "${runId}" does not belong to project "${projectId}".`,
        { details: { reason: "CROSS_PROJECT_RUN", runId, projectId } },
      )
    }

    const manifestArtifactId = input.manifestArtifactId
      ? assertSafeSegment(input.manifestArtifactId, "manifestArtifactId")
      : run.latestArchiveRef?.id ?? `run-archive-${runId}`

    const existingManifestArtifact = this.getArtifact(manifestArtifactId)
    if (existingManifestArtifact) {
      if (existingManifestArtifact.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Archive manifest artifact "${manifestArtifactId}" does not belong to project "${projectId}".`,
          {
            details: {
              reason: "CROSS_PROJECT_ARTIFACT",
              artifactId: manifestArtifactId,
              projectId,
            },
          },
        )
      }
      if (existingManifestArtifact.kind !== "research-run") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Artifact "${manifestArtifactId}" already exists with kind "${existingManifestArtifact.kind}", expected "research-run".`,
          {
            details: {
              reason: "ARTIFACT_KIND_MISMATCH",
              artifactId: manifestArtifactId,
              kind: existingManifestArtifact.kind,
            },
          },
        )
      }
    }

    // Carry forward prior archived evidence metadata if available (so late verdict re-archive works even after ephemeral cache clear)
    const priorEvidenceByObsId = new Map<string, ResearchRunObservationEvidence>()
    if (run.latestArchiveRef) {
      const priorRev = this.getRevision(run.latestArchiveRef)
      if (priorRev && priorRev.kind === "research-run") {
        const parsedPrior = ResearchRunManifestPayloadSchema.safeParse(
          priorRev.payload,
        )
        if (parsedPrior.success) {
          for (const ev of parsedPrior.data.observationEvidence) {
            priorEvidenceByObsId.set(ev.observationId, ev)
          }
        }
      }
    }

    const allEvents = this.listResearchRunEvents(runId, {
      afterSeq: 0,
      limit: 10_000,
    })
    if (allEvents.length === 0) {
      throw new CoreStoreError(
        "REVISION_CONFLICT",
        `Research run "${runId}" has no recorded events to archive.`,
        { details: { reason: "RUN_EMPTY", runId } },
      )
    }

    const maxAvailableSeq = allEvents[allEvents.length - 1]!.seq
    const toSequence = input.toSequence ?? maxAvailableSeq
    if (toSequence < 1 || toSequence > maxAvailableSeq) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Requested archive toSequence (${toSequence}) is outside run "${runId}" sequence range 1..${maxAvailableSeq}.`,
        {
          details: {
            runId,
            requestedToSequence: toSequence,
            maxAvailableSeq,
          },
        },
      )
    }

    const selectedEvents = allEvents.filter((evt) => evt.seq <= toSequence)
    const fromSequence = selectedEvents[0]!.seq
    const effectiveToSequence = selectedEvents[selectedEvents.length - 1]!.seq
    const defaultEnvVersion =
      input.environmentVersion?.trim() ||
      `node-${process.versions.node}/sqlite-v${this.schemaUserVersion}`
    const defaultAlgVersion = "medical-spatial-core-run-v1"
    const now = this.nowFn()

    const promotedAssets = new Map<
      string,
      {
        readonly asset: AssetRef
        readonly role: string
        readonly sourceAssetId: string | null
      }
    >()
    const sourceRefsMap = new Map<string, ArtifactRef>()
    for (const pinned of run.inputRevisions) {
      sourceRefsMap.set(
        `${pinned.artifact.id}@${pinned.artifact.revision}`,
        pinned.artifact,
      )
    }

    const stepRecords: ResearchRunArchiveStepRecord[] = []
    const observationEvidence: ResearchRunObservationEvidence[] = []
    const outputArtifactsMap = new Map<
      string,
      ResearchRunArchivedOutputArtifact
    >()
    const reviewIdSet = new Set<string>(run.linkedReviewIds)
    const reviewLinkedSeq = new Map<string, number>()
    const reviewVerdictSeq = new Map<string, number>()
    const runExceptions: ResearchRunEvidenceAnomaly[] = []
    const runAnomalies: ResearchRunEvidenceAnomaly[] = []

    let totalDurationMs = 0
    let totalFrames = 0
    let totalPixels = 0
    let totalEvidenceBytes = 0

    for (const evt of selectedEvents) {
      const outputContentDigests: Record<string, string> = {}
      for (const inp of evt.inputs) {
        if (this.getRevision(inp)) {
          sourceRefsMap.set(`${inp.id}@${inp.revision}`, inp)
        }
      }
      for (const outRef of evt.outputs) {
        const outRev = this.getRevision(outRef)
        if (outRev) {
          sourceRefsMap.set(`${outRef.id}@${outRef.revision}`, outRef)
          outputContentDigests[`${outRef.id}@${outRef.revision}`] =
            outRev.contentSha256
          const outKey = `${outRef.id}@${outRef.revision}`
          if (!outputArtifactsMap.has(outKey)) {
            const pinnedIds: string[] = []
            for (const a of outRev.assets) {
              pinnedIds.push(a.assetId)
              if (!promotedAssets.has(a.assetId)) {
                promotedAssets.set(a.assetId, {
                  asset: a,
                  role: "output-evidence",
                  sourceAssetId: null,
                })
              }
            }
            outputArtifactsMap.set(
              outKey,
              ResearchRunArchivedOutputArtifactSchema.parse({
                artifact: outRef,
                kind: outRev.kind,
                contentSha256: outRev.contentSha256,
                segmentIds: this.extractSegmentIdsForArchiveOutput(outRev),
                producedAtSeq: evt.seq,
                stepId: evt.stepId,
                operationId: evt.operationId,
                pinnedAssetIds: pinnedIds,
              }),
            )
          }
        }
      }

      if (evt.reviewId) {
        reviewIdSet.add(evt.reviewId)
        if (!reviewLinkedSeq.has(evt.reviewId)) {
          reviewLinkedSeq.set(evt.reviewId, evt.seq)
        }
        if (evt.eventKind === "review.verdict_linked") {
          reviewVerdictSeq.set(evt.reviewId, evt.seq)
        }
      }

      if (evt.durationMs !== null) {
        totalDurationMs += evt.durationMs
      }

      if (evt.errorCode || evt.errorMessage) {
        runExceptions.push(
          ResearchRunEvidenceAnomalySchema.parse({
            code: evt.errorCode ?? "STEP_ERROR",
            message:
              evt.errorMessage ??
              `Step "${evt.stepId}" (${evt.operationId}) recorded status "${evt.stepStatus}".`,
            severity: evt.stepStatus === "failed" ? "error" : "warning",
          }),
        )
      }

      const stripVolatileForStepDigest = (val: unknown): unknown => {
        if (val === null || val === undefined || typeof val !== "object") {
          return val
        }
        if (Array.isArray(val)) {
          return val.map((item) => stripVolatileForStepDigest(item))
        }
        const volatileKeys = new Set([
          "artifactId",
          "id",
          "revision",
          "operationId",
          "measurementId",
          "observationId",
          "createdAt",
          "updatedAt",
          "computedAt",
          "completedAt",
          "archivedAt",
          "provenance",
          "jobId",
          "receiptOperationId",
        ])
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          if (volatileKeys.has(k)) continue
          out[k] = stripVolatileForStepDigest(v)
        }
        return out
      }

      let outputResultDigestSha256: string | null = null
      if (evt.receiptOperationId) {
        const linkedReceipt = this.getOperationReceiptById(
          evt.receiptOperationId,
        )
        if (linkedReceipt?.result) {
          outputResultDigestSha256 = sha256CanonicalJson(
            stripVolatileForStepDigest(linkedReceipt.result),
          )
        }
      }
      if (!outputResultDigestSha256) {
        const rawExpectedDigest = evt.params.expectedOutputDigestSha256
        if (
          typeof rawExpectedDigest === "string" &&
          SHA256_RE.test(rawExpectedDigest)
        ) {
          outputResultDigestSha256 = rawExpectedDigest
        } else if (
          evt.params.expectedOutput !== undefined &&
          evt.params.expectedOutput !== null &&
          typeof evt.params.expectedOutput === "object"
        ) {
          outputResultDigestSha256 = sha256CanonicalJson(
            stripVolatileForStepDigest(evt.params.expectedOutput),
          )
        }
      }

      stepRecords.push(
        ResearchRunArchiveStepRecordSchema.parse({
          seq: evt.seq,
          eventId: evt.eventId,
          eventKind: evt.eventKind,
          stepId: evt.stepId,
          parentStepId: evt.parentStepId,
          operationId: evt.operationId,
          operationVersion: evt.operationVersion,
          stepStatus: evt.stepStatus,
          actorId: evt.actorId,
          params: evt.params,
          inputs: evt.inputs,
          outputs: evt.outputs,
          outputContentDigests,
          outputResultDigestSha256,
          receiptOperationId: evt.receiptOperationId,
          jobId: evt.jobId,
          reviewId: evt.reviewId,
          observationId: evt.observationRef?.observationId ?? null,
          algorithmVersion:
            evt.observationRef?.algorithmVersion ??
            (evt.operationVersion
              ? `${evt.operationId}@${evt.operationVersion}`
              : defaultAlgVersion),
          engineVersion:
            evt.observationRef?.engineVersion ?? CORE_ENGINE_VERSION,
          environmentVersion:
            evt.observationRef?.environmentVersion ?? defaultEnvVersion,
          durationMs: evt.durationMs,
          errorCode: evt.errorCode,
          errorMessage: evt.errorMessage,
          createdAt: evt.createdAt,
        }),
      )

      if (evt.observationRef) {
        const obsRef = evt.observationRef
        const override = input.evidenceMetadata?.[obsRef.observationId]
        const prior = priorEvidenceByObsId.get(obsRef.observationId)

        let pinnedAsset: ResearchRunPinnedAsset | null = null
        let detectedDims: { widthPx: number; heightPx: number } | null = null
        const evExceptions: ResearchRunEvidenceAnomaly[] = []
        const evAnomalies: ResearchRunEvidenceAnomaly[] = [
          ...(obsRef.anomalies ?? []),
          ...(override?.anomalies ?? []),
        ]

        if (obsRef.imageAssetId) {
          const readInfo = this.getAssetDiskPath(obsRef.imageAssetId)
          if (readInfo && existsSync(readInfo.diskPath)) {
            const rawBytes = readFileSync(readInfo.diskPath)
            const promoted = this.promoteBytesToImmutableCas(
              rawBytes,
              readInfo.asset.mediaType,
            )
            if (promoted.mediaType === "image/png") {
              detectedDims = this.parsePngDimensions(rawBytes)
            }
            const sourceAssetId =
              obsRef.imageAssetId !== promoted.assetId
                ? obsRef.imageAssetId
                : null
            promotedAssets.set(promoted.assetId, {
              asset: promoted,
              role: "observation-evidence",
              sourceAssetId,
            })
            pinnedAsset = ResearchRunPinnedAssetSchema.parse({
              assetId: promoted.assetId,
              sourceAssetId,
              sha256: promoted.sha256,
              byteLength: promoted.byteLength,
              mediaType: promoted.mediaType,
              retentionProtected: true,
              retentionPinId: null,
            })
          } else if (prior?.pinnedAsset) {
            pinnedAsset = prior.pinnedAsset
            promotedAssets.set(prior.pinnedAsset.assetId, {
              asset: AssetRefSchema.parse({
                assetId: prior.pinnedAsset.assetId,
                sha256: prior.pinnedAsset.sha256,
                mediaType: prior.pinnedAsset.mediaType,
                byteLength: prior.pinnedAsset.byteLength,
              }),
              role: "observation-evidence",
              sourceAssetId: prior.pinnedAsset.sourceAssetId,
            })
          } else {
            throw new CoreStoreError(
              "CORRUPT_ASSET",
              `Cannot archive observation "${obsRef.observationId}": referenced asset "${obsRef.imageAssetId}" is missing from storage.`,
              {
                details: {
                  reason: "EVIDENCE_MISSING",
                  observationId: obsRef.observationId,
                  assetId: obsRef.imageAssetId,
                },
              },
            )
          }
        } else if (prior?.pinnedAsset) {
          pinnedAsset = prior.pinnedAsset
        }

        // Also promote & pin any companion orthogonal observation PNGs (e.g. image.crop includeOrthogonalPlanes)
        for (const companionAssetId of obsRef.companionImageAssetIds ?? []) {
          const companionRead = this.getAssetDiskPath(companionAssetId)
          if (companionRead && existsSync(companionRead.diskPath)) {
            const companionBytes = readFileSync(companionRead.diskPath)
            const promotedCompanion = this.promoteBytesToImmutableCas(
              companionBytes,
              companionRead.asset.mediaType,
            )
            const companionSourceId =
              companionAssetId !== promotedCompanion.assetId
                ? companionAssetId
                : null
            if (!promotedAssets.has(promotedCompanion.assetId)) {
              promotedAssets.set(promotedCompanion.assetId, {
                asset: promotedCompanion,
                role: "observation-evidence",
                sourceAssetId: companionSourceId,
              })
            }
          }
        }

        const explicitRecipe =
          override?.reconstructionRecipe ??
          obsRef.reconstructionRecipe ??
          prior?.reconstructionRecipe ??
          null

        let reconstructionRecipe = explicitRecipe
        if (!reconstructionRecipe && !pinnedAsset) {
          // Synthesize exact canonical deterministic reconstruction recipe when no image asset is attached
          const recipeInputs =
            evt.inputs.length > 0
              ? evt.inputs
              : run.inputRevisions.map((r) => r.artifact)
          const recipeParams = {
            ...evt.params,
            ...(obsRef.plane ? { plane: obsRef.plane } : {}),
            ...(obsRef.sliceIndex !== undefined
              ? { sliceIndex: obsRef.sliceIndex }
              : {}),
          }
          const canonicalDigestSha256 = sha256CanonicalJson({
            operationId: evt.operationId,
            operationVersion: evt.operationVersion ?? "1.0.0",
            inputRefs: recipeInputs,
            params: recipeParams,
          })
          reconstructionRecipe = {
            operationId: evt.operationId,
            operationVersion: evt.operationVersion ?? "1.0.0",
            inputRefs: recipeInputs,
            params: recipeParams,
            canonicalDigestSha256,
          }
        }

        const pinMode =
          pinnedAsset && reconstructionRecipe
            ? "pinned_asset_and_recipe"
            : pinnedAsset
              ? "pinned_asset"
              : "deterministic_recipe"

        const widthPx =
          override?.widthPx ??
          obsRef.widthPx ??
          detectedDims?.widthPx ??
          prior?.actualOutputDimensions.widthPx ??
          null
        const heightPx =
          override?.heightPx ??
          obsRef.heightPx ??
          detectedDims?.heightPx ??
          prior?.actualOutputDimensions.heightPx ??
          null
        const frameCount =
          override?.frameCount ??
          obsRef.frameCount ??
          prior?.actualOutputDimensions.frameCount ??
          1
        const pixelCount =
          obsRef.pixelCount ??
          (widthPx !== null && heightPx !== null
            ? widthPx * heightPx * Math.max(1, frameCount)
            : prior?.actualOutputDimensions.pixelCount ?? null)

        const spatialMapping =
          override?.spatialMapping ??
          obsRef.spatialMapping ??
          prior?.spatialMapping ?? {
            frameId: null,
            plane: obsRef.plane ?? null,
            sliceIndex: obsRef.sliceIndex ?? null,
            pixelConvention: pinnedAsset ? "zero-based pixel center" : null,
            originLPS: null,
            stepULPS: null,
            stepVLPS: null,
            actualVoxelBounds: null,
            requestedVoxelBounds: null,
            clipped: null,
            missingFrameFlag: null,
            windowWidth: null,
            windowLevel: null,
            transformsApplied: null,
          }

        if (spatialMapping.clipped === true) {
          evAnomalies.push(
            ResearchRunEvidenceAnomalySchema.parse({
              code: "OBSERVATION_CLIPPED",
              message: `Observation "${obsRef.observationId}" bounds were clipped to volume edges.`,
              severity: "info",
            }),
          )
        }
        if (spatialMapping.missingFrameFlag === true) {
          evAnomalies.push(
            ResearchRunEvidenceAnomalySchema.parse({
              code: "MISSING_FRAME",
              message: `Observation "${obsRef.observationId}" reported missingFrameFlag=true.`,
              severity: "warning",
            }),
          )
        }
        if (evt.errorCode || evt.errorMessage) {
          evExceptions.push(
            ResearchRunEvidenceAnomalySchema.parse({
              code: evt.errorCode ?? "OBSERVATION_STEP_ERROR",
              message:
                evt.errorMessage ??
                `Observation step "${evt.stepId}" reported an error.`,
              severity: "error",
            }),
          )
        }

        const exportScope = obsRef.imageAssetId
          ? this.getExportAssetScope(obsRef.imageAssetId)
          : null
        const obsAssetScope = obsRef.imageAssetId
          ? this.getDerivedObservationAssetScope(obsRef.imageAssetId)
          : null
        const companionSegIds = (obsRef.companionImageAssetIds ?? []).flatMap(
          (cid) => this.getDerivedObservationAssetScope(cid)?.segmentIds ?? [],
        )
        const segmentIds = [
          ...new Set([
            ...(override?.segmentIds ?? []),
            ...(obsRef.segmentIds ?? []),
            ...(exportScope?.segmentIds ?? []),
            ...(obsAssetScope?.segmentIds ?? []),
            ...companionSegIds,
            ...(prior?.segmentIds ?? []),
          ]),
        ].sort()

        const evDurationMs =
          override?.durationMs ??
          obsRef.durationMs ??
          evt.durationMs ??
          prior?.cost.durationMs ??
          null
        const evByteLength =
          pinnedAsset?.byteLength ?? prior?.cost.byteLength ?? null

        totalFrames += frameCount
        if (pixelCount !== null) totalPixels += pixelCount
        if (evByteLength !== null) totalEvidenceBytes += evByteLength
        for (const a of evAnomalies) {
          runAnomalies.push(a)
        }

        observationEvidence.push(
          ResearchRunObservationEvidenceSchema.parse({
            evidenceId: `ev-${evt.seq}-${obsRef.observationId}`,
            observationId: obsRef.observationId,
            stepSeq: evt.seq,
            stepId: evt.stepId,
            label: obsRef.label ?? prior?.label ?? null,
            pinMode,
            pinnedAsset,
            reconstructionRecipe,
            segmentIds,
            actualOutputDimensions: {
              widthPx,
              heightPx,
              frameCount,
              pixelCount,
            },
            spatialMapping,
            algorithmVersion:
              override?.algorithmVersion ??
              obsRef.algorithmVersion ??
              prior?.algorithmVersion ??
              (evt.operationVersion
                ? `${evt.operationId}@${evt.operationVersion}`
                : defaultAlgVersion),
            engineVersion:
              override?.engineVersion ??
              obsRef.engineVersion ??
              prior?.engineVersion ??
              CORE_ENGINE_VERSION,
            environmentVersion:
              override?.environmentVersion ??
              obsRef.environmentVersion ??
              prior?.environmentVersion ??
              defaultEnvVersion,
            cost: {
              durationMs: evDurationMs,
              frameCount,
              pixelCount,
              byteLength: evByteLength,
            },
            exceptions: evExceptions,
            anomalies: evAnomalies,
          }),
        )
      }
    }

    const reviewRefs = [...reviewIdSet].sort()
    const verdictSnapshots: ResearchRunVerdictSnapshot[] = []
    for (const reviewId of reviewRefs) {
      const review = this.getReviewRequest(reviewId)
      if (!review) continue
      const approvedHeadAtSnapshot = this.getApprovedHead(review.artifactId)
      verdictSnapshots.push(
        ResearchRunVerdictSnapshotSchema.parse({
          reviewId: review.reviewId,
          draftId: review.draftId,
          candidate: review.candidate,
          contentHash: review.contentHash,
          status: review.status,
          decidedBy: review.decidedBy ?? null,
          decidedAt: review.decidedAt ?? null,
          decisionReason: review.decisionReason ?? null,
          approvedHeadAtSnapshot,
          linkedAtSeq: reviewLinkedSeq.get(review.reviewId) ?? null,
          verdictEventSeq: reviewVerdictSeq.get(review.reviewId) ?? null,
        }),
      )
    }

    const costSummary: ResearchRunArchiveCostSummary =
      ResearchRunArchiveCostSummarySchema.parse({
        totalDurationMs,
        totalFrames,
        totalPixels,
        totalEvidenceBytes,
        stepCount: stepRecords.length,
        observationCount: observationEvidence.length,
      })

    const manifestPayload: ResearchRunManifestPayload =
      ResearchRunManifestPayloadSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        kind: "research-run",
        runId: run.runId,
        workspaceId: this.workspaceId,
        projectId,
        title: run.title,
        question: run.question,
        initiatorActorId: run.initiatorActorId,
        initiatorActorType: run.initiatorActorType,
        runStatus: run.status,
        terminalReason: run.terminalReason,
        sequenceRange: {
          fromSequence,
          toSequence: effectiveToSequence,
        },
        sourceCommentId: run.commentId,
        deliveryId: run.deliveryId,
        commentGrantId: run.commentGrantId,
        derivedFromRunId: run.derivedFromRunId ?? null,
        sourceManifestRef: run.sourceManifestRef ?? null,
        algorithmVersion: defaultAlgVersion,
        engineVersion: CORE_ENGINE_VERSION,
        environmentVersion: defaultEnvVersion,
        inputRevisions: run.inputRevisions,
        stepRecords,
        observationEvidence,
        outputArtifacts: [...outputArtifactsMap.values()],
        reviewRefs,
        verdictSnapshots,
        linkedJobs: this.listResearchRunJobs(runId),
        toolAuthorizationAtArchive: this.buildResearchRunToolAuthorization(run),
        costSummary,
        exceptions: runExceptions,
        anomalies: runAnomalies,
        archivedBy: actorId,
        archiveReason: input.reason?.trim() || null,
        archivedAt: now,
      })

    // Pre-allocate retention pin IDs so the immutable CAS manifest JSON & revisions.payload_json match bit-for-bit
    const retentionPinIds: string[] = []
    const pinIdByAssetId = new Map<string, string>()
    for (const entry of promotedAssets.values()) {
      const pinId = `rpin-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      retentionPinIds.push(pinId)
      pinIdByAssetId.set(entry.asset.assetId, pinId)
    }
    const manifestPinId = `rpin-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    retentionPinIds.push(manifestPinId)

    const finalizedManifest: ResearchRunManifestPayload =
      ResearchRunManifestPayloadSchema.parse({
        ...manifestPayload,
        observationEvidence: manifestPayload.observationEvidence.map((ev) =>
          ev.pinnedAsset
            ? {
                ...ev,
                pinnedAsset: {
                  ...ev.pinnedAsset,
                  retentionPinId:
                    pinIdByAssetId.get(ev.pinnedAsset.assetId) ?? null,
                },
              }
            : ev,
        ),
      })

    const finalizedManifestJson = canonicalJsonStringify(finalizedManifest)
    const manifestSha256 = sha256CanonicalJson(finalizedManifest)

    // Promote canonical manifest JSON itself as an immutable CAS asset too
    const manifestJsonBytes = new TextEncoder().encode(finalizedManifestJson)
    const manifestAsset = this.promoteBytesToImmutableCas(
      manifestJsonBytes,
      "application/json",
    )

    const operationId = `op-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    let emittedWorkspaceEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      if (input.idempotencyKey && input.inputHash) {
        const txExisting = this.findOperationReceiptRow({
          scopeKey: projectId,
          projectId,
          actorId,
          operationName: "run.archive",
          idempotencyKey: input.idempotencyKey,
        })
        if (txExisting) {
          if (txExisting.input_hash !== input.inputHash) {
            throw new CoreStoreError(
              "IDEMPOTENCY_CONFLICT",
              `Idempotency key "${input.idempotencyKey}" for operation "run.archive" was already used with different input parameters.`,
              {
                details: {
                  operationId: "run.archive",
                  idempotencyKey: input.idempotencyKey,
                  existingOperationId: txExisting.operation_id,
                },
              },
            )
          }
          const replayedReceipt = this.rowToOperationReceipt(txExisting, true)
          const replayedOutput = (replayedReceipt.result ?? {}) as TOutput
          const parsedOut = replayedOutput as unknown as {
            manifestRef: ArtifactRef
            manifestSha256: string
            manifest: ResearchRunManifestPayload
            pinnedAssetCount: number
            retentionPinIds: string[]
          }
          this.db.exec("COMMIT;")
          return {
            manifestRef: parsedOut.manifestRef,
            manifestSha256: parsedOut.manifestSha256,
            manifest: parsedOut.manifest,
            pinnedAssetCount: parsedOut.pinnedAssetCount ?? 0,
            retentionPinIds: parsedOut.retentionPinIds ?? [],
            output: replayedOutput,
            receipt: replayedReceipt,
            replayed: true,
          }
        }
      }

      const artRow = this.db
        .prepare(
          "SELECT artifact_id, project_id, kind, latest_revision FROM artifacts WHERE artifact_id = ?",
        )
        .get(manifestArtifactId) as
        | {
            artifact_id: string
            project_id: string
            kind: string
            latest_revision: number
          }
        | undefined

      let nextRevision = 1
      let parentRevision: number | null = null
      if (artRow) {
        if (artRow.project_id !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Archive manifest artifact "${manifestArtifactId}" does not belong to project "${projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_ARTIFACT",
                artifactId: manifestArtifactId,
                projectId,
              },
            },
          )
        }
        parentRevision = artRow.latest_revision
        nextRevision = artRow.latest_revision + 1
        this.db
          .prepare(
            "UPDATE artifacts SET latest_revision = ?, updated_at = ? WHERE artifact_id = ?",
          )
          .run(nextRevision, now, manifestArtifactId)
      } else {
        this.db
          .prepare(
            `INSERT INTO artifacts (
              artifact_id, workspace_id, project_id, kind, name, latest_revision, created_at, updated_at
            ) VALUES (?, ?, ?, 'research-run', ?, 1, ?, ?)`,
          )
          .run(
            manifestArtifactId,
            this.workspaceId,
            projectId,
            `Research Run Archive ${run.runId}`,
            now,
            now,
          )
      }

      // Ensure manifest asset + all promoted evidence assets exist in assets table
      const upsertAssetStmt = this.db.prepare(
        `INSERT OR IGNORE INTO assets (asset_id, sha256, media_type, byte_length, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      upsertAssetStmt.run(
        manifestAsset.assetId,
        manifestAsset.sha256,
        manifestAsset.mediaType,
        manifestAsset.byteLength,
        now,
      )
      for (const entry of promotedAssets.values()) {
        upsertAssetStmt.run(
          entry.asset.assetId,
          entry.asset.sha256,
          entry.asset.mediaType,
          entry.asset.byteLength,
          now,
        )
      }

      const provenance: Provenance = ProvenanceSchema.parse({
        operationId,
        operationVersion,
        engineVersion: CORE_ENGINE_VERSION,
        parametersHash: sha256CanonicalJson({
          runId,
          manifestArtifactId,
          fromSequence,
          toSequence: effectiveToSequence,
          reason: input.reason ?? null,
        }),
        actorId,
        createdAt: now,
      })

      this.db
        .prepare(
          `INSERT INTO revisions (
            artifact_id, revision, workspace_id, project_id, kind, name,
            parent_revision, spatial_json, payload_json, provenance_json,
            content_sha256, created_at
          ) VALUES (?, ?, ?, ?, 'research-run', ?, ?, NULL, ?, ?, ?, ?)`,
        )
        .run(
          manifestArtifactId,
          nextRevision,
          this.workspaceId,
          projectId,
          `Research Run Archive ${run.runId}`,
          parentRevision,
          finalizedManifestJson,
          JSON.stringify(provenance),
          manifestSha256,
          now,
        )

      const insertRevAsset = this.db.prepare(
        `INSERT OR IGNORE INTO revision_assets (artifact_id, revision, role, asset_id, media_type)
         VALUES (?, ?, ?, ?, ?)`,
      )
      insertRevAsset.run(
        manifestArtifactId,
        nextRevision,
        "manifest",
        manifestAsset.assetId,
        manifestAsset.mediaType,
      )
      for (const entry of promotedAssets.values()) {
        insertRevAsset.run(
          manifestArtifactId,
          nextRevision,
          entry.role,
          entry.asset.assetId,
          entry.asset.mediaType,
        )
      }

      const insertSourceEdge = this.db.prepare(
        `INSERT OR IGNORE INTO source_edges (
          artifact_id, revision, source_artifact_id, source_revision, relation
        ) VALUES (?, ?, ?, ?, 'archived-from')`,
      )
      for (const src of sourceRefsMap.values()) {
        insertSourceEdge.run(
          manifestArtifactId,
          nextRevision,
          src.id,
          src.revision,
        )
      }

      this.db
        .prepare(
          `INSERT INTO research_run_archives (
            run_id, manifest_artifact_id, manifest_revision, workspace_id, project_id,
            from_sequence, to_sequence, manifest_sha256, archived_by, reason, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          runId,
          manifestArtifactId,
          nextRevision,
          this.workspaceId,
          projectId,
          fromSequence,
          effectiveToSequence,
          manifestSha256,
          actorId,
          input.reason?.trim() || null,
          now,
        )

      const insertPin = this.db.prepare(
        `INSERT INTO asset_retention_pins (
          pin_id, workspace_id, project_id, run_id,
          manifest_artifact_id, manifest_revision, asset_id, source_asset_id,
          retention_policy, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'research-run-archive', ?)`,
      )
      insertPin.run(
        manifestPinId,
        this.workspaceId,
        projectId,
        runId,
        manifestArtifactId,
        nextRevision,
        manifestAsset.assetId,
        null,
        now,
      )
      for (const entry of promotedAssets.values()) {
        const pinId = pinIdByAssetId.get(entry.asset.assetId)!
        insertPin.run(
          pinId,
          this.workspaceId,
          projectId,
          runId,
          manifestArtifactId,
          nextRevision,
          entry.asset.assetId,
          entry.sourceAssetId,
          now,
        )
      }

      this.db
        .prepare(
          `UPDATE research_runs
           SET latest_archive_artifact_id = ?, latest_archive_revision = ?, updated_at = ?
           WHERE run_id = ? AND workspace_id = ?`,
        )
        .run(manifestArtifactId, nextRevision, now, runId, this.workspaceId)

      const manifestRef: ArtifactRef = {
        id: manifestArtifactId,
        revision: nextRevision,
      }
      const pinnedAssetCount = promotedAssets.size + 1

      const output = input.buildOutput({
        manifestRef,
        manifestSha256,
        manifest: finalizedManifest,
        pinnedAssetCount,
        retentionPinIds,
      })

      let receipt: OperationReceipt | null = null
      if (input.idempotencyKey && input.inputHash) {
        this.insertOperationRowInTx({
          operationId,
          scopeKey: projectId,
          projectId,
          actorId,
          operationName: "run.archive",
          operationVersion,
          idempotencyKey: input.idempotencyKey,
          inputHash: input.inputHash,
          artifactId: manifestArtifactId,
          artifactRevision: nextRevision,
          resultJson: JSON.stringify(output),
          createdAt: now,
          completedAt: now,
        })
        receipt = OperationReceiptSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          operationId,
          operationName: "run.archive",
          operationVersion,
          workspaceId: this.workspaceId,
          projectId,
          actorId,
          idempotencyKey: input.idempotencyKey,
          inputHash: input.inputHash,
          status: "succeeded",
          artifactRef: manifestRef,
          result: output,
          error: null,
          replayed: false,
          createdAt: now,
          completedAt: now,
        })
      }

      emittedWorkspaceEvent = this.insertEventRowInTx({
        projectId,
        eventType: "run.archived",
        operationId,
        artifactRef: manifestRef,
        actorId,
        payload: {
          runId,
          manifestRef,
          manifestSha256,
          sequenceRange: finalizedManifest.sequenceRange,
          pinnedAssetCount,
        },
        createdAt: now,
      })

      this.db.exec("COMMIT;")

      if (emittedWorkspaceEvent) {
        this.emitEventToListeners(emittedWorkspaceEvent)
      }

      return {
        manifestRef,
        manifestSha256,
        manifest: finalizedManifest,
        pinnedAssetCount,
        retentionPinIds,
        output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to archive research run in SQLite transaction.",
        { cause: err },
      )
    }
  }

  private syncLateVerdictToArchivedRuns(input: {
    readonly reviewId: string
    readonly projectId: string
    readonly actorId: string
    readonly decision: "approved" | "rejected"
    readonly reason: string | null
    readonly approvedHead: ArtifactRef | null
  }): void {
    if (this.closed || this.schemaUserVersion < 8) return
    const linkedRuns = this.db
      .prepare(
        `SELECT DISTINCT rrr.run_id
         FROM research_run_reviews rrr
         JOIN research_run_archives rra ON rra.run_id = rrr.run_id
         WHERE rrr.review_id = ? AND rrr.workspace_id = ?
         ORDER BY rrr.run_id ASC`,
      )
      .all(input.reviewId, this.workspaceId) as Array<{ run_id: string }>

    for (const row of linkedRuns) {
      const runId = row.run_id
      const now = this.nowFn()
      const eventId = `runevt-${randomUUID().replaceAll("-", "").slice(0, 16)}`
      const stepId = `step-verdict-${input.reviewId}-${input.decision}`.slice(
        0,
        128,
      )
      const opId =
        input.decision === "approved" ? "review.approve" : "review.reject"
      const paramsObj: Record<string, unknown> = {
        reviewId: input.reviewId,
        decision: input.decision,
        decidedBy: input.actorId,
        decidedAt: now,
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.approvedHead ? { approvedHead: input.approvedHead } : {}),
      }

      let emittedWorkspaceEvent: WorkspaceEvent | null = null
      let emittedRunEvent: ResearchRunEventRecord | null = null

      this.db.exec("BEGIN IMMEDIATE;")
      try {
        const runRow = this.selectResearchRunRow(runId)
        if (!runRow) {
          this.db.exec("ROLLBACK;")
          continue
        }
        const nextSeq = runRow.latest_seq + 1
        this.db
          .prepare(
            "UPDATE research_runs SET latest_seq = ?, updated_at = ? WHERE run_id = ? AND workspace_id = ?",
          )
          .run(nextSeq, now, runId, this.workspaceId)

        emittedWorkspaceEvent = this.insertEventRowInTx({
          projectId: input.projectId,
          eventType: "run.review.verdict_linked",
          operationId: null,
          artifactRef: input.approvedHead,
          actorId: input.actorId,
          payload: {
            runId,
            seq: nextSeq,
            reviewId: input.reviewId,
            decision: input.decision,
            decidedBy: input.actorId,
          },
          createdAt: now,
        })

        this.db
          .prepare(
            `INSERT INTO research_run_events (
              event_id, run_id, workspace_id, project_id, seq, workspace_event_seq,
              event_kind, step_id, parent_step_id, operation_id, operation_version,
              step_status, actor_id, params_json, inputs_json, outputs_json,
              receipt_operation_id, job_id, review_id, observation_ref_json,
              duration_ms, error_code, error_message, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'review.verdict_linked', ?, NULL, ?, '1.0.0', 'succeeded', ?, ?, '[]', '[]', NULL, NULL, ?, NULL, 0, NULL, NULL, ?)`,
          )
          .run(
            eventId,
            runId,
            this.workspaceId,
            input.projectId,
            nextSeq,
            emittedWorkspaceEvent.sequence,
            stepId,
            opId,
            input.actorId,
            JSON.stringify(paramsObj),
            input.reviewId,
            now,
          )

        emittedRunEvent = this.listResearchRunEvents(runId, {
          afterSeq: nextSeq - 1,
          limit: 1,
        })[0]

        this.db.exec("COMMIT;")
      } catch {
        try {
          this.db.exec("ROLLBACK;")
        } catch {
          // ignore
        }
        continue
      }

      if (emittedWorkspaceEvent) {
        this.emitEventToListeners(emittedWorkspaceEvent)
      }
      if (emittedRunEvent) {
        this.emitRunEventToListeners(emittedRunEvent)
      }

      // Publish new immutable kind='research-run' manifest revision capturing the late human verdict
      this.archiveResearchRun({
        projectId: input.projectId,
        runId,
        actorId: input.actorId,
        reason: `Late human review verdict (${input.decision}) recorded for review "${input.reviewId}".`,
        buildOutput: (archived) => ({
          manifestRef: archived.manifestRef,
          manifestSha256: archived.manifestSha256,
        }),
      })
    }
  }

  // ===========================================================================
  // MS-64 (EXEC-01.a): Research Python Execution Authorization Cards & Receipts
  // ===========================================================================

  private selectExecAuthorizationRow(authorizationId: string): {
    authorization_id: string
    workspace_id: string
    project_id: string
    run_id: string
    requested_by: string
    requested_by_actor_type: ActorType
    comment_grant_id: string | null
    purpose: string
    expected_outputs_json: string
    authorization_effect: string
    code_source: string
    code_sha256: string
    code_byte_length: number
    environment_lock_json: string
    lockfile_sha256: string
    input_scope_json: string
    write_intent: ExecWriteIntent
    resource_budget_json: string
    binding_digest_sha256: string
    status: ExecAuthorizationStatus
    executor_availability: ExecExecutorAvailability
    executor_status_json: string
    expires_at: string
    created_at: string
    updated_at: string
    decided_by: string | null
    decided_at: string | null
    decision_reason: string | null
    consumed_at: string | null
    consumed_by: string | null
    consumed_by_job_id: string | null
  } | null {
    if (this.schemaUserVersion < 9) return null
    const row = this.db
      .prepare(
        `SELECT * FROM research_exec_authorizations
         WHERE authorization_id = ? AND workspace_id = ?`,
      )
      .get(authorizationId, this.workspaceId) as
      | {
          authorization_id: string
          workspace_id: string
          project_id: string
          run_id: string
          requested_by: string
          requested_by_actor_type: ActorType
          comment_grant_id: string | null
          purpose: string
          expected_outputs_json: string
          authorization_effect: string
          code_source: string
          code_sha256: string
          code_byte_length: number
          environment_lock_json: string
          lockfile_sha256: string
          input_scope_json: string
          write_intent: ExecWriteIntent
          resource_budget_json: string
          binding_digest_sha256: string
          status: ExecAuthorizationStatus
          executor_availability: ExecExecutorAvailability
          executor_status_json: string
          expires_at: string
          created_at: string
          updated_at: string
          decided_by: string | null
          decided_at: string | null
          decision_reason: string | null
          consumed_at: string | null
          consumed_by: string | null
          consumed_by_job_id: string | null
        }
      | undefined
    return row ?? null
  }

  private selectExecReceiptRow(authorizationId: string): {
    execution_id: string
    authorization_id: string
    workspace_id: string
    project_id: string
    run_id: string
    binding_digest_sha256: string
    executed_by: string
    sandbox_kind: string
    status: "succeeded" | "failed"
    exit_code: number
    duration_ms: number
    output_digest_sha256: string | null
    output_byte_length: number
    summary_json: string
    output_artifacts_json: string
    error_code: string | null
    error_message: string | null
    executed_at: string
  } | null {
    if (this.schemaUserVersion < 9) return null
    const row = this.db
      .prepare(
        `SELECT * FROM research_exec_receipts
         WHERE authorization_id = ? AND workspace_id = ?`,
      )
      .get(authorizationId, this.workspaceId) as
      | {
          execution_id: string
          authorization_id: string
          workspace_id: string
          project_id: string
          run_id: string
          binding_digest_sha256: string
          executed_by: string
          sandbox_kind: string
          status: "succeeded" | "failed"
          exit_code: number
          duration_ms: number
          output_digest_sha256: string | null
          output_byte_length: number
          summary_json: string
          output_artifacts_json: string
          error_code: string | null
          error_message: string | null
          executed_at: string
        }
      | undefined
    return row ?? null
  }

  private hydrateExecReceiptRow(
    row: NonNullable<ReturnType<WorkspaceStore["selectExecReceiptRow"]>>,
  ): ExecExecutionReceipt {
    const summary = JSON.parse(row.summary_json) as Record<string, unknown>
    const parsedOutcome = ExecExecutionOutcomeSchema.safeParse(summary.outcome)
    return ExecExecutionReceiptSchema.parse({
      executionId: row.execution_id,
      authorizationId: row.authorization_id,
      projectId: row.project_id,
      runId: row.run_id,
      bindingDigestSha256: row.binding_digest_sha256,
      executedBy: row.executed_by,
      sandboxKind: row.sandbox_kind,
      status: row.status,
      outcome: parsedOutcome.success ? parsedOutcome.data : row.status,
      exitCode: row.exit_code,
      durationMs: row.duration_ms,
      outputDigestSha256: row.output_digest_sha256,
      outputByteLength: row.output_byte_length,
      summary,
      outputArtifacts: JSON.parse(row.output_artifacts_json) as ArtifactRef[],
      approvedHeadMutated: false,
      executedAt: row.executed_at,
      errorCode: row.error_code,
      errorMessage: row.error_message,
    })
  }

  private hydrateExecAuthorizationRow(
    row: NonNullable<ReturnType<WorkspaceStore["selectExecAuthorizationRow"]>>,
    nowMs: number,
  ): ExecAuthorizationCard {
    const receiptRow = this.selectExecReceiptRow(row.authorization_id)
    const receipt = receiptRow ? this.hydrateExecReceiptRow(receiptRow) : null
    const expiresMs = Date.parse(row.expires_at)
    const effectiveStatus: ExecAuthorizationStatus =
      (row.status === "pending" || row.status === "approved") &&
      Number.isFinite(expiresMs) &&
      expiresMs <= nowMs
        ? "expired"
        : row.status

    return ExecAuthorizationCardSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      authorizationId: row.authorization_id,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      runId: row.run_id,
      requestedBy: row.requested_by,
      requestedByActorType: row.requested_by_actor_type,
      commentGrantId: row.comment_grant_id,
      purpose: row.purpose,
      expectedOutputs: ExecExpectedOutputsSchema.parse(
        JSON.parse(row.expected_outputs_json),
      ),
      authorizationEffect: EXEC_AUTHORIZATION_EFFECT_NOTICE,
      codeSource: row.code_source,
      codeSha256: row.code_sha256,
      codeByteLength: row.code_byte_length,
      environmentLock: ExecEnvironmentLockSchema.parse(
        JSON.parse(row.environment_lock_json),
      ),
      inputScope: ExecInputScopeSchema.parse(JSON.parse(row.input_scope_json)),
      resourceBudget: ExecResourceBudgetSchema.parse(
        JSON.parse(row.resource_budget_json),
      ),
      bindingDigestSha256: row.binding_digest_sha256,
      status: effectiveStatus,
      executorAvailability: row.executor_availability,
      executorStatus: ExecExecutorStatusSchema.parse(
        JSON.parse(row.executor_status_json),
      ),
      draftPreserved: true,
      approvedHeadMutated: false,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      decidedBy: row.decided_by,
      decidedAt: row.decided_at,
      decisionReason: row.decision_reason,
      consumedAt: row.consumed_at,
      consumedBy: row.consumed_by,
      consumedByJobId: row.consumed_by_job_id,
      executionReceipt: receipt,
    })
  }

  private appendExecRunEventInTx(input: {
    readonly projectId: string
    readonly runId: string
    readonly operationId: string
    readonly stepId: string
    readonly stepStatus: "succeeded" | "failed" | "cancelled" | "skipped"
    readonly actorId: string
    readonly params: Record<string, unknown>
    readonly inputs: readonly ArtifactRef[]
    readonly outputs: readonly ArtifactRef[]
    readonly receiptOperationId: string | null
    readonly durationMs: number | null
    readonly errorCode: string | null
    readonly errorMessage: string | null
    readonly workspaceEventType: string
    readonly workspaceEventPayload: Record<string, unknown>
    readonly now: string
  }): {
    readonly seq: number
    readonly workspaceEvent: WorkspaceEvent
    readonly runEvent: ResearchRunEventRecord
  } | null {
    const runRow = this.selectResearchRunRow(input.runId)
    if (!runRow) return null
    const nextSeq = runRow.latest_seq + 1
    const nextStepsUsed = runRow.steps_used + 1

    this.db
      .prepare(
        `UPDATE research_runs
         SET latest_seq = ?, steps_used = ?, updated_at = ?
         WHERE run_id = ? AND workspace_id = ?`,
      )
      .run(nextSeq, nextStepsUsed, input.now, input.runId, this.workspaceId)

    const primaryArtifact: ArtifactRef | null =
      input.outputs[0] ?? input.inputs[0] ?? null

    const workspaceEvent = this.insertEventRowInTx({
      projectId: input.projectId,
      eventType: input.workspaceEventType,
      operationId: input.receiptOperationId,
      artifactRef: primaryArtifact,
      actorId: input.actorId,
      payload: {
        ...input.workspaceEventPayload,
        runId: input.runId,
        seq: nextSeq,
      },
      createdAt: input.now,
    })

    const eventId = `runevt-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    this.db
      .prepare(
        `INSERT INTO research_run_events (
          event_id, run_id, workspace_id, project_id, seq, workspace_event_seq,
          event_kind, step_id, parent_step_id, operation_id, operation_version,
          step_status, actor_id, params_json, inputs_json, outputs_json,
          receipt_operation_id, job_id, review_id, observation_ref_json,
          duration_ms, error_code, error_message, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'step.recorded', ?, NULL, ?, '1.0.0', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        input.runId,
        this.workspaceId,
        input.projectId,
        nextSeq,
        workspaceEvent.sequence,
        input.stepId,
        input.operationId,
        input.stepStatus,
        input.actorId,
        JSON.stringify(input.params),
        JSON.stringify(input.inputs),
        JSON.stringify(input.outputs),
        input.receiptOperationId,
        input.durationMs,
        input.errorCode,
        input.errorMessage,
        input.now,
      )

    const runEvent = this.listResearchRunEvents(input.runId, {
      afterSeq: nextSeq - 1,
      limit: 1,
    })[0]

    return {
      seq: nextSeq,
      workspaceEvent,
      runEvent,
    }
  }

  getExecAuthorization(
    authorizationId: string,
    options?: { readonly nowMs?: number },
  ): ExecAuthorizationCard | null {
    this.assertOpen()
    const row = this.selectExecAuthorizationRow(authorizationId)
    if (!row) return null
    const nowMs = options?.nowMs ?? Date.parse(this.nowFn())
    return this.hydrateExecAuthorizationRow(row, nowMs)
  }

  listExecAuthorizations(options: {
    readonly projectId: string
    readonly runId?: string
    readonly status?: ExecAuthorizationStatus
    readonly requestedBy?: string
    readonly limit?: number
    readonly cursor?: string
    readonly nowMs?: number
  }): {
    readonly totalCount: number
    readonly nextCursor: string | null
    readonly items: ExecAuthorizationCard[]
  } {
    this.assertOpen()
    if (this.schemaUserVersion < 9) {
      return { totalCount: 0, nextCursor: null, items: [] }
    }
    const nowMs = options.nowMs ?? Date.parse(this.nowFn())
    const clauses: string[] = ["workspace_id = ?", "project_id = ?"]
    const params: Array<string | number> = [this.workspaceId, options.projectId]

    if (options.runId) {
      clauses.push("run_id = ?")
      params.push(options.runId)
    }
    if (options.requestedBy) {
      clauses.push("requested_by = ?")
      params.push(options.requestedBy)
    }

    const rows = this.db
      .prepare(
        `SELECT * FROM research_exec_authorizations
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC, authorization_id ASC`,
      )
      .all(...params) as Array<
      NonNullable<ReturnType<WorkspaceStore["selectExecAuthorizationRow"]>>
    >

    const hydrated = rows
      .map((row) => this.hydrateExecAuthorizationRow(row, nowMs))
      .filter((card) =>
        options.status ? card.status === options.status : true,
      )

    let offset = 0
    if (options.cursor) {
      try {
        const decoded = JSON.parse(
          Buffer.from(options.cursor, "base64url").toString("utf8"),
        ) as { offset?: unknown }
        if (
          typeof decoded.offset === "number" &&
          Number.isInteger(decoded.offset) &&
          decoded.offset >= 0
        ) {
          offset = decoded.offset
        } else {
          throw new Error("Invalid offset")
        }
      } catch {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Pagination cursor for exec.listAuthorizations is invalid.",
          { details: { field: "cursor" } },
        )
      }
    }

    const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)))
    const page = hydrated.slice(offset, offset + limit)
    const nextCursor =
      offset + page.length < hydrated.length
        ? Buffer.from(
            JSON.stringify({ offset: offset + page.length }),
            "utf8",
          ).toString("base64url")
        : null

    return {
      totalCount: hydrated.length,
      nextCursor,
      items: page,
    }
  }

  markExecAuthorizationExpiredIfNeeded(
    authorizationId: string,
    nowIso: string,
  ): boolean {
    this.assertOpen()
    if (this.schemaUserVersion < 9) return false
    const res = this.db
      .prepare(
        `UPDATE research_exec_authorizations
         SET status = 'expired', updated_at = ?
         WHERE authorization_id = ?
           AND workspace_id = ?
           AND status IN ('pending', 'approved')
           AND expires_at <= ?`,
      )
      .run(nowIso, authorizationId, this.workspaceId, nowIso)
    return Number(res.changes) > 0
  }

  createExecAuthorization<TOutput extends Record<string, unknown>>(input: {
    readonly authorizationId?: string
    readonly projectId: string
    readonly runId: string
    readonly requestedBy: string
    readonly requestedByActorType: ActorType
    readonly commentGrantId: string | null
    readonly purpose: string
    readonly expectedOutputs: ExecExpectedOutputs
    readonly codeSource: string
    readonly codeSha256: string
    readonly codeByteLength: number
    readonly environmentLock: ExecEnvironmentLock
    readonly inputScope: ExecInputScope
    readonly resourceBudget: ExecResourceBudget
    readonly bindingDigestSha256: string
    readonly status: "draft_only" | "pending"
    readonly executorStatus: ExecExecutorStatus
    readonly decisionReason: string | null
    readonly expiresAt: string
    readonly nowIso: string
    readonly idempotencyKey: string
    readonly inputHash: string
    readonly operationVersion: string
    readonly buildOutput: (created: {
      readonly authorization: ExecAuthorizationCard
      readonly runEventSeq: number
    }) => TOutput
  }): {
    readonly authorization: ExecAuthorizationCard
    readonly runEventSeq: number
    readonly output: TOutput
    readonly receipt: OperationReceipt
    readonly replayed: boolean
  } {
    this.assertOpen()
    const now = input.nowIso
    const nowMs = Date.parse(now)
    const authorizationId =
      input.authorizationId ??
      `execauth-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    const opReceiptId = `op-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    let emittedWorkspaceEvent: WorkspaceEvent | null = null
    let emittedRunEvent: ResearchRunEventRecord | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingOp = this.findOperationReceiptRow({
        scopeKey: input.projectId,
        projectId: input.projectId,
        actorId: input.requestedBy,
        operationName: "exec.requestAuthorization",
        idempotencyKey: input.idempotencyKey,
      })
      if (existingOp) {
        if (existingOp.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${input.idempotencyKey}" for operation "exec.requestAuthorization" was already used with different input parameters.`,
            {
              details: {
                operationId: "exec.requestAuthorization",
                idempotencyKey: input.idempotencyKey,
                existingOperationId: existingOp.operation_id,
              },
            },
          )
        }
        const replayedReceipt = this.rowToOperationReceipt(existingOp, true)
        const replayedOutput = (replayedReceipt.result ?? {}) as TOutput
        const parsedOut = replayedOutput as unknown as {
          authorization: ExecAuthorizationCard
          runEventSeq: number
        }
        this.db.exec("COMMIT;")
        return {
          authorization: parsedOut.authorization,
          runEventSeq: parsedOut.runEventSeq,
          output: replayedOutput,
          receipt: replayedReceipt,
          replayed: true,
        }
      }

      const runRow = this.selectResearchRunRow(input.runId)
      if (!runRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Research run "${input.runId}" does not exist.`,
          { details: { runId: input.runId } },
        )
      }
      if (runRow.project_id !== input.projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Research run "${input.runId}" does not belong to project "${input.projectId}".`,
          {
            details: {
              reason: "CROSS_PROJECT_RUN",
              runId: input.runId,
              projectId: input.projectId,
            },
          },
        )
      }
      if (runRow.status !== "running") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Research run "${input.runId}" has status "${runRow.status}"; execution authorizations can only be requested on an active running run.`,
          {
            details: {
              reason: "RUN_NOT_RUNNING",
              runId: input.runId,
              status: runRow.status,
            },
          },
        )
      }

      const collision = this.selectExecAuthorizationRow(authorizationId)
      if (collision) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Execution authorization "${authorizationId}" already exists.`,
          {
            details: {
              reason: "EXEC_AUTHORIZATION_ALREADY_EXISTS",
              authorizationId,
            },
          },
        )
      }

      this.db
        .prepare(
          `INSERT INTO research_exec_authorizations (
            authorization_id, workspace_id, project_id, run_id,
            requested_by, requested_by_actor_type, comment_grant_id,
            purpose, expected_outputs_json, authorization_effect,
            code_source, code_sha256, code_byte_length,
            environment_lock_json, lockfile_sha256,
            input_scope_json, write_intent, resource_budget_json,
            binding_digest_sha256, status,
            executor_availability, executor_status_json,
            expires_at, created_at, updated_at,
            decided_by, decided_at, decision_reason,
            consumed_at, consumed_by, consumed_by_job_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, NULL)`,
        )
        .run(
          authorizationId,
          this.workspaceId,
          input.projectId,
          input.runId,
          input.requestedBy,
          input.requestedByActorType,
          input.commentGrantId,
          input.purpose,
          JSON.stringify(input.expectedOutputs),
          EXEC_AUTHORIZATION_EFFECT_NOTICE,
          input.codeSource,
          input.codeSha256,
          input.codeByteLength,
          JSON.stringify(input.environmentLock),
          input.environmentLock.lockfileSha256,
          JSON.stringify(input.inputScope),
          input.inputScope.writeIntent,
          JSON.stringify(input.resourceBudget),
          input.bindingDigestSha256,
          input.status,
          input.executorStatus.availability,
          JSON.stringify(input.executorStatus),
          input.expiresAt,
          now,
          now,
          input.decisionReason,
        )

      const inputArtifactRefs: ArtifactRef[] =
        input.inputScope.inputRevisions.map((r) => ({
          id: r.id,
          revision: r.revision,
        }))

      const runEvt = this.appendExecRunEventInTx({
        projectId: input.projectId,
        runId: input.runId,
        operationId: "exec.requestAuthorization",
        stepId: `step-exec-req-${authorizationId}`.slice(0, 128),
        stepStatus: input.status === "draft_only" ? "skipped" : "succeeded",
        actorId: input.requestedBy,
        params: {
          execAuthId: authorizationId,
          execAuthStatus: input.status,
          execAuthEffect: EXEC_AUTHORIZATION_EFFECT_NOTICE,
          bindingDigestSha256: input.bindingDigestSha256,
          codeSha256: input.codeSha256,
          lockfileSha256: input.environmentLock.lockfileSha256,
          writeIntent: input.inputScope.writeIntent,
          expectedOutputKind: input.expectedOutputs.kind,
          executorAvailability: input.executorStatus.availability,
          sandboxKind: input.executorStatus.sandboxKind,
          expiresAt: input.expiresAt,
          draftPreserved: true,
          approvedHeadMutated: false,
        },
        inputs: inputArtifactRefs,
        outputs: [],
        receiptOperationId: opReceiptId,
        durationMs: 0,
        errorCode: null,
        errorMessage: null,
        workspaceEventType: "exec.authorization.requested",
        workspaceEventPayload: {
          execAuthId: authorizationId,
          status: input.status,
          bindingDigestSha256: input.bindingDigestSha256,
          codeSha256: input.codeSha256,
          executorAvailability: input.executorStatus.availability,
        },
        now,
      })
      if (!runEvt) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          `Failed to record research run event for execution authorization "${authorizationId}".`,
        )
      }
      emittedWorkspaceEvent = runEvt.workspaceEvent
      emittedRunEvent = runEvt.runEvent

      const card = this.hydrateExecAuthorizationRow(
        this.selectExecAuthorizationRow(authorizationId)!,
        nowMs,
      )
      const output = input.buildOutput({
        authorization: card,
        runEventSeq: runEvt.seq,
      })

      this.db
        .prepare(
          `INSERT INTO operations (
            operation_id, workspace_id, scope_key, project_id, actor_id,
            operation_name, operation_version, idempotency_key, input_hash,
            status, artifact_id, artifact_revision, result_json, error_json,
            created_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, 'exec.requestAuthorization', ?, ?, ?, 'succeeded', NULL, NULL, ?, NULL, ?, ?)`,
        )
        .run(
          opReceiptId,
          this.workspaceId,
          input.projectId,
          input.projectId,
          input.requestedBy,
          input.operationVersion,
          input.idempotencyKey,
          input.inputHash,
          JSON.stringify(output),
          now,
          now,
        )

      const receiptRow = this.db
        .prepare("SELECT * FROM operations WHERE operation_id = ?")
        .get(opReceiptId) as unknown as RawOperationRow
      const receipt = this.rowToOperationReceipt(receiptRow, false)

      this.db.exec("COMMIT;")
      if (emittedWorkspaceEvent) {
        this.emitEventToListeners(emittedWorkspaceEvent)
      }
      if (emittedRunEvent) {
        this.emitRunEventToListeners(emittedRunEvent)
      }
      return {
        authorization: card,
        runEventSeq: runEvt.seq,
        output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to persist execution authorization request in SQLite transaction.",
        { cause: err },
      )
    }
  }

  decideExecAuthorization<TOutput extends Record<string, unknown>>(input: {
    readonly authorizationId: string
    readonly projectId: string
    readonly actorId: string
    readonly decision: ExecDecision
    readonly reason: string | null
    readonly expectedBindingDigestSha256?: string
    readonly executorStatus: ExecExecutorStatus
    readonly nowIso: string
    readonly idempotencyKey: string
    readonly inputHash: string
    readonly operationVersion: string
    readonly buildOutput: (decided: {
      readonly authorization: ExecAuthorizationCard
      readonly runEventSeq: number | null
    }) => TOutput
  }): {
    readonly authorization: ExecAuthorizationCard
    readonly runEventSeq: number | null
    readonly output: TOutput
    readonly receipt: OperationReceipt
    readonly replayed: boolean
  } {
    this.assertOpen()
    const now = input.nowIso
    const nowMs = Date.parse(now)
    // Persist any natural expiration BEFORE entering the decision transaction
    this.markExecAuthorizationExpiredIfNeeded(input.authorizationId, now)

    const opReceiptId = `op-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    let emittedWorkspaceEvent: WorkspaceEvent | null = null
    let emittedRunEvent: ResearchRunEventRecord | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const existingOp = this.findOperationReceiptRow({
        scopeKey: input.projectId,
        projectId: input.projectId,
        actorId: input.actorId,
        operationName: "exec.decideAuthorization",
        idempotencyKey: input.idempotencyKey,
      })
      if (existingOp) {
        if (existingOp.input_hash !== input.inputHash) {
          throw new CoreStoreError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key "${input.idempotencyKey}" for operation "exec.decideAuthorization" was already used with different input parameters.`,
            {
              details: {
                operationId: "exec.decideAuthorization",
                idempotencyKey: input.idempotencyKey,
                existingOperationId: existingOp.operation_id,
              },
            },
          )
        }
        const replayedReceipt = this.rowToOperationReceipt(existingOp, true)
        const replayedOutput = (replayedReceipt.result ?? {}) as TOutput
        const parsedOut = replayedOutput as unknown as {
          authorization: ExecAuthorizationCard
          runEventSeq: number | null
        }
        this.db.exec("COMMIT;")
        return {
          authorization: parsedOut.authorization,
          runEventSeq: parsedOut.runEventSeq ?? null,
          output: replayedOutput,
          receipt: replayedReceipt,
          replayed: true,
        }
      }

      const row = this.selectExecAuthorizationRow(input.authorizationId)
      if (!row) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Execution authorization "${input.authorizationId}" does not exist.`,
          { details: { authorizationId: input.authorizationId } },
        )
      }
      if (row.project_id !== input.projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Execution authorization "${input.authorizationId}" does not belong to project "${input.projectId}".`,
          {
            details: {
              reason: "CROSS_PROJECT_AUTHORIZATION",
              authorizationId: input.authorizationId,
              projectId: input.projectId,
            },
          },
        )
      }

      if (
        input.expectedBindingDigestSha256 &&
        input.expectedBindingDigestSha256 !== row.binding_digest_sha256
      ) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Binding digest mismatch while deciding execution authorization "${input.authorizationId}".`,
          {
            details: {
              reason: "EXEC_BINDING_MISMATCH",
              authorizationId: input.authorizationId,
              expectedBindingDigestSha256: row.binding_digest_sha256,
              actualBindingDigestSha256: input.expectedBindingDigestSha256,
            },
          },
        )
      }

      if (row.status === "consumed") {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Execution authorization "${input.authorizationId}" has already been consumed and cannot be decided again.`,
          {
            details: {
              reason: "EXEC_AUTHORIZATION_ALREADY_CONSUMED",
              authorizationId: input.authorizationId,
              status: row.status,
            },
          },
        )
      }

      if (row.status === "expired") {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Execution authorization "${input.authorizationId}" has expired and requires a fresh request.`,
          {
            details: {
              reason: "EXEC_AUTHORIZATION_EXPIRED",
              authorizationId: input.authorizationId,
              expiresAt: row.expires_at,
            },
          },
        )
      }

      let nextStatus: ExecAuthorizationStatus
      let stepStatus: "succeeded" | "cancelled" | "skipped"
      if (input.decision === "approve") {
        if (input.executorStatus.availability !== "available") {
          throw new CoreStoreError(
            "WORKER_UNAVAILABLE",
            input.executorStatus.reason ??
              "Isolated research Python executor is unavailable; execution approval is refused while code draft inspection/export remains available.",
            {
              retryable: true,
              details: {
                reason: "EXEC_EXECUTOR_UNAVAILABLE",
                authorizationId: input.authorizationId,
                sandboxKind: input.executorStatus.sandboxKind,
                draftPreserved: true,
              },
            },
          )
        }
        if (row.status !== "pending") {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Cannot approve execution authorization "${input.authorizationId}" from status "${row.status}".`,
            {
              details: {
                reason: "EXEC_INVALID_STATE_TRANSITION",
                authorizationId: input.authorizationId,
                currentStatus: row.status,
                requestedDecision: input.decision,
              },
            },
          )
        }
        const runRow = this.selectResearchRunRow(row.run_id)
        if (!runRow || runRow.status !== "running") {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Linked research run "${row.run_id}" is not running (status="${runRow?.status ?? "missing"}"); cannot approve execution.`,
            {
              details: {
                reason: "RUN_NOT_RUNNING",
                runId: row.run_id,
                status: runRow?.status ?? "missing",
              },
            },
          )
        }
        nextStatus = "approved"
        stepStatus = "succeeded"
      } else if (input.decision === "reject") {
        if (row.status !== "pending" && row.status !== "draft_only") {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Cannot reject execution authorization "${input.authorizationId}" from status "${row.status}".`,
            {
              details: {
                reason: "EXEC_INVALID_STATE_TRANSITION",
                authorizationId: input.authorizationId,
                currentStatus: row.status,
                requestedDecision: input.decision,
              },
            },
          )
        }
        nextStatus = "rejected"
        stepStatus = "skipped"
      } else if (input.decision === "save_draft_only") {
        if (row.status !== "pending" && row.status !== "draft_only") {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Cannot save execution authorization "${input.authorizationId}" as draft_only from status "${row.status}".`,
            {
              details: {
                reason: "EXEC_INVALID_STATE_TRANSITION",
                authorizationId: input.authorizationId,
                currentStatus: row.status,
                requestedDecision: input.decision,
              },
            },
          )
        }
        nextStatus = "draft_only"
        stepStatus = "skipped"
      } else {
        // revoke
        if (row.status !== "pending" && row.status !== "approved") {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Cannot revoke execution authorization "${input.authorizationId}" from status "${row.status}".`,
            {
              details: {
                reason: "EXEC_INVALID_STATE_TRANSITION",
                authorizationId: input.authorizationId,
                currentStatus: row.status,
                requestedDecision: input.decision,
              },
            },
          )
        }
        nextStatus = "revoked"
        stepStatus = "cancelled"
      }

      this.db
        .prepare(
          `UPDATE research_exec_authorizations
           SET status = ?,
               executor_availability = ?,
               executor_status_json = ?,
               decided_by = ?,
               decided_at = ?,
               decision_reason = ?,
               updated_at = ?
           WHERE authorization_id = ? AND workspace_id = ?`,
        )
        .run(
          nextStatus,
          input.executorStatus.availability,
          JSON.stringify(input.executorStatus),
          input.actorId,
          now,
          input.reason,
          now,
          input.authorizationId,
          this.workspaceId,
        )

      const parsedScope = ExecInputScopeSchema.parse(
        JSON.parse(row.input_scope_json),
      )
      const inputArtifactRefs: ArtifactRef[] = parsedScope.inputRevisions.map(
        (r) => ({ id: r.id, revision: r.revision }),
      )

      const runEvt = this.appendExecRunEventInTx({
        projectId: input.projectId,
        runId: row.run_id,
        operationId: "exec.decideAuthorization",
        stepId:
          `step-exec-dec-${input.authorizationId}-${input.decision}`.slice(
            0,
            128,
          ),
        stepStatus,
        actorId: input.actorId,
        params: {
          execAuthId: input.authorizationId,
          execAuthDecision: input.decision,
          execAuthStatus: nextStatus,
          execAuthEffect: EXEC_AUTHORIZATION_EFFECT_NOTICE,
          decidedBy: input.actorId,
          bindingDigestSha256: row.binding_digest_sha256,
          codeSha256: row.code_sha256,
          lockfileSha256: row.lockfile_sha256,
          writeIntent: row.write_intent,
          ...(input.reason ? { decisionReason: input.reason } : {}),
          draftPreserved: true,
          approvedHeadMutated: false,
        },
        inputs: inputArtifactRefs,
        outputs: [],
        receiptOperationId: opReceiptId,
        durationMs: 0,
        errorCode: null,
        errorMessage: null,
        workspaceEventType: "exec.authorization.decided",
        workspaceEventPayload: {
          execAuthId: input.authorizationId,
          decision: input.decision,
          status: nextStatus,
          decidedBy: input.actorId,
          bindingDigestSha256: row.binding_digest_sha256,
        },
        now,
      })

      emittedWorkspaceEvent = runEvt?.workspaceEvent ?? null
      emittedRunEvent = runEvt?.runEvent ?? null

      const card = this.hydrateExecAuthorizationRow(
        this.selectExecAuthorizationRow(input.authorizationId)!,
        nowMs,
      )
      const output = input.buildOutput({
        authorization: card,
        runEventSeq: runEvt?.seq ?? null,
      })

      this.db
        .prepare(
          `INSERT INTO operations (
            operation_id, workspace_id, scope_key, project_id, actor_id,
            operation_name, operation_version, idempotency_key, input_hash,
            status, artifact_id, artifact_revision, result_json, error_json,
            created_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, 'exec.decideAuthorization', ?, ?, ?, 'succeeded', NULL, NULL, ?, NULL, ?, ?)`,
        )
        .run(
          opReceiptId,
          this.workspaceId,
          input.projectId,
          input.projectId,
          input.actorId,
          input.operationVersion,
          input.idempotencyKey,
          input.inputHash,
          JSON.stringify(output),
          now,
          now,
        )

      const receiptRow = this.db
        .prepare("SELECT * FROM operations WHERE operation_id = ?")
        .get(opReceiptId) as unknown as RawOperationRow
      const receipt = this.rowToOperationReceipt(receiptRow, false)

      this.db.exec("COMMIT;")
      if (emittedWorkspaceEvent) {
        this.emitEventToListeners(emittedWorkspaceEvent)
      }
      if (emittedRunEvent) {
        this.emitRunEventToListeners(emittedRunEvent)
      }
      return {
        authorization: card,
        runEventSeq: runEvt?.seq ?? null,
        output,
        receipt,
        replayed: false,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to record execution authorization decision in SQLite transaction.",
        { cause: err },
      )
    }
  }

  consumeExecAuthorizationCas(input: {
    readonly authorizationId: string
    readonly projectId: string
    readonly actorId: string
    readonly expectedBindingDigestSha256: string
    readonly executionId: string
    readonly nowIso: string
  }):
    | { readonly consumed: true; readonly card: ExecAuthorizationCard }
    | {
        readonly consumed: false
        readonly currentStatus: ExecAuthorizationStatus | null
      } {
    this.assertOpen()
    const now = input.nowIso
    const nowMs = Date.parse(now)
    let emittedWorkspaceEvent: WorkspaceEvent | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const updateRes = this.db
        .prepare(
          `UPDATE research_exec_authorizations
           SET status = 'consumed',
               consumed_at = ?,
               consumed_by = ?,
               consumed_by_job_id = ?,
               updated_at = ?
           WHERE authorization_id = ?
             AND workspace_id = ?
             AND project_id = ?
             AND status = 'approved'
             AND binding_digest_sha256 = ?
             AND expires_at > ?`,
        )
        .run(
          now,
          input.actorId,
          input.executionId,
          now,
          input.authorizationId,
          this.workspaceId,
          input.projectId,
          input.expectedBindingDigestSha256,
          now,
        )

      if (Number(updateRes.changes) !== 1) {
        const currentRow = this.selectExecAuthorizationRow(
          input.authorizationId,
        )
        if (!currentRow) {
          this.db.exec("COMMIT;")
          return { consumed: false, currentStatus: null }
        }
        let currentStatus: ExecAuthorizationStatus = currentRow.status
        if (
          (currentRow.status === "pending" ||
            currentRow.status === "approved") &&
          Date.parse(currentRow.expires_at) <= nowMs
        ) {
          this.db
            .prepare(
              `UPDATE research_exec_authorizations
               SET status = 'expired', updated_at = ?
               WHERE authorization_id = ? AND workspace_id = ?`,
            )
            .run(now, input.authorizationId, this.workspaceId)
          currentStatus = "expired"
        }
        this.db.exec("COMMIT;")
        return { consumed: false, currentStatus }
      }

      const row = this.selectExecAuthorizationRow(input.authorizationId)!
      emittedWorkspaceEvent = this.insertEventRowInTx({
        projectId: input.projectId,
        eventType: "exec.authorization.consumed",
        operationId: null,
        artifactRef: null,
        actorId: input.actorId,
        payload: {
          execAuthId: input.authorizationId,
          executionId: input.executionId,
          runId: row.run_id,
          bindingDigestSha256: row.binding_digest_sha256,
          consumedBy: input.actorId,
        },
        createdAt: now,
      })

      const card = this.hydrateExecAuthorizationRow(row, nowMs)
      this.db.exec("COMMIT;")

      if (emittedWorkspaceEvent) {
        this.emitEventToListeners(emittedWorkspaceEvent)
      }
      return { consumed: true, card }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) throw err
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to atomically consume execution authorization card.",
        { cause: err },
      )
    }
  }

  recordExecExecutionReceipt(input: {
    readonly executionId: string
    readonly authorizationId: string
    readonly projectId: string
    readonly runId: string
    readonly bindingDigestSha256: string
    readonly executedBy: string
    readonly sandboxKind: string
    readonly status: "succeeded" | "failed"
    readonly exitCode: number
    readonly durationMs: number
    readonly outputDigestSha256: string | null
    readonly outputByteLength: number
    readonly summary: Record<string, unknown>
    readonly outputArtifacts: readonly ArtifactRef[]
    readonly errorCode: string | null
    readonly errorMessage: string | null
    readonly nowIso: string
  }): {
    readonly authorization: ExecAuthorizationCard
    readonly receipt: ExecExecutionReceipt
    readonly runEventSeq: number
  } {
    this.assertOpen()
    const now = input.nowIso
    const nowMs = Date.parse(now)
    let emittedWorkspaceEvent: WorkspaceEvent | null = null
    let emittedRunEvent: ResearchRunEventRecord | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const authRow = this.selectExecAuthorizationRow(input.authorizationId)
      if (!authRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Execution authorization "${input.authorizationId}" does not exist.`,
        )
      }

      this.db
        .prepare(
          `INSERT INTO research_exec_receipts (
            execution_id, authorization_id, workspace_id, project_id, run_id,
            binding_digest_sha256, executed_by, sandbox_kind, status, exit_code,
            duration_ms, output_digest_sha256, output_byte_length,
            summary_json, output_artifacts_json, error_code, error_message, executed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.executionId,
          input.authorizationId,
          this.workspaceId,
          input.projectId,
          input.runId,
          input.bindingDigestSha256,
          input.executedBy,
          input.sandboxKind,
          input.status,
          input.exitCode,
          input.durationMs,
          input.outputDigestSha256,
          input.outputByteLength,
          JSON.stringify(input.summary),
          JSON.stringify(input.outputArtifacts),
          input.errorCode,
          input.errorMessage,
          now,
        )

      this.db
        .prepare(
          `UPDATE research_exec_authorizations
           SET updated_at = ?
           WHERE authorization_id = ? AND workspace_id = ?`,
        )
        .run(now, input.authorizationId, this.workspaceId)

      const parsedScope = ExecInputScopeSchema.parse(
        JSON.parse(authRow.input_scope_json),
      )
      const inputArtifactRefs: ArtifactRef[] = parsedScope.inputRevisions.map(
        (r) => ({ id: r.id, revision: r.revision }),
      )

      const runEvt = this.appendExecRunEventInTx({
        projectId: input.projectId,
        runId: input.runId,
        operationId: "exec.run",
        stepId: `step-exec-run-${input.executionId}`.slice(0, 128),
        stepStatus: input.status === "succeeded" ? "succeeded" : "failed",
        actorId: input.executedBy,
        params: {
          execAuthId: input.authorizationId,
          executionId: input.executionId,
          bindingDigestSha256: input.bindingDigestSha256,
          codeSha256: authRow.code_sha256,
          lockfileSha256: authRow.lockfile_sha256,
          writeIntent: authRow.write_intent,
          sandboxKind: input.sandboxKind,
          exitCode: input.exitCode,
          ...(input.outputDigestSha256
            ? { outputDigestSha256: input.outputDigestSha256 }
            : {}),
          outputByteLength: input.outputByteLength,
          approvedHeadMutated: false,
        },
        inputs: inputArtifactRefs,
        outputs: input.outputArtifacts,
        receiptOperationId: null,
        durationMs: input.durationMs,
        errorCode: input.errorCode,
        errorMessage: input.errorMessage,
        workspaceEventType: "exec.execution.completed",
        workspaceEventPayload: {
          execAuthId: input.authorizationId,
          executionId: input.executionId,
          status: input.status,
          exitCode: input.exitCode,
          sandboxKind: input.sandboxKind,
          bindingDigestSha256: input.bindingDigestSha256,
        },
        now,
      })

      if (!runEvt) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          `Linked research run "${input.runId}" disappeared while recording execution receipt.`,
        )
      }
      emittedWorkspaceEvent = runEvt.workspaceEvent
      emittedRunEvent = runEvt.runEvent

      const receipt = this.hydrateExecReceiptRow(
        this.selectExecReceiptRow(input.authorizationId)!,
      )
      const authorization = this.hydrateExecAuthorizationRow(
        this.selectExecAuthorizationRow(input.authorizationId)!,
        nowMs,
      )

      this.db.exec("COMMIT;")
      if (emittedWorkspaceEvent) {
        this.emitEventToListeners(emittedWorkspaceEvent)
      }
      if (emittedRunEvent) {
        this.emitRunEventToListeners(emittedRunEvent)
      }
      return {
        authorization,
        receipt,
        runEventSeq: runEvt.seq,
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      if (err instanceof CoreStoreError) throw err
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to persist research execution receipt in SQLite transaction.",
        { cause: err },
      )
    }
  }

  recordExecRunDiagnosticEvent(input: {
    readonly authorizationId: string
    readonly projectId: string
    readonly runId: string
    readonly actorId: string
    readonly errorCode: string
    readonly errorMessage: string
    readonly reason: string
    readonly sandboxKind?: string
    readonly nowIso: string
  }): number | null {
    this.assertOpen()
    if (this.schemaUserVersion < 9) return null
    let emittedWorkspaceEvent: WorkspaceEvent | null = null
    let emittedRunEvent: ResearchRunEventRecord | null = null

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const authRow = this.selectExecAuthorizationRow(input.authorizationId)
      const runEvt = this.appendExecRunEventInTx({
        projectId: input.projectId,
        runId: input.runId,
        operationId: "exec.run",
        stepId:
          `step-exec-refused-${input.authorizationId}-${randomUUID().slice(0, 8)}`.slice(
            0,
            128,
          ),
        stepStatus: "failed",
        actorId: input.actorId,
        params: {
          execAuthId: input.authorizationId,
          refusalReason: input.reason,
          ...(authRow
            ? {
                bindingDigestSha256: authRow.binding_digest_sha256,
                codeSha256: authRow.code_sha256,
                execAuthStatus: authRow.status,
              }
            : {}),
          ...(input.sandboxKind ? { sandboxKind: input.sandboxKind } : {}),
          draftPreserved: true,
          approvedHeadMutated: false,
        },
        inputs: [],
        outputs: [],
        receiptOperationId: null,
        durationMs: 0,
        errorCode: input.errorCode,
        errorMessage: input.errorMessage,
        workspaceEventType: "exec.execution.refused",
        workspaceEventPayload: {
          execAuthId: input.authorizationId,
          reason: input.reason,
          errorCode: input.errorCode,
        },
        now: input.nowIso,
      })

      emittedWorkspaceEvent = runEvt?.workspaceEvent ?? null
      emittedRunEvent = runEvt?.runEvent ?? null
      this.db.exec("COMMIT;")
      if (emittedWorkspaceEvent) {
        this.emitEventToListeners(emittedWorkspaceEvent)
      }
      if (emittedRunEvent) {
        this.emitRunEventToListeners(emittedRunEvent)
      }
      return runEvt?.seq ?? null
    } catch {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore rollback error
      }
      return null
    }
  }

  // --- MS-55 / PROJ-02.b: Offline Project Import Provenance & Atomic Commit ---

  getProjectImportProvenance(
    projectId: string,
  ): ProjectImportProvenanceRecord | null {
    this.assertOpen()
    if (this.schemaUserVersion < 10) return null
    const safeProjectId = assertSafeSegment(projectId, "projectId")
    const project = this.getProject(safeProjectId)
    if (!project) return null

    const row = this.db
      .prepare(
        `SELECT * FROM project_imports
         WHERE workspace_id = ? AND project_id = ?`,
      )
      .get(this.workspaceId, safeProjectId) as
      | {
          project_id: string
          workspace_id: string
          source_workspace_id: string
          source_project_id: string
          source_snapshot_id: string
          manifest_digest_sha256: string
          archive_sha256: string
          format: string
          format_version: string
          exported_at: string
          exported_by: string
          imported_at: string
          imported_by: string
          entry_scene_artifact_id: string | null
          entry_scene_revision: number | null
          source_provenance_chain_json: string
          pkg_ref_mapping_json: string
          source_reference_revisions_json: string
          source_reviews_json: string
          source_review_events_json: string
          source_approved_heads_json: string
          licenses_and_provenance_json: string
          non_clinical_notice: string
        }
      | undefined
    if (!row) return null

    const chainRaw = JSON.parse(row.source_provenance_chain_json) as unknown[]
    const pkgRefToLocalId = JSON.parse(row.pkg_ref_mapping_json) as Record<
      string,
      string
    >
    const storedRefsRaw = JSON.parse(
      row.source_reference_revisions_json,
    ) as unknown[]
    const sourceReviewsRaw = JSON.parse(row.source_reviews_json) as unknown[]
    const sourceReviewEventsRaw = JSON.parse(
      row.source_review_events_json,
    ) as unknown[]
    const licensesRaw = JSON.parse(
      row.licenses_and_provenance_json,
    ) as unknown[]

    // Enrich each sourceReferenceRevision with live local approvedHead status!
    const sourceReferenceRevisions: ProjectImportSourceReferenceRevision[] =
      storedRefsRaw.map((entry) => {
        const parsed = ProjectImportSourceReferenceRevisionSchema.parse(entry)
        const liveApprovedHead = this.getApprovedHead(parsed.localArtifactId)
        const localApprovalStatus: ProjectImportLocalApprovalStatus =
          liveApprovedHead !== null
            ? "local_approved"
            : "source_approved_local_pending"
        const statusBadge =
          liveApprovedHead !== null
            ? "本地已认可"
            : "来源已批准 · 本地待认可"
        return ProjectImportSourceReferenceRevisionSchema.parse({
          ...parsed,
          localApprovedHead: liveApprovedHead,
          localApprovalStatus,
          statusBadge,
        })
      })

    const entrySceneRef =
      this.getProjectEntrySceneRef(safeProjectId) ??
      (row.entry_scene_artifact_id && row.entry_scene_revision !== null
        ? { id: row.entry_scene_artifact_id, revision: row.entry_scene_revision }
        : null)

    return ProjectImportProvenanceRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      projectId: safeProjectId,
      projectName: project.name,
      sourceWorkspaceId: row.source_workspace_id,
      sourceProjectId: row.source_project_id,
      sourceSnapshotId: row.source_snapshot_id,
      manifestDigestSha256: row.manifest_digest_sha256,
      archiveSha256: row.archive_sha256,
      format: row.format,
      formatVersion: row.format_version,
      exportedAt: row.exported_at,
      exportedBy: row.exported_by,
      importedAt: row.imported_at,
      importedBy: row.imported_by,
      entrySceneRef,
      sourceProvenanceChain: chainRaw.map((h) =>
        ProjectImportProvenanceHopSchema.parse(h),
      ),
      pkgRefToLocalId,
      sourceReferenceRevisions,
      sourceReviews: sourceReviewsRaw.map((r) =>
        ProjectImportSourceReviewRecordSchema.parse(r),
      ),
      sourceReviewEvents: sourceReviewEventsRaw.map((e) =>
        ProjectImportSourceReviewEventRecordSchema.parse(e),
      ),
      licensesAndProvenance: licensesRaw.map((l) =>
        ProjectPackageLicenseProvenanceSchema.parse(l),
      ),
      nonClinicalNotice: row.non_clinical_notice,
      scriptStaticOnly: true,
      scriptExecutions: 0,
    })
  }

  findImportedProjectsBySource(params: {
    readonly sourceSnapshotId: string
    readonly manifestDigestSha256: string
    readonly allowedProjectIds?: readonly string[]
  }): Array<{
    readonly projectId: string
    readonly projectName: string
    readonly importedAt: string
  }> {
    this.assertOpen()
    if (this.schemaUserVersion < 10) return []
    if (
      params.allowedProjectIds !== undefined &&
      params.allowedProjectIds.length === 0
    ) {
      return []
    }
    const clauses = [
      "pi.workspace_id = ?",
      "pi.source_snapshot_id = ?",
      "pi.manifest_digest_sha256 = ?",
    ]
    const sqlParams: Array<string | number> = [
      this.workspaceId,
      params.sourceSnapshotId,
      params.manifestDigestSha256,
    ]
    if (params.allowedProjectIds && params.allowedProjectIds.length > 0) {
      const ph = params.allowedProjectIds.map(() => "?").join(", ")
      clauses.push(`pi.project_id IN (${ph})`)
      sqlParams.push(...params.allowedProjectIds)
    }
    const rows = this.db
      .prepare(
        `SELECT pi.project_id, p.name AS project_name, pi.imported_at
         FROM project_imports pi
         JOIN projects p ON p.project_id = pi.project_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY pi.imported_at ASC, pi.project_id ASC`,
      )
      .all(...sqlParams) as Array<{
      project_id: string
      project_name: string
      imported_at: string
    }>
    return rows.map((r) => ({
      projectId: r.project_id,
      projectName: r.project_name,
      importedAt: r.imported_at,
    }))
  }

  findProjectsByName(params: {
    readonly name: string
    readonly allowedProjectIds?: readonly string[]
    readonly excludeProjectId?: string
  }): Array<{ readonly projectId: string; readonly name: string }> {
    this.assertOpen()
    if (
      params.allowedProjectIds !== undefined &&
      params.allowedProjectIds.length === 0
    ) {
      return []
    }
    const clauses = ["name = ?"]
    const sqlParams: Array<string | number> = [params.name]
    if (params.allowedProjectIds && params.allowedProjectIds.length > 0) {
      const ph = params.allowedProjectIds.map(() => "?").join(", ")
      clauses.push(`project_id IN (${ph})`)
      sqlParams.push(...params.allowedProjectIds)
    }
    if (params.excludeProjectId) {
      clauses.push("project_id != ?")
      sqlParams.push(params.excludeProjectId)
    }
    const rows = this.db
      .prepare(
        `SELECT project_id, name FROM projects
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at ASC, project_id ASC`,
      )
      .all(...sqlParams) as Array<{ project_id: string; name: string }>
    return rows.map((r) => ({ projectId: r.project_id, name: r.name }))
  }

  commitImportedProject(
    input: CommitImportedProjectInput,
  ): CommitImportedProjectResult {
    this.assertOpen()
    if (this.schemaUserVersion < 10) {
      throw new CoreStoreError(
        "UNSUPPORTED_SCHEMA_VERSION",
        `Workspace schema version ${this.schemaUserVersion} does not support project.import (requires v10).`,
      )
    }

    const localProjectId = assertSafeSegment(input.localProjectId, "projectId")
    if (localProjectId === WORKSPACE_SCOPE_SENTINEL) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `Project identifier "${WORKSPACE_SCOPE_SENTINEL}" is reserved.`,
      )
    }
    const projectName = input.projectName.trim()
    if (!projectName) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Imported project name must be non-empty.",
      )
    }

    // 1. Pre-check & promote staged asset files to CAS BEFORE BEGIN IMMEDIATE
    //    tracking newly created CAS files so we can unlink them on rollback!
    const createdPhysicalFiles: Array<{ sha256: string; path: string }> = []
    const seenShaInBatch = new Set<string>()
    try {
      for (const asset of input.assets) {
        if (!existsSync(asset.stagedDiskPath)) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Staged asset file for "${asset.pkgRef}" is missing prior to atomic publish.`,
            { details: { reason: "MISSING_ASSET", pkgRef: asset.pkgRef } },
          )
        }
        const hashed = hashFileStreamingSync(asset.stagedDiskPath)
        if (
          hashed.byteLength !== asset.byteLength ||
          hashed.sha256 !== asset.sha256
        ) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Staged asset "${asset.pkgRef}" failed SHA-256 or byteLength verification prior to atomic publish.`,
            {
              details: {
                reason: "ASSET_SHA256_MISMATCH",
                pkgRef: asset.pkgRef,
                expectedSha256: asset.sha256,
                actualSha256: hashed.sha256,
              },
            },
          )
        }

        const targetAssetPath = assetDiskPath(this.paths.rootDir, asset.sha256)
        const targetParentDir = resolveContainedPath(
          this.paths.rootDir,
          "assets",
          "sha256",
          asset.sha256.slice(0, 2),
          asset.sha256.slice(2, 4),
        )
        mkdirSync(targetParentDir, { recursive: true })

        if (existsSync(targetAssetPath)) {
          if (!seenShaInBatch.has(asset.sha256)) {
            const existing = hashFileStreamingSync(targetAssetPath)
            if (
              existing.byteLength !== asset.byteLength ||
              existing.sha256 !== asset.sha256
            ) {
              throw new CoreStoreError(
                "CORRUPT_ASSET",
                "Existing content-addressed asset on disk failed integrity verification during import deduplication.",
                {
                  details: {
                    expectedSha256: asset.sha256,
                    actualSha256: existing.sha256,
                  },
                },
              )
            }
          }
          if (existsSync(asset.stagedDiskPath)) {
            unlinkSync(asset.stagedDiskPath)
          }
        } else {
          try {
            renameSync(asset.stagedDiskPath, targetAssetPath)
            createdPhysicalFiles.push({
              sha256: asset.sha256,
              path: targetAssetPath,
            })
          } catch {
            copyFileSync(asset.stagedDiskPath, targetAssetPath)
            unlinkSync(asset.stagedDiskPath)
            createdPhysicalFiles.push({
              sha256: asset.sha256,
              path: targetAssetPath,
            })
          }
        }
        seenShaInBatch.add(asset.sha256)
      }

      if (input.faults?.failBeforeDbCommit) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Simulated mid-import fault prior to SQLite commit; zero project rows created.",
          {
            retryable: true,
            details: { reason: "SIMULATED_MID_IMPORT_FAULT", stage: "before-db-commit" },
          },
        )
      }

      let emittedEvent: WorkspaceEvent | null = null
      let finalOutput: Record<string, unknown> | null = null
      let finalReceipt: OperationReceipt | null = null
      let replayed = false

      this.db.exec("BEGIN IMMEDIATE;")
      try {
        // 2. Re-check idempotency receipt atomically inside BEGIN IMMEDIATE
        const existingReceipt = this.findOperationReceipt({
          scopeKey: WORKSPACE_SCOPE_SENTINEL,
          actorId: input.actorId,
          operationName: "project.import",
          idempotencyKey: input.idempotencyKey,
        })
        if (existingReceipt) {
          if (existingReceipt.inputHash !== input.inputHash) {
            throw new CoreStoreError(
              "IDEMPOTENCY_CONFLICT",
              `Idempotency key "${input.idempotencyKey}" for operation "project.import" was already used with different input parameters.`,
              {
                details: {
                  operationId: "project.import",
                  idempotencyKey: input.idempotencyKey,
                  existingOperationId: existingReceipt.operationId,
                },
              },
            )
          }
          this.db.exec("ROLLBACK;")
          return {
            output: existingReceipt.result ?? {},
            receipt: { ...existingReceipt, replayed: true },
            replayed: true,
          }
        }

        // 3. Re-check duplicate source snapshot inside BEGIN IMMEDIATE (scoped strictly to caller's authorized projects!)
        if (input.duplicateStrategy === "prompt") {
          const existingCopies = this.findImportedProjectsBySource({
            sourceSnapshotId: input.sourceSnapshotId,
            manifestDigestSha256: input.manifestDigestSha256,
            allowedProjectIds: input.allowedProjectIds,
          })
          if (existingCopies.length > 0) {
            const first = existingCopies[0]
            throw new CoreStoreError(
              "DUPLICATE_IMPORT_SOURCE",
              `Source project snapshot "${input.sourceSnapshotId}" has already been imported as local project "${first.projectId}" ("${first.projectName}"). Open the existing copy or pass duplicateStrategy="create_new_copy" to create an independent copy.`,
              {
                retryable: false,
                details: {
                  duplicateDetected: true,
                  existingProjectId: first.projectId,
                  existingProjectName: first.projectName,
                  existingProjectIds: existingCopies.map((c) => c.projectId),
                  sourceWorkspaceId: input.sourceWorkspaceId,
                  sourceProjectId: input.sourceProjectId,
                  sourceSnapshotId: input.sourceSnapshotId,
                  manifestDigestSha256: input.manifestDigestSha256,
                  actionOptions: ["open_existing", "create_new_copy"],
                },
                suggestions: [
                  `Open existing local project "${first.projectId}" to continue working without duplicating data.`,
                  'Or retry project.import with a new idempotencyKey and duplicateStrategy: "create_new_copy" to create an independent second copy.',
                ],
              },
            )
          }
        }

        // 4. Verify explicit/allocated projectId does not collide with any existing project!
        if (this.getProject(localProjectId)) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Local project "${localProjectId}" already exists; project.import never overwrites existing projects.`,
            {
              details: {
                reason: "PROJECT_ID_COLLISION",
                projectId: localProjectId,
              },
            },
          )
        }

        // 5. Detect name conflict among caller's authorized projects (warning only; never overwrites!)
        const sameNameProjects = this.findProjectsByName({
          name: projectName,
          allowedProjectIds: input.allowedProjectIds,
          excludeProjectId: localProjectId,
        })
        const nameConflict = sameNameProjects.length > 0
        const conflictingProjectIds = sameNameProjects.map((p) => p.projectId)
        const warnings: string[] = []
        if (nameConflict) {
          warnings.push(
            `Another project named "${projectName}" already exists (${conflictingProjectIds.join(", ")}); imported with fresh local projectId "${localProjectId}".`,
          )
        }

        // 6. Insert project row
        this.db
          .prepare(
            "INSERT INTO projects (project_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
          )
          .run(localProjectId, projectName, input.importedAt, input.importedAt)

        const projectRecord = ProjectRecordSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          workspaceId: this.workspaceId,
          projectId: localProjectId,
          name: projectName,
          createdAt: input.importedAt,
          updatedAt: input.importedAt,
        })

        if (input.faults?.failAfterProjectInsert) {
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            "Simulated mid-import fault after project insert; SQLite transaction will roll back cleanly.",
            {
              retryable: true,
              details: {
                reason: "SIMULATED_MID_IMPORT_FAULT",
                stage: "after-project-insert",
              },
            },
          )
        }

        // 7. Upsert CAS assets (reusing existing asset_id on sha256 match!)
        const localAssetIdByPkgRef = new Map<string, string>()
        const localAssetIdBySourceAssetId = new Map<string, string>()
        const selectAssetBySha = this.db.prepare(
          "SELECT asset_id FROM assets WHERE sha256 = ?",
        )
        const insertAsset = this.db.prepare(
          `INSERT INTO assets (asset_id, sha256, media_type, byte_length, created_at, verified_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        for (const asset of input.assets) {
          const existingRow = selectAssetBySha.get(asset.sha256) as
            | { asset_id: string }
            | undefined
          let canonicalAssetId: string
          if (existingRow) {
            canonicalAssetId = existingRow.asset_id
          } else {
            canonicalAssetId = `asset-${randomUUID().replaceAll("-", "").slice(0, 16)}`
            insertAsset.run(
              canonicalAssetId,
              asset.sha256,
              asset.mediaType,
              asset.byteLength,
              input.importedAt,
              input.importedAt,
            )
          }
          localAssetIdByPkgRef.set(asset.pkgRef, canonicalAssetId)
          for (const srcId of asset.sourceAssetIds) {
            localAssetIdBySourceAssetId.set(srcId, canonicalAssetId)
          }
        }

        // 8. Finalize payloads & pkgRefToLocalId once canonical local assetIds are known
        const finalized = input.finalizePayloads({
          localAssetIdByPkgRef,
          localAssetIdBySourceAssetId,
        })

        // 9. Insert artifacts
        const insertArtifact = this.db.prepare(
          `INSERT INTO artifacts (
            artifact_id, workspace_id, project_id, kind, name,
            latest_revision, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        for (const art of input.artifacts) {
          insertArtifact.run(
            art.localArtifactId,
            this.workspaceId,
            localProjectId,
            art.kind,
            art.name,
            art.latestRevision,
            art.createdAt,
            art.updatedAt,
          )
        }

        // 10. Insert revisions in topological order
        const insertRevision = this.db.prepare(
          `INSERT INTO revisions (
            artifact_id, revision, workspace_id, project_id, kind, name,
            parent_revision, restored_from_artifact_id, restored_from_revision,
            spatial_json, payload_json, provenance_json, content_sha256, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        for (const rev of finalized.revisions) {
          insertRevision.run(
            rev.localArtifactId,
            rev.revision,
            this.workspaceId,
            localProjectId,
            rev.kind,
            rev.name,
            rev.parentRevision,
            rev.restoredFrom?.id ?? null,
            rev.restoredFrom?.revision ?? null,
            rev.spatial ? JSON.stringify(rev.spatial) : null,
            JSON.stringify(rev.payload),
            JSON.stringify(rev.provenance),
            rev.contentSha256,
            rev.createdAt,
          )
        }

        // 11. Insert revision_assets & source_edges
        const insertRevAsset = this.db.prepare(
          `INSERT OR IGNORE INTO revision_assets (
            artifact_id, revision, role, asset_id, media_type
          ) VALUES (?, ?, ?, ?, ?)`,
        )
        const insertSourceEdge = this.db.prepare(
          `INSERT OR IGNORE INTO source_edges (
            artifact_id, revision, source_artifact_id, source_revision, relation
          ) VALUES (?, ?, ?, ?, ?)`,
        )
        for (const rev of finalized.revisions) {
          for (const binding of rev.assetBindings) {
            const localAssetId = localAssetIdByPkgRef.get(binding.assetPkgRef)
            if (!localAssetId) {
              throw new CoreStoreError(
                "CORRUPT_ASSET",
                `Asset pkgRef "${binding.assetPkgRef}" did not resolve during atomic import commit.`,
              )
            }
            insertRevAsset.run(
              rev.localArtifactId,
              rev.revision,
              binding.role,
              localAssetId,
              binding.mediaType,
            )
          }
          for (const edge of rev.sourceEdges) {
            insertSourceEdge.run(
              rev.localArtifactId,
              rev.revision,
              edge.sourceArtifactId,
              edge.sourceRevision,
              edge.relation,
            )
          }
        }

        // 12. Insert spatial comments & replies (ZERO comment_grants reactivated!)
        const insertComment = this.db.prepare(
          `INSERT INTO comments (
            comment_id, workspace_id, project_id,
            volume_artifact_id, volume_revision,
            target_artifact_id, target_revision,
            segment_ids_json, frame_id, anchor_kind, anchor_json,
            observation_json, message, author_id, intent, status,
            resolved_by, resolved_at, resolution_note, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        const insertRetentionPin = this.db.prepare(
          `INSERT OR REPLACE INTO asset_retention_pins (
            pin_id, workspace_id, project_id, run_id,
            manifest_artifact_id, manifest_revision, asset_id, source_asset_id,
            retention_policy, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        const commentVolumeById = new Map<string, ArtifactRef>()
        for (const cmt of finalized.comments) {
          commentVolumeById.set(cmt.localCommentId, cmt.volume)
          insertComment.run(
            cmt.localCommentId,
            this.workspaceId,
            localProjectId,
            cmt.volume.id,
            cmt.volume.revision,
            cmt.target?.id ?? null,
            cmt.target?.revision ?? null,
            JSON.stringify(cmt.segmentIds),
            cmt.frameId,
            cmt.anchorKind,
            JSON.stringify(cmt.anchor),
            cmt.observation ? JSON.stringify(cmt.observation) : null,
            cmt.message,
            cmt.authorId,
            cmt.intent,
            cmt.status,
            cmt.resolvedBy,
            cmt.resolvedAt,
            cmt.resolutionNote,
            cmt.createdAt,
            cmt.updatedAt,
          )
          if (cmt.observationImageAssetPkgRef) {
            const obsAssetId = localAssetIdByPkgRef.get(
              cmt.observationImageAssetPkgRef,
            )
            if (obsAssetId) {
              insertRetentionPin.run(
                `imppin-cmt-${randomUUID().replaceAll("-", "").slice(0, 14)}`,
                this.workspaceId,
                localProjectId,
                null,
                cmt.volume.id,
                cmt.volume.revision,
                obsAssetId,
                obsAssetId,
                "comment-observation-evidence",
                input.importedAt,
              )
            }
          }
        }

        const insertReply = this.db.prepare(
          `INSERT INTO comment_replies (
            reply_id, comment_id, grant_id, workspace_id, project_id,
            author_id, message, observation_ids_json,
            candidate_artifact_id, candidate_revision,
            review_id, no_change_needed, created_at,
            delivery_id, evidence_refs_json, session_id
          ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, NULL)`,
        )
        for (const rep of finalized.commentReplies) {
          insertReply.run(
            rep.localReplyId,
            rep.localCommentId,
            this.workspaceId,
            localProjectId,
            rep.authorId,
            rep.message,
            JSON.stringify(rep.observationIds),
            rep.candidate?.id ?? null,
            rep.candidate?.revision ?? null,
            rep.noChangeNeeded ? 1 : 0,
            rep.createdAt,
            JSON.stringify(rep.evidenceRefs),
          )
          const parentVol = commentVolumeById.get(rep.localCommentId)
          if (parentVol) {
            for (const assetPkgRef of rep.evidenceAssetPkgRefs) {
              const evAssetId = localAssetIdByPkgRef.get(assetPkgRef)
              if (evAssetId) {
                insertRetentionPin.run(
                  `imppin-rep-${randomUUID().replaceAll("-", "").slice(0, 14)}`,
                  this.workspaceId,
                  localProjectId,
                  null,
                  parentVol.id,
                  parentVol.revision,
                  evAssetId,
                  evAssetId,
                  "comment-reply-evidence",
                  input.importedAt,
                )
              }
            }
          }
        }

        // 13. Insert archived research runs (strictly static, read-only replay only!) + retention pins
        const insertRun = this.db.prepare(
          `INSERT INTO research_runs (
            run_id, workspace_id, project_id, title, question,
            initiator_actor_id, initiator_actor_type, status, terminal_reason,
            input_revisions_json, comment_id, delivery_id, comment_grant_id,
            budget_json, latest_seq, steps_used, observations_used,
            created_at, updated_at, completed_at, cancelled_at, cancelled_by,
            derived_from_run_id, source_manifest_artifact_id, source_manifest_revision,
            latest_archive_artifact_id, latest_archive_revision
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 0, 0, ?, ?, ?, NULL, NULL, ?, NULL, NULL, ?, ?)`,
        )
        const insertRunArchive = this.db.prepare(
          `INSERT INTO research_run_archives (
            run_id, manifest_artifact_id, manifest_revision,
            workspace_id, project_id, from_sequence, to_sequence,
            manifest_sha256, archived_by, reason, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        const defaultRunBudgetJson = JSON.stringify(
          ResearchRunBudgetSchema.parse({}),
        )
        for (const run of input.archivedRuns) {
          const maxToSeq = run.archives.reduce(
            (m, a) => Math.max(m, a.toSequence),
            0,
          )
          insertRun.run(
            run.localRunId,
            this.workspaceId,
            localProjectId,
            run.title,
            run.question,
            run.initiatorActorId,
            run.initiatorActorType,
            run.archivedStatus,
            run.terminalReason,
            JSON.stringify(run.inputRevisions),
            run.localCommentId,
            defaultRunBudgetJson,
            maxToSeq,
            run.createdAt,
            run.updatedAt,
            run.completedAt,
            run.localDerivedFromRunId,
            run.latestArchiveRef.id,
            run.latestArchiveRef.revision,
          )
          for (const arch of run.archives) {
            insertRunArchive.run(
              run.localRunId,
              arch.manifestArtifactId,
              arch.manifestRevision,
              this.workspaceId,
              localProjectId,
              arch.fromSequence,
              arch.toSequence,
              arch.manifestSha256,
              arch.archivedBy,
              arch.reason,
              arch.createdAt,
            )
            for (const assetPkgRef of arch.pinnedAssetPkgRefs) {
              const pinnedAssetId = localAssetIdByPkgRef.get(assetPkgRef)
              if (pinnedAssetId) {
                insertRetentionPin.run(
                  `imppin-run-${randomUUID().replaceAll("-", "").slice(0, 14)}`,
                  this.workspaceId,
                  localProjectId,
                  run.localRunId,
                  arch.manifestArtifactId,
                  arch.manifestRevision,
                  pinnedAssetId,
                  pinnedAssetId,
                  "research-run-archive",
                  input.importedAt,
                )
              }
            }
          }
        }

        // 14. Insert project_imports lineage & source historical provenance
        //     NOTE: approved_heads is deliberately NOT populated (local approvedHead === null)!
        this.db
          .prepare(
            `INSERT INTO project_imports (
              project_id, workspace_id,
              source_workspace_id, source_project_id, source_snapshot_id,
              manifest_digest_sha256, archive_sha256,
              format, format_version, exported_at, exported_by,
              imported_at, imported_by,
              entry_scene_artifact_id, entry_scene_revision,
              source_provenance_chain_json, pkg_ref_mapping_json,
              source_reference_revisions_json, source_reviews_json,
              source_review_events_json, source_approved_heads_json,
              licenses_and_provenance_json, non_clinical_notice
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            localProjectId,
            this.workspaceId,
            input.sourceWorkspaceId,
            input.sourceProjectId,
            input.sourceSnapshotId,
            input.manifestDigestSha256,
            input.archiveSha256,
            input.format,
            input.formatVersion,
            input.exportedAt,
            input.exportedBy,
            input.importedAt,
            input.actorId,
            input.entrySceneRef?.id ?? null,
            input.entrySceneRef?.revision ?? null,
            JSON.stringify(input.sourceProvenanceChain),
            JSON.stringify(finalized.pkgRefToLocalId),
            JSON.stringify(input.sourceReferenceRevisions),
            JSON.stringify(input.sourceReviews),
            JSON.stringify(input.sourceReviewEvents),
            JSON.stringify(input.sourceReferenceRevisions),
            JSON.stringify(input.licensesAndProvenance),
            input.nonClinicalNotice,
          )

        // 15. Build output & record idempotent workspace-scoped operation receipt
        const builtOutput = input.buildOutput({
          project: projectRecord,
          importedAt: input.importedAt,
          nameConflict,
          conflictingProjectIds,
          warnings,
          pkgRefToLocalId: finalized.pkgRefToLocalId,
          localAssetIdByPkgRef,
        })

        const operationId = `op-${randomUUID()}`
        this.db
          .prepare(
            `INSERT INTO operations (
              operation_id, workspace_id, scope_key, project_id, actor_id,
              operation_name, operation_version, idempotency_key, input_hash,
              status, artifact_id, artifact_revision, result_json, error_json,
              created_at, completed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'succeeded', NULL, NULL, ?, NULL, ?, ?)`,
          )
          .run(
            operationId,
            this.workspaceId,
            WORKSPACE_SCOPE_SENTINEL,
            localProjectId,
            input.actorId,
            "project.import",
            input.operationVersion,
            input.idempotencyKey,
            input.inputHash,
            JSON.stringify(builtOutput),
            input.importedAt,
            input.importedAt,
          )

        emittedEvent = this.insertEventRowInTx({
          projectId: localProjectId,
          eventType: "project.imported",
          operationId,
          actorId: input.actorId,
          payload: {
            projectId: localProjectId,
            projectName,
            sourceWorkspaceId: input.sourceWorkspaceId,
            sourceProjectId: input.sourceProjectId,
            sourceSnapshotId: input.sourceSnapshotId,
            manifestDigestSha256: input.manifestDigestSha256,
            nameConflict,
            scriptExecutions: 0,
          },
          createdAt: input.importedAt,
        })

        input.faults?.storeFaults?.onBeforeCommitTransaction?.()
        if (input.faults?.storeFaults?.failAfterRename) {
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            "Injected failure before SQLite transaction commit for project.import.",
            {
              retryable: true,
              details: { reason: "SIMULATED_MID_IMPORT_FAULT", stage: "before-commit" },
            },
          )
        }

        finalOutput = builtOutput
        finalReceipt = OperationReceiptSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          operationId,
          workspaceId: this.workspaceId,
          projectId: localProjectId,
          actorId: input.actorId,
          operationName: "project.import",
          operationVersion: input.operationVersion,
          idempotencyKey: input.idempotencyKey,
          inputHash: input.inputHash,
          status: "succeeded",
          replayed: false,
          artifactRef: null,
          result: builtOutput,
          error: null,
          createdAt: input.importedAt,
          completedAt: input.importedAt,
        })
        replayed = false

        this.db.exec("COMMIT;")
      } catch (txErr) {
        try {
          this.db.exec("ROLLBACK;")
        } catch {
          // ignore rollback error
        }
        throw txErr
      }

      if (emittedEvent) {
        this.emitEventToListeners(emittedEvent)
      }

      return {
        output: finalOutput!,
        receipt: finalReceipt!,
        replayed,
      }
    } catch (err) {
      // Zero-residual cleanup of any brand-new CAS physical files written for this failed import!
      for (const created of createdPhysicalFiles) {
        try {
          const refRow = this.db
            .prepare("SELECT asset_id FROM assets WHERE sha256 = ?")
            .get(created.sha256) as { asset_id: string } | undefined
          if (!refRow && existsSync(created.path)) {
            unlinkSync(created.path)
          }
        } catch {
          // best-effort cleanup
        }
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to commit imported project transactionally.",
        { cause: err, details: { projectId: localProjectId } },
      )
    }
  }

  // --- v11: Case Project Origins & Cross-Port Authoritative Resume Records (B3) ---

  private static readonly CASE_ORIGIN_SELECT_COLS = `project_id, workspace_id, case_id, case_version, manifest_sha256,
                creation_request_key, setup_status,
                ct_import_idempotency_key, seg_import_idempotency_key, scene_init_idempotency_key,
                study_artifact_id, study_revision,
                volume_artifact_id, volume_revision,
                segmentation_artifact_id, segmentation_revision,
                scene_artifact_id, scene_revision,
                segment_number_map_json, last_error_code, last_error_message,
                created_at, updated_at`

  private static readonly RESUME_RECORD_SELECT_COLS = `workspace_id, actor_id, project_id, volume_artifact_id, volume_revision,
                segmentation_artifact_id, segmentation_revision,
                draft_id, draft_head_revision, active_module_id,
                viewport_state_json, linked_mesh_refs_json, linked_measurement_refs_json,
                updated_at`

  private hydrateProjectCaseOriginRow(row: {
    project_id: string
    workspace_id: string
    case_id: string
    case_version: string
    manifest_sha256: string
    creation_request_key: string
    setup_status: string
    ct_import_idempotency_key: string | null
    seg_import_idempotency_key: string | null
    scene_init_idempotency_key: string | null
    study_artifact_id: string | null
    study_revision: number | null
    volume_artifact_id: string | null
    volume_revision: number | null
    segmentation_artifact_id: string | null
    segmentation_revision: number | null
    scene_artifact_id: string | null
    scene_revision: number | null
    segment_number_map_json: string | null
    last_error_code: string | null
    last_error_message: string | null
    created_at: string
    updated_at: string
  }): ProjectCaseOrigin {
    let segmentNumberMap: Record<string, string> = {}
    if (row.segment_number_map_json) {
      try {
        const parsed = JSON.parse(row.segment_number_map_json) as unknown
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          segmentNumberMap = parsed as Record<string, string>
        }
      } catch {
        segmentNumberMap = {}
      }
    }
    const toRef = (
      id: string | null,
      revision: number | null,
    ): ArtifactRef | null =>
      id && typeof revision === "number" && revision >= 1
        ? { id, revision }
        : null
    const lastError =
      row.last_error_code && row.last_error_message
        ? {
            code: sanitizePublicMessage(row.last_error_code, "INTERNAL_ERROR"),
            message: sanitizePublicMessage(
              row.last_error_message,
              "Case project setup failed.",
            ),
          }
        : null

    return ProjectCaseOriginSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      caseId: row.case_id,
      caseVersion: row.case_version,
      manifestSha256: row.manifest_sha256,
      creationRequestKey: row.creation_request_key,
      setupStatus: row.setup_status,
      ctImportIdempotencyKey: row.ct_import_idempotency_key,
      segImportIdempotencyKey: row.seg_import_idempotency_key,
      sceneInitIdempotencyKey: row.scene_init_idempotency_key,
      studyRef: toRef(row.study_artifact_id, row.study_revision),
      volumeRef: toRef(row.volume_artifact_id, row.volume_revision),
      segmentationRef: toRef(
        row.segmentation_artifact_id,
        row.segmentation_revision,
      ),
      sceneRef: toRef(row.scene_artifact_id, row.scene_revision),
      segmentNumberMap,
      lastError,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })
  }

  getProjectCaseOrigin(projectId: string): ProjectCaseOrigin | null {
    this.assertOpen()
    if (this.schemaUserVersion < 11) return null
    const row = this.db
      .prepare(
        `SELECT ${WorkspaceStore.CASE_ORIGIN_SELECT_COLS}
         FROM project_case_origins
         WHERE workspace_id = ? AND project_id = ?`,
      )
      .get(this.workspaceId, projectId) as
      | Parameters<WorkspaceStore["hydrateProjectCaseOriginRow"]>[0]
      | undefined
    return row ? this.hydrateProjectCaseOriginRow(row) : null
  }

  getProjectCaseOriginByRequestKey(
    creationRequestKey: string,
  ): ProjectCaseOrigin | null {
    this.assertOpen()
    if (this.schemaUserVersion < 11) return null
    const key = creationRequestKey.trim()
    if (!key) return null
    const row = this.db
      .prepare(
        `SELECT ${WorkspaceStore.CASE_ORIGIN_SELECT_COLS}
         FROM project_case_origins
         WHERE workspace_id = ? AND creation_request_key = ?`,
      )
      .get(this.workspaceId, key) as
      | Parameters<WorkspaceStore["hydrateProjectCaseOriginRow"]>[0]
      | undefined
    return row ? this.hydrateProjectCaseOriginRow(row) : null
  }

  listProjectCaseOriginsByCase(
    caseId: string,
    caseVersion?: string,
  ): ProjectCaseOrigin[] {
    this.assertOpen()
    if (this.schemaUserVersion < 11) return []
    const sql = caseVersion
      ? `SELECT ${WorkspaceStore.CASE_ORIGIN_SELECT_COLS}
         FROM project_case_origins
         WHERE workspace_id = ? AND case_id = ? AND case_version = ?
         ORDER BY updated_at DESC, project_id ASC`
      : `SELECT ${WorkspaceStore.CASE_ORIGIN_SELECT_COLS}
         FROM project_case_origins
         WHERE workspace_id = ? AND case_id = ?
         ORDER BY updated_at DESC, project_id ASC`
    const rows = (
      caseVersion
        ? this.db.prepare(sql).all(this.workspaceId, caseId, caseVersion)
        : this.db.prepare(sql).all(this.workspaceId, caseId)
    ) as Array<Parameters<WorkspaceStore["hydrateProjectCaseOriginRow"]>[0]>
    return rows.map((row) => this.hydrateProjectCaseOriginRow(row))
  }

  countProjectsByCaseOrigin(
    caseId: string,
    caseVersion?: string,
    allowedProjectIds?: readonly string[],
  ): number {
    this.assertOpen()
    if (this.schemaUserVersion < 11) return 0
    if (allowedProjectIds !== undefined && allowedProjectIds.length === 0) {
      return 0
    }
    const clauses = ["workspace_id = ?", "case_id = ?"]
    const params: Array<string | number> = [this.workspaceId, caseId]
    if (caseVersion) {
      clauses.push("case_version = ?")
      params.push(caseVersion)
    }
    if (allowedProjectIds && allowedProjectIds.length > 0) {
      const ph = allowedProjectIds.map(() => "?").join(", ")
      clauses.push(`project_id IN (${ph})`)
      params.push(...allowedProjectIds)
    }
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM project_case_origins WHERE ${clauses.join(" AND ")}`,
      )
      .get(...params) as { cnt?: number } | undefined
    return row?.cnt ?? 0
  }

  upsertProjectCaseOrigin(
    input: UpsertProjectCaseOriginInput,
  ): ProjectCaseOrigin {
    this.assertOpen()
    if (this.schemaUserVersion < 11) {
      throw new CoreStoreError(
        "UNSUPPORTED_OPERATION",
        "project_case_origins requires workspace schema version >= 11.",
      )
    }
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const caseId = assertSafeSegment(input.caseId, "caseId")
    const caseVersion = assertSafeSegment(input.caseVersion, "caseVersion")
    const creationRequestKey = assertSafeSegment(
      input.creationRequestKey,
      "creationRequestKey",
    )

    const sanitizedError = input.lastError
      ? {
          code: sanitizePublicMessage(input.lastError.code, "INTERNAL_ERROR"),
          message: sanitizePublicMessage(
            input.lastError.message,
            "Case project setup failed.",
          ),
        }
      : null

    const now = this.nowFn()
    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const projRow = this.db
        .prepare("SELECT project_id FROM projects WHERE project_id = ?")
        .get(projectId) as { project_id: string } | undefined
      if (!projRow) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Project "${projectId}" does not exist in workspace "${this.workspaceId}".`,
          { details: { workspaceId: this.workspaceId, projectId } },
        )
      }

      const keyConflict = this.db
        .prepare(
          `SELECT project_id FROM project_case_origins
           WHERE workspace_id = ? AND creation_request_key = ?`,
        )
        .get(this.workspaceId, creationRequestKey) as
        | { project_id: string }
        | undefined
      if (keyConflict && keyConflict.project_id !== projectId) {
        throw new CoreStoreError(
          "IDEMPOTENCY_CONFLICT",
          `creationRequestKey "${creationRequestKey}" is already bound to project "${keyConflict.project_id}".`,
          {
            details: {
              creationRequestKey,
              existingProjectId: keyConflict.project_id,
              requestedProjectId: projectId,
            },
          },
        )
      }

      const existing = this.db
        .prepare(
          "SELECT created_at FROM project_case_origins WHERE workspace_id = ? AND project_id = ?",
        )
        .get(this.workspaceId, projectId) as { created_at: string } | undefined
      const createdAt = existing?.created_at ?? now

      const segMapJson = JSON.stringify(input.segmentNumberMap ?? {})

      this.db
        .prepare(
          `INSERT INTO project_case_origins (
            project_id, workspace_id, case_id, case_version, manifest_sha256,
            creation_request_key, setup_status,
            ct_import_idempotency_key, seg_import_idempotency_key, scene_init_idempotency_key,
            study_artifact_id, study_revision,
            volume_artifact_id, volume_revision,
            segmentation_artifact_id, segmentation_revision,
            scene_artifact_id, scene_revision,
            segment_number_map_json, last_error_code, last_error_message,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(project_id) DO UPDATE SET
            case_id = excluded.case_id,
            case_version = excluded.case_version,
            manifest_sha256 = excluded.manifest_sha256,
            creation_request_key = excluded.creation_request_key,
            setup_status = excluded.setup_status,
            ct_import_idempotency_key = excluded.ct_import_idempotency_key,
            seg_import_idempotency_key = excluded.seg_import_idempotency_key,
            scene_init_idempotency_key = excluded.scene_init_idempotency_key,
            study_artifact_id = excluded.study_artifact_id,
            study_revision = excluded.study_revision,
            volume_artifact_id = excluded.volume_artifact_id,
            volume_revision = excluded.volume_revision,
            segmentation_artifact_id = excluded.segmentation_artifact_id,
            segmentation_revision = excluded.segmentation_revision,
            scene_artifact_id = excluded.scene_artifact_id,
            scene_revision = excluded.scene_revision,
            segment_number_map_json = excluded.segment_number_map_json,
            last_error_code = excluded.last_error_code,
            last_error_message = excluded.last_error_message,
            updated_at = excluded.updated_at`,
        )
        .run(
          projectId,
          this.workspaceId,
          caseId,
          caseVersion,
          input.manifestSha256,
          creationRequestKey,
          input.setupStatus,
          input.ctImportIdempotencyKey ?? null,
          input.segImportIdempotencyKey ?? null,
          input.sceneInitIdempotencyKey ?? null,
          input.studyRef?.id ?? null,
          input.studyRef?.revision ?? null,
          input.volumeRef?.id ?? null,
          input.volumeRef?.revision ?? null,
          input.segmentationRef?.id ?? null,
          input.segmentationRef?.revision ?? null,
          input.sceneRef?.id ?? null,
          input.sceneRef?.revision ?? null,
          segMapJson,
          sanitizedError?.code ?? null,
          sanitizedError?.message ?? null,
          createdAt,
          now,
        )

      this.db
        .prepare("UPDATE projects SET updated_at = ? WHERE project_id = ?")
        .run(now, projectId)

      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to persist project case origin checkpoint.",
        { cause: err, details: { projectId } },
      )
    }

    return this.getProjectCaseOrigin(projectId)!
  }

  getJobByIdempotencyKey(params: {
    readonly projectId: string
    readonly actorId: string
    readonly operationName: string
    readonly idempotencyKey: string
  }): JobRecord | null {
    this.assertOpen()
    if (this.schemaUserVersion < 3) return null
    const row = this.db
      .prepare(
        `SELECT ${this.getJobSelectColumns()}
         FROM jobs
         WHERE workspace_id = ?
           AND project_id = ?
           AND actor_id = ?
           AND operation_name = ?
           AND idempotency_key = ?`,
      )
      .get(
        this.workspaceId,
        params.projectId,
        params.actorId,
        params.operationName,
        params.idempotencyKey,
      ) as RawJobRow | undefined
    return row ? this.hydrateJobRow(row) : null
  }

  private hydrateWorkspaceResumeRecordRow(row: {
    workspace_id: string
    actor_id: string
    project_id: string
    volume_artifact_id: string
    volume_revision: number
    segmentation_artifact_id: string | null
    segmentation_revision: number | null
    draft_id: string | null
    draft_head_revision: number | null
    active_module_id: string | null
    viewport_state_json: string | null
    linked_mesh_refs_json: string | null
    linked_measurement_refs_json: string | null
    updated_at: string
  }): WorkspaceResumeRecord {
    const segmentationRef: ArtifactRef | null =
      row.segmentation_artifact_id &&
      typeof row.segmentation_revision === "number" &&
      row.segmentation_revision >= 1
        ? {
            id: row.segmentation_artifact_id,
            revision: row.segmentation_revision,
          }
        : null

    let viewportState: SceneViewportState | null = null
    if (row.viewport_state_json) {
      try {
        const parsed = SceneViewportStateSchema.safeParse(
          JSON.parse(row.viewport_state_json),
        )
        viewportState = parsed.success ? parsed.data : null
      } catch {
        viewportState = null
      }
    }

    const parseRefArray = (raw: string | null): ArtifactRef[] => {
      if (!raw) return []
      try {
        const parsed = JSON.parse(raw) as unknown
        if (!Array.isArray(parsed)) return []
        const out: ArtifactRef[] = []
        for (const item of parsed) {
          const check = ArtifactRefSchema.safeParse(item)
          if (check.success) out.push(check.data)
        }
        return out
      } catch {
        return []
      }
    }

    let latestSegmentationRevision: number | null = null
    if (segmentationRef) {
      const artRow = this.db
        .prepare(
          `SELECT latest_revision FROM artifacts
           WHERE workspace_id = ? AND project_id = ? AND artifact_id = ?`,
        )
        .get(this.workspaceId, row.project_id, segmentationRef.id) as
        | { latest_revision: number }
        | undefined
      latestSegmentationRevision =
        artRow && artRow.latest_revision >= 1 ? artRow.latest_revision : null
    }
    const revisionStale = Boolean(
      segmentationRef &&
        latestSegmentationRevision !== null &&
        latestSegmentationRevision > segmentationRef.revision,
    )

    let draftStatus: ResumeDraftStatus | null = null
    if (row.draft_id) {
      const draftRow = this.db
        .prepare(
          `SELECT status FROM drafts
           WHERE workspace_id = ? AND project_id = ? AND draft_id = ?`,
        )
        .get(this.workspaceId, row.project_id, row.draft_id) as
        | { status: string }
        | undefined
      if (
        draftRow &&
        (draftRow.status === "open" ||
          draftRow.status === "submitted" ||
          draftRow.status === "closed")
      ) {
        draftStatus = draftRow.status
      } else {
        draftStatus = "missing"
      }
    }

    return WorkspaceResumeRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: row.workspace_id,
      actorId: row.actor_id,
      projectId: row.project_id,
      volumeRef: {
        id: row.volume_artifact_id,
        revision: row.volume_revision,
      },
      segmentationRef,
      draftId: row.draft_id,
      draftHeadRevision: row.draft_head_revision,
      draftStatus,
      activeModuleId: row.active_module_id,
      viewportState,
      linkedMeshRefs: parseRefArray(row.linked_mesh_refs_json),
      linkedMeasurementRefs: parseRefArray(row.linked_measurement_refs_json),
      latestSegmentationRevision,
      revisionStale,
      updatedAt: row.updated_at,
    })
  }

  private assertRevisionBelongsToProject(
    projectId: string,
    ref: ArtifactRef,
    expectedKind: ArtifactKind | readonly ArtifactKind[],
    label: string,
  ): void {
    const rev = this.getRevision(ref)
    if (!rev) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `${label} "${ref.id}@${ref.revision}" does not exist.`,
        { details: { projectId, artifactId: ref.id, revision: ref.revision } },
      )
    }
    if (rev.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `${label} "${ref.id}@${ref.revision}" does not belong to project "${projectId}".`,
        { details: { projectId, artifactId: ref.id, revision: ref.revision } },
      )
    }
    const allowedKinds = Array.isArray(expectedKind)
      ? expectedKind
      : [expectedKind]
    if (!allowedKinds.includes(rev.kind)) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        `${label} "${ref.id}@${ref.revision}" has kind "${rev.kind}", expected ${allowedKinds.join(" or ")}.`,
        { details: { projectId, artifactId: ref.id, kind: rev.kind } },
      )
    }
  }

  upsertWorkspaceResumeRecord(
    input: UpsertWorkspaceResumeRecordInput,
  ): WorkspaceResumeRecord {
    this.assertOpen()
    if (this.schemaUserVersion < 11) {
      throw new CoreStoreError(
        "UNSUPPORTED_OPERATION",
        "workspace_resume_records requires workspace schema version >= 11.",
      )
    }
    const actorId = assertSafeSegment(input.actorId, "actorId")
    const projectId = assertSafeSegment(input.projectId, "projectId")
    const volumeRef = ArtifactRefSchema.parse(input.volumeRef)
    const segmentationRef = input.segmentationRef
      ? ArtifactRefSchema.parse(input.segmentationRef)
      : null
    const draftId = input.draftId ? assertSafeSegment(input.draftId, "draftId") : null
    const activeModuleId = input.activeModuleId
      ? assertSafeSegment(input.activeModuleId, "activeModuleId")
      : null
    const viewportState = input.viewportState
      ? SceneViewportStateSchema.parse(input.viewportState)
      : null
    const linkedMeshRefs = (input.linkedMeshRefs ?? []).map((r) =>
      ArtifactRefSchema.parse(r),
    )
    const linkedMeasurementRefs = (input.linkedMeasurementRefs ?? []).map((r) =>
      ArtifactRefSchema.parse(r),
    )

    const now = this.nowFn()
    this.db.exec("BEGIN IMMEDIATE;")
    try {
      if (!this.getProject(projectId)) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Project "${projectId}" does not exist in workspace "${this.workspaceId}".`,
          { details: { workspaceId: this.workspaceId, projectId } },
        )
      }

      this.assertRevisionBelongsToProject(projectId, volumeRef, "volume", "volumeRef")
      if (segmentationRef) {
        this.assertRevisionBelongsToProject(
          projectId,
          segmentationRef,
          "segmentation",
          "segmentationRef",
        )
      }
      for (const meshRef of linkedMeshRefs) {
        this.assertRevisionBelongsToProject(
          projectId,
          meshRef,
          "mesh",
          "linkedMeshRef",
        )
      }
      for (const measRef of linkedMeasurementRefs) {
        this.assertRevisionBelongsToProject(
          projectId,
          measRef,
          ["measurement", "annotation", "geometry"],
          "linkedMeasurementRef",
        )
      }
      if (draftId) {
        const draftRow = this.db
          .prepare(
            "SELECT project_id FROM drafts WHERE workspace_id = ? AND draft_id = ?",
          )
          .get(this.workspaceId, draftId) as { project_id: string } | undefined
        if (draftRow && draftRow.project_id !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Draft "${draftId}" does not belong to project "${projectId}".`,
            { details: { projectId, draftId } },
          )
        }
      }

      this.db
        .prepare(
          `INSERT INTO workspace_resume_records (
            workspace_id, actor_id, project_id, volume_artifact_id, volume_revision,
            segmentation_artifact_id, segmentation_revision,
            draft_id, draft_head_revision, active_module_id,
            viewport_state_json, linked_mesh_refs_json, linked_measurement_refs_json,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(workspace_id, actor_id, project_id, volume_artifact_id) DO UPDATE SET
            volume_revision = excluded.volume_revision,
            segmentation_artifact_id = excluded.segmentation_artifact_id,
            segmentation_revision = excluded.segmentation_revision,
            draft_id = excluded.draft_id,
            draft_head_revision = excluded.draft_head_revision,
            active_module_id = excluded.active_module_id,
            viewport_state_json = excluded.viewport_state_json,
            linked_mesh_refs_json = excluded.linked_mesh_refs_json,
            linked_measurement_refs_json = excluded.linked_measurement_refs_json,
            updated_at = excluded.updated_at`,
        )
        .run(
          this.workspaceId,
          actorId,
          projectId,
          volumeRef.id,
          volumeRef.revision,
          segmentationRef?.id ?? null,
          segmentationRef?.revision ?? null,
          draftId,
          input.draftHeadRevision ?? null,
          activeModuleId,
          viewportState ? JSON.stringify(viewportState) : null,
          JSON.stringify(linkedMeshRefs),
          JSON.stringify(linkedMeasurementRefs),
          now,
        )
      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to persist workspace resume record.",
        { cause: err, details: { projectId, volumeId: volumeRef.id } },
      )
    }

    const savedRow = this.db
      .prepare(
        `SELECT ${WorkspaceStore.RESUME_RECORD_SELECT_COLS}
         FROM workspace_resume_records
         WHERE workspace_id = ? AND actor_id = ? AND project_id = ? AND volume_artifact_id = ?`,
      )
      .get(this.workspaceId, actorId, projectId, volumeRef.id) as Parameters<
      WorkspaceStore["hydrateWorkspaceResumeRecordRow"]
    >[0]

    return this.hydrateWorkspaceResumeRecordRow(savedRow)
  }

  listWorkspaceResumeRecords(
    options: ListWorkspaceResumeRecordsOptions,
  ): WorkspaceResumeRecord[] {
    this.assertOpen()
    if (this.schemaUserVersion < 11) return []
    const actorId = assertSafeSegment(options.actorId, "actorId")
    if (
      options.allowedProjectIds !== undefined &&
      options.allowedProjectIds.length === 0
    ) {
      return []
    }
    const limit = normalizePageLimit(options.limit ?? 50)
    const clauses = ["workspace_id = ?", "actor_id = ?"]
    const params: Array<string | number> = [this.workspaceId, actorId]

    if (options.allowedProjectIds && options.allowedProjectIds.length > 0) {
      const ph = options.allowedProjectIds.map(() => "?").join(", ")
      clauses.push(`project_id IN (${ph})`)
      params.push(...options.allowedProjectIds)
    }
    if (options.projectId) {
      const safeProjectId = assertSafeSegment(options.projectId, "projectId")
      clauses.push("project_id = ?")
      params.push(safeProjectId)
    }

    const rows = this.db
      .prepare(
        `SELECT ${WorkspaceStore.RESUME_RECORD_SELECT_COLS}
         FROM workspace_resume_records
         WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC, project_id ASC, volume_artifact_id ASC
         LIMIT ?`,
      )
      .all(...params, limit) as Array<
      Parameters<WorkspaceStore["hydrateWorkspaceResumeRecordRow"]>[0]
    >

    return rows.map((row) => this.hydrateWorkspaceResumeRecordRow(row))
  }

  // --- Workspace AI Model Configuration (Migration v12, Zero Local Path Columns) ---

  private defaultAiModelConfig(configKey: string): AiModelConfig {
    return AiModelConfigSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.workspaceId,
      configKey,
      defaultModelId: "liver_vessels",
      backend: "totalsegmentator",
      device: "auto",
      gpuConcurrencyLimit: 1,
      autoReconstruct3d: false,
      modelEndpoint: "",
      modelPresets: {},
      backendLabels: {},
      updatedBy: null,
      updatedAt: this.nowFn(),
    })
  }

  private hydrateAiModelConfigRow(row: RawAiModelConfigRow): AiModelConfig {
    const rawPresets = (() => {
      try {
        const parsed = JSON.parse(row.model_presets_json) as unknown
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {}
      } catch {
        return {}
      }
    })()
    const cleanPresets: Record<string, AiModelPreset> = {}
    for (const [mid, val] of Object.entries(rawPresets)) {
      const parsed = AiModelPresetSchema.safeParse(val)
      if (parsed.success) {
        cleanPresets[mid] = parsed.data
      }
    }

    const rawLabels = (() => {
      try {
        const parsed = JSON.parse(row.backend_labels_json) as unknown
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {}
      } catch {
        return {}
      }
    })()
    const cleanLabels: Record<string, string> = {}
    for (const [bid, val] of Object.entries(rawLabels)) {
      if (typeof val === "string") {
        const parsed = SafePublicTextSchema.max(80).safeParse(val)
        if (parsed.success) {
          cleanLabels[bid] = parsed.data
        }
      }
    }

    const safeEndpoint = SafeAiModelEndpointSchema.safeParse(row.model_endpoint)
      .success
      ? row.model_endpoint
      : ""

    const backendParsed = AiProviderBackendIdSchema.safeParse(row.backend)
    const deviceParsed = AiComputeDeviceSchema.safeParse(row.device)
    const clampedGpu = Math.max(
      1,
      Math.min(MAX_AI_GPU_CONCURRENCY, Math.trunc(row.gpu_concurrency_limit || 1)),
    )

    return AiModelConfigSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      workspaceId: row.workspace_id,
      configKey: row.config_key,
      defaultModelId: row.default_model_id,
      backend: backendParsed.success ? backendParsed.data : "totalsegmentator",
      device: deviceParsed.success ? deviceParsed.data : "auto",
      gpuConcurrencyLimit: clampedGpu,
      autoReconstruct3d: row.auto_reconstruct_3d === 1,
      modelEndpoint: safeEndpoint,
      modelPresets: cleanPresets,
      backendLabels: cleanLabels,
      updatedBy: row.updated_by,
      updatedAt: row.updated_at,
    })
  }

  getAiModelConfig(configKey: string = DEFAULT_AI_CONFIG_KEY): AiModelConfig {
    this.assertOpen()
    const safeKey = assertSafeSegment(configKey, "configKey")
    if (this.schemaUserVersion < 12) {
      return this.defaultAiModelConfig(safeKey)
    }
    const row = this.db
      .prepare(
        `SELECT workspace_id, config_key, default_model_id, backend, device,
                gpu_concurrency_limit, auto_reconstruct_3d, model_endpoint,
                model_presets_json, backend_labels_json, updated_by, updated_at
         FROM ai_model_configs
         WHERE workspace_id = ? AND config_key = ?`,
      )
      .get(this.workspaceId, safeKey) as RawAiModelConfigRow | undefined
    if (!row) {
      return this.defaultAiModelConfig(safeKey)
    }
    return this.hydrateAiModelConfigRow(row)
  }

  upsertAiModelConfig(input: UpsertAiModelConfigInput): AiModelConfig {
    this.assertOpen()
    if (this.schemaUserVersion < 12) {
      throw new CoreStoreError(
        "UNSUPPORTED_OPERATION",
        "ai_model_configs requires workspace schema version >= 12.",
      )
    }
    const safeKey = assertSafeSegment(
      input.configKey ?? DEFAULT_AI_CONFIG_KEY,
      "configKey",
    )
    const updatedBy =
      input.updatedBy !== undefined && input.updatedBy !== null
        ? assertSafeSegment(input.updatedBy, "updatedBy")
        : null
    const now = this.nowFn()
    let emittedEvent: WorkspaceEvent | null = null
    let committedConfig!: AiModelConfig

    this.db.exec("BEGIN IMMEDIATE;")
    try {
      const current = this.getAiModelConfig(safeKey)

      const defaultModelId =
        input.defaultModelId !== undefined
          ? assertSafeSegment(input.defaultModelId, "defaultModelId")
          : current.defaultModelId

      const backendParsed =
        input.backend !== undefined
          ? AiProviderBackendIdSchema.safeParse(input.backend)
          : { success: true as const, data: current.backend }
      if (!backendParsed.success) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Unsupported AI provider backend.",
          { details: { field: "backend" } },
        )
      }

      const deviceParsed =
        input.device !== undefined
          ? AiComputeDeviceSchema.safeParse(input.device)
          : { success: true as const, data: current.device }
      if (!deviceParsed.success) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "Unsupported AI compute device.",
          { details: { field: "device" } },
        )
      }

      const gpuConcurrencyLimit =
        input.gpuConcurrencyLimit !== undefined
          ? input.gpuConcurrencyLimit
          : current.gpuConcurrencyLimit
      if (
        !Number.isInteger(gpuConcurrencyLimit) ||
        gpuConcurrencyLimit < 1 ||
        gpuConcurrencyLimit > MAX_AI_GPU_CONCURRENCY
      ) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `gpuConcurrencyLimit must be an integer between 1 and ${MAX_AI_GPU_CONCURRENCY}.`,
          { details: { field: "gpuConcurrencyLimit" } },
        )
      }

      const autoReconstruct3d =
        input.autoReconstruct3d !== undefined
          ? Boolean(input.autoReconstruct3d)
          : current.autoReconstruct3d

      const rawEndpoint =
        input.modelEndpoint !== undefined
          ? input.modelEndpoint.trim()
          : current.modelEndpoint
      const endpointParsed = SafeAiModelEndpointSchema.safeParse(rawEndpoint)
      if (!endpointParsed.success) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          endpointParsed.error.issues[0]?.message ??
            "modelEndpoint must be empty or an http(s) URL without local filesystem paths.",
          { details: { field: "modelEndpoint" } },
        )
      }

      const nextPresets: Record<string, AiModelPreset> = { ...current.modelPresets }
      if (input.modelPresets !== undefined) {
        for (const [rawMid, rawPatch] of Object.entries(input.modelPresets)) {
          const mid = assertSafeSegment(rawMid, "modelPresets key")
          if (rawPatch === null) {
            delete nextPresets[mid]
            continue
          }
          const patchParsed = AiModelPresetPatchSchema.safeParse(rawPatch)
          if (!patchParsed.success) {
            throw new CoreStoreError(
              "INVALID_ARGUMENT",
              patchParsed.error.issues[0]?.message ??
                `Invalid model preset for "${mid}".`,
              { details: { field: `modelPresets.${mid}` } },
            )
          }
          const merged: AiModelPreset = { ...(nextPresets[mid] ?? {}) }
          if ("displayName" in patchParsed.data) {
            const val = patchParsed.data.displayName?.trim() ?? ""
            if (val) {
              const safeName = SafePublicTextSchema.max(80).safeParse(val)
              if (!safeName.success) {
                throw new CoreStoreError(
                  "INVALID_ARGUMENT",
                  safeName.error.issues[0]?.message ??
                    "Model displayName must not leak local filesystem paths.",
                  { details: { field: `modelPresets.${mid}.displayName` } },
                )
              }
              merged.displayName = safeName.data
            } else {
              delete merged.displayName
            }
          }
          if (typeof patchParsed.data.enabled === "boolean") {
            merged.enabled = patchParsed.data.enabled
          }
          if ("note" in patchParsed.data) {
            const val = patchParsed.data.note?.trim() ?? ""
            if (val) {
              const safeNote = SafePublicTextSchema.max(200).safeParse(val)
              if (!safeNote.success) {
                throw new CoreStoreError(
                  "INVALID_ARGUMENT",
                  safeNote.error.issues[0]?.message ??
                    "Model note must not leak local filesystem paths.",
                  { details: { field: `modelPresets.${mid}.note` } },
                )
              }
              merged.note = safeNote.data
            } else {
              delete merged.note
            }
          }
          nextPresets[mid] = merged
        }
      }

      const nextBackendLabels: Record<string, string> = {
        ...current.backendLabels,
      }
      if (input.backendLabels !== undefined) {
        for (const [rawBid, rawLabel] of Object.entries(input.backendLabels)) {
          const bid = assertSafeSegment(rawBid, "backendLabels key")
          if (rawLabel === null || rawLabel.trim().length === 0) {
            delete nextBackendLabels[bid]
            continue
          }
          const trimmed = rawLabel.trim()
          const safeLabel = SafePublicTextSchema.max(80).safeParse(trimmed)
          if (!safeLabel.success) {
            throw new CoreStoreError(
              "INVALID_ARGUMENT",
              safeLabel.error.issues[0]?.message ??
                "Backend label must not leak local filesystem paths.",
              { details: { field: `backendLabels.${bid}` } },
            )
          }
          nextBackendLabels[bid] = safeLabel.data
        }
      }

      this.db
        .prepare(
          `INSERT INTO ai_model_configs (
            workspace_id, config_key, default_model_id, backend, device,
            gpu_concurrency_limit, auto_reconstruct_3d, model_endpoint,
            model_presets_json, backend_labels_json, updated_by, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(workspace_id, config_key) DO UPDATE SET
            default_model_id = excluded.default_model_id,
            backend = excluded.backend,
            device = excluded.device,
            gpu_concurrency_limit = excluded.gpu_concurrency_limit,
            auto_reconstruct_3d = excluded.auto_reconstruct_3d,
            model_endpoint = excluded.model_endpoint,
            model_presets_json = excluded.model_presets_json,
            backend_labels_json = excluded.backend_labels_json,
            updated_by = excluded.updated_by,
            updated_at = excluded.updated_at`,
        )
        .run(
          this.workspaceId,
          safeKey,
          defaultModelId,
          backendParsed.data,
          deviceParsed.data,
          gpuConcurrencyLimit,
          autoReconstruct3d ? 1 : 0,
          endpointParsed.data,
          JSON.stringify(nextPresets),
          JSON.stringify(nextBackendLabels),
          updatedBy,
          now,
        )

      emittedEvent = this.insertEventRowInTx({
        projectId: null,
        eventType: "ai.modelConfig.updated",
        operationId: "ai.configureModels",
        actorId: updatedBy ?? "system",
        payload: {
          configKey: safeKey,
          defaultModelId,
          backend: backendParsed.data,
          device: deviceParsed.data,
          gpuConcurrencyLimit,
          autoReconstruct3d,
        },
        createdAt: now,
      })

      committedConfig = this.getAiModelConfig(safeKey)
      this.db.exec("COMMIT;")
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;")
      } catch {
        // ignore
      }
      if (err instanceof CoreStoreError) {
        throw err
      }
      throw new CoreStoreError(
        "INTERNAL_ERROR",
        "Failed to persist workspace AI model configuration.",
        { cause: err, details: { configKey: safeKey } },
      )
    }

    if (emittedEvent) {
      this.emitEventToListeners(emittedEvent)
    }

    return committedConfig
  }
}
