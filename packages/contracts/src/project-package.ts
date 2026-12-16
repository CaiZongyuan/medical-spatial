import { z } from "zod"
import { Sha256HexSchema } from "./dicom-decode.js"
import { EXPORT_NON_CLINICAL_NOTICE } from "./export.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  SCHEMA_VERSION,
  SpatialReferenceSchema,
} from "./spatial.js"
import {
  ArtifactKindSchema,
  ProvenanceSchema,
  SafeIdSchema,
  SafePublicTextSchema,
  SafeRelativeRefSchema,
} from "./store.js"

// --- MS-54 / PROJ-02.a: Portable Self-Contained Project Package Contracts ---

export const PROJECT_PACKAGE_FORMAT_ID = "msproj-pax-tar-v1" as const
export const PROJECT_PACKAGE_FORMAT_VERSION = "1.0.0" as const
export const PROJECT_PACKAGE_MEDIA_TYPE = "application/x-msproj+tar" as const
export const PROJECT_PACKAGE_FILE_EXTENSION = ".msproj.tar" as const
export const PROJECT_PACKAGE_MANIFEST_PATH = "manifest.json" as const
export const PROJECT_PACKAGE_NON_CLINICAL_NOTICE = EXPORT_NON_CLINICAL_NOTICE

const PKG_REF_RE = /^pkg:[a-z0-9-]+:[A-Za-z0-9._-]+$/

export const PackageRefSchema = z
  .string()
  .min(5)
  .max(256)
  .refine((value) => PKG_REF_RE.test(value), {
    message:
      'Package reference must match "pkg:<kind>:<id>" (e.g. pkg:revision:000001).',
  })
export type PackageRef = z.infer<typeof PackageRefSchema>

export const ProjectPackageLicenseProvenanceSchema = z.looseObject({
  subjectPkgRef: PackageRefSchema,
  subjectKind: ArtifactKindSchema,
  sourceArtifactId: SafeIdSchema,
  sourceRevision: z.number().int().min(1),
  license: SafePublicTextSchema.optional(),
  licenseUrl: SafePublicTextSchema.optional(),
  attribution: SafePublicTextSchema.optional(),
  sourceCollection: SafePublicTextSchema.optional(),
  sourceDataset: SafePublicTextSchema.optional(),
  modality: SafePublicTextSchema.optional(),
  studyInstanceUid: z.string().min(1).optional(),
  seriesInstanceUid: z.string().min(1).optional(),
  frameOfReferenceUid: z.string().min(1).optional(),
  sourceFormat: SafePublicTextSchema.optional(),
  operationId: SafeIdSchema,
  operationVersion: z.string().min(1),
  engineVersion: z.string().min(1),
  actorId: SafeIdSchema,
  createdAt: z.iso.datetime(),
})
export type ProjectPackageLicenseProvenance = z.infer<
  typeof ProjectPackageLicenseProvenanceSchema
>

export const ProjectPackageAssetEntrySchema = z.looseObject({
  pkgRef: PackageRefSchema,
  sha256: Sha256HexSchema,
  byteLength: z.number().int().nonnegative(),
  mediaType: z.string().min(1),
  archivePath: SafeRelativeRefSchema,
  sourceAssetIds: z.array(SafeIdSchema).min(1),
  referencedBy: z.array(PackageRefSchema).min(1),
})
export type ProjectPackageAssetEntry = z.infer<
  typeof ProjectPackageAssetEntrySchema
>

export const ProjectPackageArtifactEntrySchema = z.looseObject({
  pkgRef: PackageRefSchema,
  sourceArtifactId: SafeIdSchema,
  kind: ArtifactKindSchema,
  name: SafePublicTextSchema,
  latestRevisionPkgRef: PackageRefSchema,
  approvedRevisionPkgRef: PackageRefSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})
export type ProjectPackageArtifactEntry = z.infer<
  typeof ProjectPackageArtifactEntrySchema
>

export const ProjectPackageRevisionSourceEdgeSchema = z.looseObject({
  targetPkgRef: PackageRefSchema,
  relation: z.string().min(1),
  sourceArtifactId: SafeIdSchema,
  sourceRevision: z.number().int().min(1),
})
export type ProjectPackageRevisionSourceEdge = z.infer<
  typeof ProjectPackageRevisionSourceEdgeSchema
