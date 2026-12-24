import { z } from "zod"
import { Sha256HexSchema } from "./dicom-decode.js"
import { EXPORT_NON_CLINICAL_NOTICE } from "./export.js"
import { AssetRefSchema, SCHEMA_VERSION } from "./spatial.js"
import {
  SafeIdSchema,
  SafePublicTextSchema,
  SafeRelativeRefSchema,
} from "./store.js"

// --- MS-56 / BACKUP-01: Full Workspace Consistent Backup & Empty-Target Restore Contracts ---

export const WORKSPACE_BACKUP_FORMAT_ID = "msbackup-pax-tar-v1" as const
export const WORKSPACE_BACKUP_FORMAT_VERSION = "1.0.0" as const
export const WORKSPACE_BACKUP_MEDIA_TYPE = "application/x-msbackup+tar" as const
export const WORKSPACE_BACKUP_FILE_EXTENSION = ".msbackup.tar" as const
export const WORKSPACE_BACKUP_MANIFEST_PATH = "backup-manifest.json" as const
export const WORKSPACE_BACKUP_SQLITE_PATH = "core.sqlite" as const
export const WORKSPACE_BACKUP_MIN_COMPATIBLE_SCHEMA_VERSION = 1 as const
export const WORKSPACE_BACKUP_MAX_COMPATIBLE_SCHEMA_VERSION = 11 as const
export const WORKSPACE_BACKUP_NON_CLINICAL_NOTICE = EXPORT_NON_CLINICAL_NOTICE

export const WorkspaceBackupAssetEntrySchema = z.looseObject({
  assetId: SafeIdSchema,
  sourceAssetIds: z.array(SafeIdSchema).min(1).optional(),
  sha256: Sha256HexSchema,
  byteLength: z.number().int().nonnegative(),
  mediaType: z.string().min(1),
  archivePath: SafeRelativeRefSchema,
})
export type WorkspaceBackupAssetEntry = z.infer<
  typeof WorkspaceBackupAssetEntrySchema
>

export const WorkspaceBackupInventorySummarySchema = z.looseObject({
  projects: z.number().int().nonnegative(),
  projectImports: z.number().int().nonnegative(),
  artifacts: z.number().int().nonnegative(),
  revisions: z.number().int().nonnegative(),
  assets: z.number().int().nonnegative(),
  totalAssetBytes: z.number().int().nonnegative(),
  approvedHeads: z.number().int().nonnegative(),
  scenes: z.number().int().nonnegative(),
  drafts: z.number().int().nonnegative(),
  reviewRequests: z.number().int().nonnegative(),
  reviewEvents: z.number().int().nonnegative(),
  comments: z.number().int().nonnegative(),
  commentReplies: z.number().int().nonnegative(),
  commentGrants: z.number().int().nonnegative(),
  researchRuns: z.number().int().nonnegative(),
  archivedRuns: z.number().int().nonnegative(),
  execAuthorizations: z.number().int().nonnegative(),
  execReceipts: z.number().int().nonnegative(),
  operations: z.number().int().nonnegative(),
  events: z.number().int().nonnegative(),
  totalJobs: z.number().int().nonnegative(),
  activeJobsAtBackupTime: z.number().int().nonnegative(),
  latestWorkspaceEventSeq: z.number().int().nonnegative(),
})
export type WorkspaceBackupInventorySummary = z.infer<
  typeof WorkspaceBackupInventorySummarySchema
>

export const WorkspaceBackupExcludedTransientStateSchema = z.looseObject({
  stagingExcluded: z.literal(true),
  derivedCacheExcluded: z.literal(true),
  serviceLocksExcluded: z.literal(true),
  hostLeasesAndCredentialsExcluded: z.literal(true),
})
export type WorkspaceBackupExcludedTransientState = z.infer<
  typeof WorkspaceBackupExcludedTransientStateSchema
>

export const WorkspaceBackupManifestBodySchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  format: z.literal(WORKSPACE_BACKUP_FORMAT_ID),
  formatVersion: z.string().min(1),
  backupId: SafeIdSchema,
  createdAt: z.iso.datetime(),
  createdBy: SafeIdSchema,
  workspaceId: SafeIdSchema,
  sqliteSchemaVersion: z.number().int().min(1),
  minCompatibleSchemaVersion: z.number().int().min(1),
  sqliteSnapshotPath: z.literal(WORKSPACE_BACKUP_SQLITE_PATH),
  sqliteSnapshotSha256: Sha256HexSchema,
  sqliteSnapshotBytes: z.number().int().min(1),
  assetCount: z.number().int().nonnegative(),
  totalAssetBytes: z.number().int().nonnegative(),
  assets: z.array(WorkspaceBackupAssetEntrySchema),
  inventorySummary: WorkspaceBackupInventorySummarySchema,
  excludedTransientState: WorkspaceBackupExcludedTransientStateSchema,
  nonClinicalNotice: SafePublicTextSchema,
})
export type WorkspaceBackupManifestBody = z.infer<
  typeof WorkspaceBackupManifestBodySchema
