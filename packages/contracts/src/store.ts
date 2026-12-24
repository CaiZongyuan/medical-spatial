import { z } from "zod"
import { Sha256HexSchema } from "./dicom-decode.js"
import {
  containsLocalFilesystemPath,
  containsNestedLocalFilesystemPath,
} from "./paths.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  SpatialReferenceSchema,
  VolumeArrayDescriptorSchema,
} from "./spatial.js"

function assertNoLocalPath(value: string): boolean {
  return !containsLocalFilesystemPath(value)
}

function assertSafeIdentifier(value: string): boolean {
  return (
    value.length > 0 &&
    !containsLocalFilesystemPath(value) &&
    !value.includes("..") &&
    !value.includes("/") &&
    !value.includes("\\")
  )
}

export type Sha256Hex = z.infer<typeof Sha256HexSchema>

export const SafeIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(assertSafeIdentifier, {
    message: "Identifier must not contain local filesystem paths or separators.",
  })

export const SafePublicTextSchema = z
  .string()
  .min(1)
  .refine(assertNoLocalPath, {
    message: "Public text must not leak local filesystem paths.",
  })

export const SafeRelativeRefSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !containsLocalFilesystemPath(value) &&
      !value.includes("..") &&
      !value.startsWith("/") &&
      !value.startsWith("\\"),
    {
      message: "Relative reference must stay within workspace boundaries.",
    },
  )

export const ArtifactKindSchema = z.enum([
  "study",
  "volume",
  "segmentation",
  "mesh",
  "annotation",
  "geometry",
  "measurement",
  "registration",
  "scene",
  "research-run",
])

export type ArtifactKind = z.infer<typeof ArtifactKindSchema>

export const ProvenanceSchema = z.looseObject({
  operationId: SafeIdSchema,
  operationVersion: z.string().min(1),
  engineVersion: z.string().min(1),
  parametersHash: Sha256HexSchema,
  actorId: SafeIdSchema,
  createdAt: z.iso.datetime(),
})

export type Provenance = z.infer<typeof ProvenanceSchema>

export const RevisionAssetBindingSchema = z.looseObject({
  role: z.string().min(1),
  asset: AssetRefSchema,
})

export type RevisionAssetBinding = z.infer<typeof RevisionAssetBindingSchema>

export const VolumePayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("volume"),
  grid: RegularGridSchema,
  arrayDescriptor: VolumeArrayDescriptorSchema,
  rescaleSlope: z.number().finite().optional(),
  rescaleIntercept: z.number().finite().optional(),
  intensityUnit: z.string().min(1).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type VolumePayload = z.infer<typeof VolumePayloadSchema>

export const ProjectCaseSetupStatusSchema = z.enum([
  "creating_project",
  "importing_ct",
  "importing_seg",
  "initializing_scene",
  "ready",
  "failed",
])

export type ProjectCaseSetupStatus = z.infer<typeof ProjectCaseSetupStatusSchema>

export const ProjectCaseOriginErrorSchema = z
  .looseObject({
    code: SafePublicTextSchema,
    message: SafePublicTextSchema,
  })
  .refine((value) => !containsNestedLocalFilesystemPath(value), {
    message:
      "Project case origin error must not leak local filesystem paths.",
  })

export type ProjectCaseOriginError = z.infer<typeof ProjectCaseOriginErrorSchema>

export const ProjectCaseOriginSchema = z
  .looseObject({
    schemaVersion: z.literal(SCHEMA_VERSION),
    workspaceId: SafeIdSchema,
    projectId: SafeIdSchema,
    caseId: SafeIdSchema,
    caseVersion: SafeIdSchema,
    manifestSha256: Sha256HexSchema,
    creationRequestKey: SafeIdSchema,
    setupStatus: ProjectCaseSetupStatusSchema,
    ctImportIdempotencyKey: SafeIdSchema.nullable().default(null),
    segImportIdempotencyKey: SafeIdSchema.nullable().default(null),
    sceneInitIdempotencyKey: SafeIdSchema.nullable().default(null),
    studyRef: ArtifactRefSchema.nullable().default(null),
    volumeRef: ArtifactRefSchema.nullable().default(null),
    segmentationRef: ArtifactRefSchema.nullable().default(null),
    sceneRef: ArtifactRefSchema.nullable().default(null),
    segmentNumberMap: z.record(z.string(), SafeIdSchema).default({}),
    lastError: ProjectCaseOriginErrorSchema.nullable().default(null),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .refine((value) => !containsNestedLocalFilesystemPath(value), {
    message: "Project case origin must not leak local filesystem paths.",
  })

export type ProjectCaseOrigin = z.infer<typeof ProjectCaseOriginSchema>

export const ProjectRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  name: z.string().min(1),
  caseOrigin: ProjectCaseOriginSchema.nullable().optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})

export type ProjectRecord = z.infer<typeof ProjectRecordSchema>

export const ArtifactRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  id: SafeIdSchema,
  kind: ArtifactKindSchema,
  name: z.string().min(1),
  latestRevision: z.number().int().min(1),
  approvedRevision: z.number().int().min(1).nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})

export type ArtifactRecord = z.infer<typeof ArtifactRecordSchema>

export const RevisionRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  id: SafeIdSchema,
  revision: z.number().int().min(1),
  kind: ArtifactKindSchema,
  name: z.string().min(1),
  parentRevision: z.number().int().min(1).nullable(),
  restoredFrom: ArtifactRefSchema.nullable(),
  sources: z.array(ArtifactRefSchema),
  assets: z.array(AssetRefSchema),
  assetBindings: z.array(RevisionAssetBindingSchema),
  spatial: SpatialReferenceSchema.optional(),
  provenance: ProvenanceSchema,
  payload: z.record(z.string(), z.unknown()),
  contentSha256: Sha256HexSchema,
})