>

export const ProjectPackageRevisionAssetBindingSchema = z.looseObject({
  role: z.string().min(1),
  assetPkgRef: PackageRefSchema,
  sha256: Sha256HexSchema,
  mediaType: z.string().min(1),
  byteLength: z.number().int().nonnegative(),
  sourceAssetId: SafeIdSchema,
})
export type ProjectPackageRevisionAssetBinding = z.infer<
  typeof ProjectPackageRevisionAssetBindingSchema
>

export const ProjectPackageRevisionEntrySchema = z.looseObject({
  pkgRef: PackageRefSchema,
  artifactPkgRef: PackageRefSchema,
  sourceArtifactId: SafeIdSchema,
  sourceRevision: z.number().int().min(1),
  kind: ArtifactKindSchema,
  name: SafePublicTextSchema,
  parentRevisionPkgRef: PackageRefSchema.nullable(),
  restoredFromPkgRef: PackageRefSchema.nullable(),
  sourceEdges: z.array(ProjectPackageRevisionSourceEdgeSchema),
  assetBindings: z.array(ProjectPackageRevisionAssetBindingSchema),
  spatial: SpatialReferenceSchema.optional(),
  provenance: ProvenanceSchema,
  payload: z.record(z.string(), z.unknown()),
  contentSha256: Sha256HexSchema,
  createdAt: z.iso.datetime(),
})
export type ProjectPackageRevisionEntry = z.infer<
  typeof ProjectPackageRevisionEntrySchema
>

export const ProjectPackageDraftEntrySchema = z.looseObject({
  pkgRef: PackageRefSchema,
  sourceDraftId: SafeIdSchema,
  artifactPkgRef: PackageRefSchema,
  baseRevisionPkgRef: PackageRefSchema,
  baseApprovedRevisionPkgRef: PackageRefSchema.nullable(),
  headRevisionPkgRef: PackageRefSchema,
  authorId: SafeIdSchema,
  status: z.enum(["open", "submitted", "closed"]),
  adoptedFromReviewPkgRef: PackageRefSchema.nullable().optional(),
  adoptedFromCandidatePkgRef: PackageRefSchema.nullable().optional(),
  adoptedSegmentIds: z.array(SafeIdSchema).optional(),
  adoptionNote: SafePublicTextSchema.optional(),
  commentPkgRef: PackageRefSchema.nullable().optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})
export type ProjectPackageDraftEntry = z.infer<
  typeof ProjectPackageDraftEntrySchema
>

export const ProjectPackageValidationReportEntrySchema = z.looseObject({
  pkgRef: PackageRefSchema,
  sourceValidationId: SafeIdSchema,
  candidateRevisionPkgRef: PackageRefSchema.nullable(),
  report: z.record(z.string(), z.unknown()),
})
export type ProjectPackageValidationReportEntry = z.infer<
  typeof ProjectPackageValidationReportEntrySchema
>

export const ProjectPackageReviewRequestEntrySchema = z.looseObject({
  pkgRef: PackageRefSchema,
  sourceReviewId: SafeIdSchema,
  draftPkgRef: PackageRefSchema,
  artifactPkgRef: PackageRefSchema,
  baseRevisionPkgRef: PackageRefSchema,
  baseApprovedRevisionPkgRef: PackageRefSchema.nullable(),
  comparisonBaselinePkgRef: PackageRefSchema.nullable(),
  candidateRevisionPkgRef: PackageRefSchema,
  contentHash: Sha256HexSchema,
  validationReportPkgRef: PackageRefSchema.nullable(),
  sourceValidationId: SafeIdSchema,
  status: z.enum(["pending", "approved", "rejected"]),
  submittedBy: SafeIdSchema.optional(),
  decidedBy: SafeIdSchema.optional(),
  decidedAt: z.iso.datetime().optional(),
  decisionReason: SafePublicTextSchema.nullable().optional(),
  selfReviewed: z.boolean().optional(),
  reviewMode: z.enum(["single-researcher", "multi-reviewer"]).optional(),
  summary: z.record(z.string(), z.unknown()).optional(),
  perSegmentDiffs: z.array(z.record(z.string(), z.unknown())).optional(),
  note: SafePublicTextSchema.optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  readOnlySourceProvenance: z.literal(true),
})
export type ProjectPackageReviewRequestEntry = z.infer<
  typeof ProjectPackageReviewRequestEntrySchema