>

export const WorkspaceBackupManifestSchema =
  WorkspaceBackupManifestBodySchema.extend({
    manifestDigestSha256: Sha256HexSchema,
  })
export type WorkspaceBackupManifest = z.infer<
  typeof WorkspaceBackupManifestSchema
>

// --- Offline Workspace Backup Verifier Report Contracts ---

export const WorkspaceBackupVerifyIssueCodeSchema = z.enum([
  "INVALID_CONTAINER",
  "UNSAFE_ARCHIVE_PATH",
  "DUPLICATE_ARCHIVE_PATH",
  "MISSING_MANIFEST",
  "INVALID_MANIFEST_JSON",
  "INVALID_MANIFEST_SCHEMA",
  "UNSUPPORTED_SCHEMA_VERSION",
  "UNSUPPORTED_SQLITE_SCHEMA_VERSION",
  "MANIFEST_DIGEST_MISMATCH",
  "MISSING_SQLITE_SNAPSHOT",
  "SQLITE_SNAPSHOT_SHA256_MISMATCH",
  "SQLITE_SNAPSHOT_SIZE_MISMATCH",
  "MISSING_ARCHIVE_ASSET",
  "UNEXPECTED_ARCHIVE_ENTRY",
  "ASSET_SHA256_MISMATCH",
  "ASSET_SIZE_MISMATCH",
  "ASSET_COUNT_MISMATCH",
  "LOCAL_PATH_LEAKED",
  "BACKUP_LIMIT_EXCEEDED",
])
export type WorkspaceBackupVerifyIssueCode = z.infer<
  typeof WorkspaceBackupVerifyIssueCodeSchema
>

export const WorkspaceBackupVerifyIssueSchema = z.looseObject({
  code: WorkspaceBackupVerifyIssueCodeSchema,
  severity: z.enum(["error", "warning"]),
  path: SafePublicTextSchema.optional(),
  assetId: SafeIdSchema.optional(),
  message: SafePublicTextSchema,
})
export type WorkspaceBackupVerifyIssue = z.infer<
  typeof WorkspaceBackupVerifyIssueSchema
>

export const WorkspaceBackupVerifyReportSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  ok: z.boolean(),
  format: z.literal(WORKSPACE_BACKUP_FORMAT_ID),
  formatVersion: z.string().nullable(),
  backupId: SafeIdSchema.nullable(),
  workspaceId: SafeIdSchema.nullable(),
  createdAt: z.iso.datetime().nullable(),
  sqliteSchemaVersion: z.number().int().min(1).nullable(),
  minCompatibleSchemaVersion: z.number().int().min(1).nullable(),
  sqliteSnapshotSha256: Sha256HexSchema.nullable(),
  sqliteSnapshotBytes: z.number().int().nonnegative().nullable(),
  manifestDigestSha256: Sha256HexSchema.nullable(),
  archiveSha256: Sha256HexSchema,
  archiveByteLength: z.number().int().nonnegative(),
  tarEntryCount: z.number().int().nonnegative(),
  verifiedAssetCount: z.number().int().nonnegative(),
  inventorySummary: WorkspaceBackupInventorySummarySchema.nullable(),
  issues: z.array(WorkspaceBackupVerifyIssueSchema),
  verifiedAt: z.iso.datetime(),
})
export type WorkspaceBackupVerifyReport = z.infer<
  typeof WorkspaceBackupVerifyReportSchema
>

// --- Operation Contracts: `workspace.backup`, `workspace.inspectBackup`, `workspace.restore` ---

export const WorkspaceBackupInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  backupId: SafeIdSchema.optional().describe(
    "Optional explicit workspace backup identifier.",
  ),
  maxOutputBytes: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Optional maximum archive byte budget for pre-flight and streaming checks."),
})
export type WorkspaceBackupInput = z.infer<typeof WorkspaceBackupInputSchema>