export type RevisionRecord = z.infer<typeof RevisionRecordSchema>

export const OperationReceiptStatusSchema = z.enum(["succeeded", "failed"])
export type OperationReceiptStatus = z.infer<typeof OperationReceiptStatusSchema>

export const OperationReceiptSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  operationId: SafeIdSchema,
  operationName: z.string().min(1),
  operationVersion: z.string().min(1),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  actorId: SafeIdSchema,
  idempotencyKey: z.string().min(1),
  inputHash: Sha256HexSchema,
  status: OperationReceiptStatusSchema,
  artifactRef: ArtifactRefSchema.nullable(),
  result: z.record(z.string(), z.unknown()).nullable(),
  error: z.record(z.string(), z.unknown()).nullable(),
  replayed: z.boolean().optional(),
  createdAt: z.iso.datetime(),
  completedAt: z.iso.datetime(),
})

export type OperationReceipt = z.infer<typeof OperationReceiptSchema>

export const WorkspaceEventSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  sequence: z.number().int().min(1),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema.nullable(),
  eventType: z.string().min(1),
  operationId: SafeIdSchema.nullable(),
  artifactRef: ArtifactRefSchema.nullable(),
  actorId: SafeIdSchema,
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.iso.datetime(),
})

export type WorkspaceEvent = z.infer<typeof WorkspaceEventSchema>

export const AppliedMigrationSchema = z.looseObject({
  version: z.number().int().min(1),
  name: z.string().min(1),
  appliedAt: z.iso.datetime(),
})

export type AppliedMigration = z.infer<typeof AppliedMigrationSchema>

export const SqliteConfigSnapshotSchema = z.looseObject({
  driver: z.literal("node:sqlite"),
  sqliteVersion: z.string().min(1),
  schemaUserVersion: z.number().int().min(1),
  foreignKeysEnabled: z.boolean(),
  journalMode: z.string().min(1),
  synchronousMode: z.string().min(1),
  busyTimeoutMs: z.number().int().nonnegative(),
})

export type SqliteConfigSnapshot = z.infer<typeof SqliteConfigSnapshotSchema>

export const WorkspaceLayoutSchema = z.looseObject({
  databaseFile: z.literal("core.sqlite"),
  assetsDir: z.literal("assets/sha256"),
  stagingDir: z.literal("staging"),
  cacheDir: z.literal("cache/derived"),
  exportsDir: z.literal("exports"),
})

export type WorkspaceLayout = z.infer<typeof WorkspaceLayoutSchema>

export const WorkspaceInfoSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  createdAt: z.iso.datetime(),
  sqlite: SqliteConfigSnapshotSchema,
  appliedMigrations: z.array(AppliedMigrationSchema),
  layout: WorkspaceLayoutSchema,
})

export type WorkspaceInfo = z.infer<typeof WorkspaceInfoSchema>

export const JobStatusSchema = z.enum([
  "queued",
  "running",
  "validating",
  "cancelling",
  "succeeded",
  "failed",
  "cancelled",
])

export type JobStatus = z.infer<typeof JobStatusSchema>

export const StoreGcReportSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  dryRun: z.boolean(),
  stagingRemovedCount: z.number().int().nonnegative(),
  stagingProtectedCount: z.number().int().nonnegative(),
  orphanAssetsRemovedCount: z.number().int().nonnegative(),
  orphanAssetsRemovedBytes: z.number().int().nonnegative(),
  protectedByRevisionsCount: z.number().int().nonnegative(),
  protectedByActiveJobsCount: z.number().int().nonnegative(),
  protectedByBackupPinsCount: z.number().int().nonnegative(),
  protectedByRetentionPinsCount: z.number().int().nonnegative().default(0),
  removedStagingIds: z.array(SafeIdSchema),
  removedAssetSha256s: z.array(Sha256HexSchema),
  executedAt: z.iso.datetime(),
})

export type StoreGcReport = z.infer<typeof StoreGcReportSchema>

export const StoreVerifyIssueCodeSchema = z.enum([
  "MISSING_ASSET",
  "CORRUPT_ASSET",
  "BYTE_LENGTH_MISMATCH",
  "ORPHAN_ASSET",
  "STALE_STAGING",
  "SQLITE_INTEGRITY_ERROR",
  "FOREIGN_KEY_VIOLATION",
])

export type StoreVerifyIssueCode = z.infer<typeof StoreVerifyIssueCodeSchema>

export const StoreVerifyIssueSchema = z.looseObject({
  code: StoreVerifyIssueCodeSchema,
  severity: z.enum(["error", "warning"]),
  assetId: SafeIdSchema.optional(),
  sha256: Sha256HexSchema.optional(),
  relativeRef: SafeRelativeRefSchema.optional(),
  message: SafePublicTextSchema,
})

export type StoreVerifyIssue = z.infer<typeof StoreVerifyIssueSchema>

export const StoreVerifyReportSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  ok: z.boolean(),
  sqliteIntegrityOk: z.boolean(),
  foreignKeysOk: z.boolean(),
  schemaUserVersion: z.number().int().min(1),
  checkedAssetCount: z.number().int().nonnegative(),
  verifiedAssetCount: z.number().int().nonnegative(),
  missingAssetCount: z.number().int().nonnegative(),
  corruptAssetCount: z.number().int().nonnegative(),
  orphanAssetCount: z.number().int().nonnegative(),
  staleStagingCount: z.number().int().nonnegative(),
  issues: z.array(StoreVerifyIssueSchema),
  checkedAt: z.iso.datetime(),
})

export type StoreVerifyReport = z.infer<typeof StoreVerifyReportSchema>