>

export const ProjectPackageReviewEventEntrySchema = z.looseObject({
  pkgRef: PackageRefSchema,
  sourceEventId: SafeIdSchema,
  reviewPkgRef: PackageRefSchema,
  actorId: SafeIdSchema,
  decision: z.enum(["submitted", "approved", "rejected"]),
  reason: SafePublicTextSchema.nullable(),
  validationReportPkgRef: PackageRefSchema.nullable(),
  sourceValidationId: SafeIdSchema.nullable(),
  createdAt: z.iso.datetime(),
})
export type ProjectPackageReviewEventEntry = z.infer<
  typeof ProjectPackageReviewEventEntrySchema
>

export const ProjectPackageApprovedHeadEntrySchema = z.looseObject({
  pkgRef: PackageRefSchema,
  artifactPkgRef: PackageRefSchema,
  approvedRevisionPkgRef: PackageRefSchema,
  reviewPkgRef: PackageRefSchema.nullable(),
  approvedBy: SafeIdSchema,
  approvedAt: z.iso.datetime(),
  sourceApprovedOnly: z.literal(true),
})
export type ProjectPackageApprovedHeadEntry = z.infer<
  typeof ProjectPackageApprovedHeadEntrySchema
>

export const ProjectPackageCommentEntrySchema = z.looseObject({
  pkgRef: PackageRefSchema,
  sourceCommentId: SafeIdSchema,
  volumeRevisionPkgRef: PackageRefSchema,
  targetRevisionPkgRef: PackageRefSchema.nullable(),
  segmentIds: z.array(SafeIdSchema),
  frameId: z.string().min(1),
  anchorKind: z.enum(["point", "sliceROI"]),
  anchor: z.record(z.string(), z.unknown()),
  observation: z.record(z.string(), z.unknown()).nullable(),
  observationImageAssetPkgRef: PackageRefSchema.nullable().optional(),
  message: SafePublicTextSchema,
  authorId: SafeIdSchema,
  intent: z.enum(["note", "ask", "edit"]),
  status: z.enum(["open", "resolved"]),
  resolvedBy: SafeIdSchema.nullable(),
  resolvedAt: z.iso.datetime().nullable(),
  resolutionNote: SafePublicTextSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})
export type ProjectPackageCommentEntry = z.infer<
  typeof ProjectPackageCommentEntrySchema
>

export const ProjectPackageCommentReplyEvidenceSchema = z.looseObject({
  kind: z.string().min(1),
  artifactRevisionPkgRef: PackageRefSchema.nullable().optional(),
  assetPkgRef: PackageRefSchema.nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})
export type ProjectPackageCommentReplyEvidence = z.infer<
  typeof ProjectPackageCommentReplyEvidenceSchema
>

export const ProjectPackageCommentReplyEntrySchema = z.looseObject({
  pkgRef: PackageRefSchema,
  sourceReplyId: SafeIdSchema,
  commentPkgRef: PackageRefSchema,
  authorId: SafeIdSchema,
  message: SafePublicTextSchema,
  observationIds: z.array(SafeIdSchema),
  evidenceRefs: z.array(ProjectPackageCommentReplyEvidenceSchema),
  candidateRevisionPkgRef: PackageRefSchema.nullable(),
  reviewPkgRef: PackageRefSchema.nullable(),
  noChangeNeeded: z.boolean(),
  createdAt: z.iso.datetime(),
})
export type ProjectPackageCommentReplyEntry = z.infer<
  typeof ProjectPackageCommentReplyEntrySchema
>