export const WorkspaceBackupOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  backupId: SafeIdSchema,
  format: z.literal(WORKSPACE_BACKUP_FORMAT_ID),
  formatVersion: z.string().min(1),
  sqliteSchemaVersion: z.number().int().min(1),
  minCompatibleSchemaVersion: z.number().int().min(1),
  nonClinicalNotice: SafePublicTextSchema,
  packageFileName: z.string().min(1),
  packageAsset: AssetRefSchema,
  manifestFileName: z.string().min(1),
  manifestAsset: AssetRefSchema,
  sqliteSnapshotSha256: Sha256HexSchema,
  sqliteSnapshotBytes: z.number().int().min(1),
  manifestDigestSha256: Sha256HexSchema,
  inventorySummary: WorkspaceBackupInventorySummarySchema,
  excludedTransientState: WorkspaceBackupExcludedTransientStateSchema,
  createdAt: z.iso.datetime(),
})
export type WorkspaceBackupOutput = z.infer<typeof WorkspaceBackupOutputSchema>

export const WorkspaceBackupRecordSchema = WorkspaceBackupOutputSchema.extend({
  actorId: SafeIdSchema,
  manifest: WorkspaceBackupManifestSchema,
})
export type WorkspaceBackupRecord = z.infer<typeof WorkspaceBackupRecordSchema>

export const WorkspaceInspectBackupInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  backupId: SafeIdSchema.describe("Workspace backup identifier to inspect."),
})
export type WorkspaceInspectBackupInput = z.infer<
  typeof WorkspaceInspectBackupInputSchema
>

export const WorkspaceInspectBackupOutputSchema = WorkspaceBackupRecordSchema
export type WorkspaceInspectBackupOutput = z.infer<
  typeof WorkspaceInspectBackupOutputSchema
>

export const WorkspaceRestoreSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("backupPath"),
    backupPath: z
      .string()
      .min(1)
      .describe("Local .msbackup.tar path within authorized admin roots."),
  }),
  z.object({
    kind: z.literal("stagedBackup"),
    stagedBackupId: SafeIdSchema,
    archiveSha256: Sha256HexSchema,
  }),
])
export type WorkspaceRestoreSource = z.infer<
  typeof WorkspaceRestoreSourceSchema
>

export const WorkspaceRestoreInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  workspaceId: SafeIdSchema.optional().describe(
    "Expected workspaceId inside the backup archive (required unless caller holds global '*' workspace restore authority).",
  ),
  source: WorkspaceRestoreSourceSchema.describe(
    "Source .msbackup.tar archive to verify and restore.",
  ),
  targetWorkspaceDir: z
    .string()
    .min(1)
    .describe("Strictly empty or non-existent target workspace directory."),
  sourceWorkspaceDir: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional source workspace directory checked for quiescence (no active writer lock).",
    ),
  sourceQuiesced: z
    .boolean()
    .optional()
    .describe(
      "Explicit source quiescence attestation; passing false fails closed with SOURCE_WORKSPACE_NOT_QUIESCED.",
    ),
  maxRestoreBytes: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Optional maximum backup archive byte size limit."),
  maxRestoreEntries: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Optional maximum TAR entry count limit."),
})
export type WorkspaceRestoreInput = z.infer<typeof WorkspaceRestoreInputSchema>

export const WorkspaceRestoreOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  backupId: SafeIdSchema,
  format: z.literal(WORKSPACE_BACKUP_FORMAT_ID),
  formatVersion: z.string().min(1),
  sqliteSchemaVersion: z.number().int().min(1),
  manifestDigestSha256: Sha256HexSchema,
  archiveSha256: Sha256HexSchema,
  archiveByteLength: z.number().int().nonnegative(),
  sqliteSnapshotSha256: Sha256HexSchema,
  sqliteSnapshotBytes: z.number().int().min(1),
  restoredAssetCount: z.number().int().nonnegative(),
  restoredAssetBytes: z.number().int().nonnegative(),
  inventorySummary: WorkspaceBackupInventorySummarySchema,
  postRestoreInventory: WorkspaceBackupInventorySummarySchema,
  reconciledJobIds: z.array(SafeIdSchema),
  reconciledExecutionIds: z.array(SafeIdSchema),
  activeHostLeasesInherited: z.literal(0),
  reauthRequired: z.literal(true),
  verifyOk: z.boolean(),
  restoredAt: z.iso.datetime(),
})
export type WorkspaceRestoreOutput = z.infer<
  typeof WorkspaceRestoreOutputSchema
>