export const ProjectPackageArchivedRunEntrySchema = z.looseObject({
  pkgRef: PackageRefSchema,
  sourceRunId: SafeIdSchema,
  title: SafePublicTextSchema,
  question: SafePublicTextSchema.nullable(),
  initiatorActorId: SafeIdSchema,
  initiatorActorType: z.enum(["human", "agent", "service"]),
  archivedStatus: z.enum([
    "completed",
    "completed_no_changes",
    "partial_failure",
    "cancelled",
    "failed",
  ]),
  terminalReason: SafePublicTextSchema.nullable(),
  derivedFromRunPkgRef: PackageRefSchema.nullable(),
  commentPkgRef: PackageRefSchema.nullable(),
  archiveManifestRevisionPkgRefs: z.array(PackageRefSchema).min(1),
  latestArchiveManifestRevisionPkgRef: PackageRefSchema,
  linkedReviewPkgRefs: z.array(PackageRefSchema),
  scriptStaticOnly: z.literal(true),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
})
export type ProjectPackageArchivedRunEntry = z.infer<
  typeof ProjectPackageArchivedRunEntrySchema
>

export const ProjectPackageSnapshotBoundarySchema = z.looseObject({
  capturedAt: z.iso.datetime(),
  latestWorkspaceEventSeq: z.number().int().nonnegative(),
  artifactCount: z.number().int().nonnegative(),
  revisionCount: z.number().int().nonnegative(),
  assetCount: z.number().int().nonnegative(),
  totalAssetBytes: z.number().int().nonnegative(),
  draftCount: z.number().int().nonnegative(),
  reviewCount: z.number().int().nonnegative(),
  commentCount: z.number().int().nonnegative(),
  archivedRunCount: z.number().int().nonnegative(),
})
export type ProjectPackageSnapshotBoundary = z.infer<
  typeof ProjectPackageSnapshotBoundarySchema
>

export const ProjectPackageRedactionSummarySchema = z.looseObject({
  strippedActiveJobCount: z.number().int().nonnegative(),
  strippedUnarchivedRunCount: z.number().int().nonnegative(),
  strippedDeliveryGrantCount: z.number().int().nonnegative(),
  strippedSensitiveFieldCount: z.number().int().nonnegative(),
  strippedLocalPathCount: z.number().int().nonnegative(),
})
export type ProjectPackageRedactionSummary = z.infer<
  typeof ProjectPackageRedactionSummarySchema
>

export const ProjectImportProvenanceHopSchema = z.looseObject({
  hopIndex: z.number().int().nonnegative(),
  sourceWorkspaceId: SafeIdSchema,
  sourceProjectId: SafeIdSchema,
  sourceSnapshotId: SafeIdSchema,
  manifestDigestSha256: Sha256HexSchema,
  exportedAt: z.iso.datetime(),
  exportedBy: SafeIdSchema,
})
export type ProjectImportProvenanceHop = z.infer<
  typeof ProjectImportProvenanceHopSchema
>

export const ProjectPackageManifestBodySchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  format: z.literal(PROJECT_PACKAGE_FORMAT_ID),
  formatVersion: z.string().min(1),
  exportSnapshotId: SafeIdSchema,
  exportedAt: z.iso.datetime(),
  exportedBy: SafeIdSchema,
  sourceWorkspaceId: SafeIdSchema,
  sourceProjectId: SafeIdSchema,
  sourceProvenanceChain: z.array(ProjectImportProvenanceHopSchema).optional(),
  projectName: SafePublicTextSchema,
  projectCreatedAt: z.iso.datetime(),
  projectUpdatedAt: z.iso.datetime(),
  entrySceneRef: ArtifactRefSchema.nullable(),
  entryScenePkgRef: PackageRefSchema.nullable(),
  nonClinicalNotice: SafePublicTextSchema,
  snapshotBoundary: ProjectPackageSnapshotBoundarySchema,
  redactionSummary: ProjectPackageRedactionSummarySchema,
  licensesAndProvenance: z.array(ProjectPackageLicenseProvenanceSchema),
  artifacts: z.array(ProjectPackageArtifactEntrySchema),
  revisions: z.array(ProjectPackageRevisionEntrySchema),
  assets: z.array(ProjectPackageAssetEntrySchema),
  drafts: z.array(ProjectPackageDraftEntrySchema),
  validationReports: z.array(ProjectPackageValidationReportEntrySchema),
  sourceReviews: z.array(ProjectPackageReviewRequestEntrySchema),
  sourceReviewEvents: z.array(ProjectPackageReviewEventEntrySchema),
  sourceApprovedHeads: z.array(ProjectPackageApprovedHeadEntrySchema),
  comments: z.array(ProjectPackageCommentEntrySchema),
  commentReplies: z.array(ProjectPackageCommentReplyEntrySchema),
  archivedResearchRuns: z.array(ProjectPackageArchivedRunEntrySchema),
})
export type ProjectPackageManifestBody = z.infer<
  typeof ProjectPackageManifestBodySchema
>

export const ProjectPackageManifestSchema =
  ProjectPackageManifestBodySchema.extend({
    manifestDigestSha256: Sha256HexSchema,
  })
export type ProjectPackageManifest = z.infer<
  typeof ProjectPackageManifestSchema
>

// --- Operation Contracts: `project.export` & `project.inspectExport` ---

export const ProjectExportInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  exportId: SafeIdSchema.optional().describe(
    "Optional explicit project export snapshot identifier.",
  ),
  maxOutputBytes: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Optional maximum allowed output archive size in bytes; fails closed with INSUFFICIENT_EXPORT_CAPACITY if exceeded.",
    ),
})
export type ProjectExportInput = z.infer<typeof ProjectExportInputSchema>

export const ProjectExportOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  exportId: SafeIdSchema,
  exportSnapshotId: SafeIdSchema,
  format: z.literal(PROJECT_PACKAGE_FORMAT_ID),
  formatVersion: z.string().min(1),
  nonClinicalNotice: SafePublicTextSchema,
  entrySceneRef: ArtifactRefSchema.nullable(),
  entryScenePkgRef: PackageRefSchema.nullable(),
  packageFileName: SafeRelativeRefSchema,
  packageAsset: AssetRefSchema,
  manifestFileName: SafeRelativeRefSchema,
  manifestAsset: AssetRefSchema,
  manifestDigestSha256: Sha256HexSchema,
  snapshotBoundary: ProjectPackageSnapshotBoundarySchema,
  redactionSummary: ProjectPackageRedactionSummarySchema,
  exportedAt: z.iso.datetime(),
})
export type ProjectExportOutput = z.infer<typeof ProjectExportOutputSchema>

export const ProjectExportBundleRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  exportId: SafeIdSchema,
  exportSnapshotId: SafeIdSchema,
  format: z.literal(PROJECT_PACKAGE_FORMAT_ID),
  formatVersion: z.string().min(1),
  actorId: SafeIdSchema,
  nonClinicalNotice: SafePublicTextSchema,
  entrySceneRef: ArtifactRefSchema.nullable(),
  entryScenePkgRef: PackageRefSchema.nullable(),
  packageFileName: SafeRelativeRefSchema,
  packageAsset: AssetRefSchema,
  manifestFileName: SafeRelativeRefSchema,
  manifestAsset: AssetRefSchema,
  manifestDigestSha256: Sha256HexSchema,
  snapshotBoundary: ProjectPackageSnapshotBoundarySchema,
  redactionSummary: ProjectPackageRedactionSummarySchema,
  manifest: ProjectPackageManifestSchema,
  exportedAt: z.iso.datetime(),
})
export type ProjectExportBundleRecord = z.infer<
  typeof ProjectExportBundleRecordSchema
>

export const ProjectInspectExportInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  exportId: SafeIdSchema.describe(
    "Committed project export identifier to inspect.",
  ),
})
export type ProjectInspectExportInput = z.infer<
  typeof ProjectInspectExportInputSchema
>

export const ProjectInspectExportOutputSchema = ProjectExportBundleRecordSchema
export type ProjectInspectExportOutput = z.infer<
  typeof ProjectInspectExportOutputSchema
>

// --- Offline Bundle Verification Report Contracts ---

export const ProjectBundleVerifyIssueCodeSchema = z.enum([
  "INVALID_CONTAINER",
  "UNSAFE_ARCHIVE_PATH",
  "DUPLICATE_ARCHIVE_PATH",
  "MISSING_MANIFEST",
  "INVALID_MANIFEST_SCHEMA",
  "UNSUPPORTED_SCHEMA_VERSION",
  "MANIFEST_DIGEST_MISMATCH",
  "DUPLICATE_PKG_REF",
  "DANGLING_PKG_REF",
  "REVISION_GRAPH_CYCLE",
  "DUPLICATE_ASSET_SHA256",
  "MISSING_ARCHIVE_ASSET",
  "UNREFERENCED_ARCHIVE_ENTRY",
  "ASSET_SHA256_MISMATCH",
  "ASSET_BYTE_LENGTH_MISMATCH",
  "REDACTED_FIELD_LEAKED",
  "LOCAL_PATH_LEAKED",
  "INFLIGHT_JOB_LEAKED",
  "IMPORT_LIMIT_EXCEEDED",
  "INVALID_SPATIAL_GRID",
  "MISSING_REPLAY_DEPENDENCY",
])
export type ProjectBundleVerifyIssueCode = z.infer<
  typeof ProjectBundleVerifyIssueCodeSchema
>

export const ProjectBundleVerifyIssueSchema = z.looseObject({
  code: ProjectBundleVerifyIssueCodeSchema,
  severity: z.enum(["error", "warning"]),
  path: z.string().min(1).optional(),
  pkgRef: z.string().min(1).optional(),
  message: SafePublicTextSchema,
})
export type ProjectBundleVerifyIssue = z.infer<
  typeof ProjectBundleVerifyIssueSchema
>

export const ProjectBundleVerifyCountsSchema = z.looseObject({
  tarEntries: z.number().int().nonnegative(),
  artifacts: z.number().int().nonnegative(),
  revisions: z.number().int().nonnegative(),
  assets: z.number().int().nonnegative(),
  totalAssetBytes: z.number().int().nonnegative(),
  drafts: z.number().int().nonnegative(),
  sourceReviews: z.number().int().nonnegative(),
  sourceReviewEvents: z.number().int().nonnegative(),
  sourceApprovedHeads: z.number().int().nonnegative(),
  comments: z.number().int().nonnegative(),
  commentReplies: z.number().int().nonnegative(),
  archivedResearchRuns: z.number().int().nonnegative(),
  licensesAndProvenance: z.number().int().nonnegative(),
})
export type ProjectBundleVerifyCounts = z.infer<
  typeof ProjectBundleVerifyCountsSchema
>

export const ProjectBundleVerifyReportSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  ok: z.boolean(),
  format: z.string().min(1),
  formatVersion: z.string().min(1).nullable(),
  exportSnapshotId: SafeIdSchema.nullable(),
  sourceWorkspaceId: SafeIdSchema.nullable(),
  sourceProjectId: SafeIdSchema.nullable(),
  projectName: SafePublicTextSchema.nullable(),
  entrySceneRef: ArtifactRefSchema.nullable(),
  entryScenePkgRef: PackageRefSchema.nullable(),
  archiveSha256: Sha256HexSchema,
  archiveByteLength: z.number().int().nonnegative(),
  manifestDigestSha256: Sha256HexSchema.nullable(),
  counts: ProjectBundleVerifyCountsSchema,
  issues: z.array(ProjectBundleVerifyIssueSchema),
  verifiedAt: z.iso.datetime(),
})
export type ProjectBundleVerifyReport = z.infer<
  typeof ProjectBundleVerifyReportSchema
>

// --- MS-55 / PROJ-02.b: Offline Project Bundle Import & Provenance Contracts ---

export const ProjectImportDuplicateStrategySchema = z.enum([
  "prompt",
  "create_new_copy",
])
export type ProjectImportDuplicateStrategy = z.infer<
  typeof ProjectImportDuplicateStrategySchema
>

export const ProjectImportLocalApprovalStatusSchema = z.enum([
  "source_approved_local_pending",
  "local_approved",
  "unapproved_local_reference",
])
export type ProjectImportLocalApprovalStatus = z.infer<
  typeof ProjectImportLocalApprovalStatusSchema
>

export const ProjectImportSourceReferenceRevisionSchema = z.looseObject({
  pkgRef: PackageRefSchema,
  artifactPkgRef: PackageRefSchema,
  sourceArtifactId: SafeIdSchema,
  sourceRevision: z.number().int().min(1),
  localArtifactId: SafeIdSchema,
  localRevision: z.number().int().min(1),
  kind: ArtifactKindSchema,
  sourceApprovedOnly: z.literal(true),
  approvedBy: SafeIdSchema,
  approvedAt: z.iso.datetime(),
  sourceReviewPkgRef: PackageRefSchema.nullable(),
  localApprovedHead: ArtifactRefSchema.nullable(),
  localApprovalStatus: ProjectImportLocalApprovalStatusSchema,
  statusBadge: SafePublicTextSchema,
})
export type ProjectImportSourceReferenceRevision = z.infer<
  typeof ProjectImportSourceReferenceRevisionSchema
>

export const ProjectImportSourceReviewRecordSchema = z.looseObject({
  pkgRef: PackageRefSchema,
  sourceReviewId: SafeIdSchema,
  sourceArtifactId: SafeIdSchema,
  localArtifactId: SafeIdSchema,
  sourceCandidateRevision: z.number().int().min(1),
  localCandidateRef: ArtifactRefSchema,
  sourceBaseRef: ArtifactRefSchema,
  localBaseRef: ArtifactRefSchema,
  contentHash: Sha256HexSchema,
  status: z.enum(["pending", "approved", "rejected"]),
  submittedBy: SafeIdSchema.optional(),
  decidedBy: SafeIdSchema.optional(),
  decidedAt: z.iso.datetime().optional(),
  decisionReason: SafePublicTextSchema.nullable().optional(),
  note: SafePublicTextSchema.optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  readOnlySourceProvenance: z.literal(true),
})
export type ProjectImportSourceReviewRecord = z.infer<
  typeof ProjectImportSourceReviewRecordSchema
>

export const ProjectImportSourceReviewEventRecordSchema = z.looseObject({
  pkgRef: PackageRefSchema,
  sourceEventId: SafeIdSchema,
  sourceReviewPkgRef: PackageRefSchema,
  actorId: SafeIdSchema,
  decision: z.enum(["submitted", "approved", "rejected"]),
  reason: SafePublicTextSchema.nullable(),
  createdAt: z.iso.datetime(),
})
export type ProjectImportSourceReviewEventRecord = z.infer<
  typeof ProjectImportSourceReviewEventRecordSchema
>

export const ProjectImportProvenanceRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  projectName: SafePublicTextSchema,
  sourceWorkspaceId: SafeIdSchema,
  sourceProjectId: SafeIdSchema,
  sourceSnapshotId: SafeIdSchema,
  manifestDigestSha256: Sha256HexSchema,
  archiveSha256: Sha256HexSchema,
  format: z.literal(PROJECT_PACKAGE_FORMAT_ID),
  formatVersion: z.string().min(1),
  exportedAt: z.iso.datetime(),
  exportedBy: SafeIdSchema,
  importedAt: z.iso.datetime(),
  importedBy: SafeIdSchema,
  entrySceneRef: ArtifactRefSchema.nullable(),
  sourceProvenanceChain: z.array(ProjectImportProvenanceHopSchema),
  pkgRefToLocalId: z.record(z.string(), z.string()),
  sourceReferenceRevisions: z.array(ProjectImportSourceReferenceRevisionSchema),
  sourceReviews: z.array(ProjectImportSourceReviewRecordSchema),
  sourceReviewEvents: z.array(ProjectImportSourceReviewEventRecordSchema),
  licensesAndProvenance: z.array(ProjectPackageLicenseProvenanceSchema),
  nonClinicalNotice: SafePublicTextSchema,
  scriptStaticOnly: z.literal(true),
  scriptExecutions: z.literal(0),
})
export type ProjectImportProvenanceRecord = z.infer<
  typeof ProjectImportProvenanceRecordSchema
>

export const ProjectImportSourceSchema = z.discriminatedUnion("kind", [
  z.looseObject({
    kind: z.literal("stagedBundle"),
    stagedBundleId: SafeIdSchema.describe(
      "Identifier of a staged .msproj.tar bundle uploaded into workspace staging.",
    ),
    archiveSha256: Sha256HexSchema.optional().describe(
      "Optional expected SHA-256 of the staged .msproj.tar bundle.",
    ),
  }),
  z.looseObject({
    kind: z.literal("bundlePath"),
    bundlePath: z
      .string()
      .min(1)
      .describe(
        "Server-authorized path to a local .msproj.tar bundle within allowedImportRoots.",
      ),
  }),
  z.looseObject({
    kind: z.literal("bundleBase64"),
    bundleBase64: z
      .string()
      .min(1)
      .describe("Base64-encoded .msproj.tar archive bytes for JSON invocation."),
  }),
])
export type ProjectImportSource = z.infer<typeof ProjectImportSourceSchema>

export const ProjectImportInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  source: ProjectImportSourceSchema.describe(
    "Source .msproj.tar project bundle (staged upload, authorized local path, or base64 payload).",
  ),
  projectId: SafeIdSchema.optional().describe(
    "Optional explicit local projectId to allocate (must not collide with existing projects).",
  ),
  projectName: SafePublicTextSchema.max(256)
    .optional()
    .describe("Optional local project display name override."),
  duplicateStrategy: ProjectImportDuplicateStrategySchema.optional()
    .default("prompt")
    .describe(
      'Duplicate source snapshot handling: "prompt" (default, returns 409 DUPLICATE_IMPORT_SOURCE with action options) or "create_new_copy" (allocates fresh local IDs without modifying existing copy).',
    ),
  maxImportBytes: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Optional maximum allowed archive size in bytes."),
  maxImportEntries: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Optional maximum allowed archive entry count."),
})
export type ProjectImportInput = z.infer<typeof ProjectImportInputSchema>

export const ProjectImportCountsSchema = z.looseObject({
  artifacts: z.number().int().nonnegative(),
  revisions: z.number().int().nonnegative(),
  assets: z.number().int().nonnegative(),
  comments: z.number().int().nonnegative(),
  commentReplies: z.number().int().nonnegative(),
  archivedResearchRuns: z.number().int().nonnegative(),
  sourceReviews: z.number().int().nonnegative(),
  sourceApprovedHeads: z.number().int().nonnegative(),
})
export type ProjectImportCounts = z.infer<typeof ProjectImportCountsSchema>

export const ProjectImportOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  projectName: SafePublicTextSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  entrySceneRef: ArtifactRefSchema.nullable(),
  sourceWorkspaceId: SafeIdSchema,
  sourceProjectId: SafeIdSchema,
  sourceSnapshotId: SafeIdSchema,
  manifestDigestSha256: Sha256HexSchema,
  archiveSha256: Sha256HexSchema,
  exportedAt: z.iso.datetime(),
  importedAt: z.iso.datetime(),
  nameConflict: z.boolean(),
  conflictingProjectIds: z.array(SafeIdSchema),
  warnings: z.array(SafePublicTextSchema),
  counts: ProjectImportCountsSchema,
  pkgRefToLocalId: z.record(z.string(), z.string()),
  sourceReferenceRevisions: z.array(ProjectImportSourceReferenceRevisionSchema),
  sourceProvenanceChain: z.array(ProjectImportProvenanceHopSchema),
  scriptStaticOnly: z.literal(true),
  scriptExecutions: z.literal(0),
  nonClinicalNotice: SafePublicTextSchema,
})
export type ProjectImportOutput = z.infer<typeof ProjectImportOutputSchema>

export const ProjectInspectImportProvenanceInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
})
export type ProjectInspectImportProvenanceInput = z.infer<
  typeof ProjectInspectImportProvenanceInputSchema
>

export const ProjectInspectImportProvenanceOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  imported: z.boolean(),
  provenance: ProjectImportProvenanceRecordSchema.nullable(),
})
export type ProjectInspectImportProvenanceOutput = z.infer<
  typeof ProjectInspectImportProvenanceOutputSchema
>
