import { z } from "zod"
import { Sha256HexSchema } from "./dicom-decode.js"
import { SafePublicStringSchema } from "./mask-checkpoint.js"
import { containsNestedLocalFilesystemPath } from "./paths.js"
import {
  HexColorSchema,
  SceneCamera3DSchema,
  SceneLayoutModeSchema,
} from "./scene.js"
import {
  ArtifactRefSchema,
  SCHEMA_VERSION,
} from "./spatial.js"
import {
  type ProjectCaseOrigin,
  type ProjectCaseOriginError,
  ProjectCaseOriginErrorSchema,
  ProjectCaseOriginSchema,
  type ProjectCaseSetupStatus,
  ProjectCaseSetupStatusSchema,
  ProjectRecordSchema,
  SafeIdSchema,
  SafeRelativeRefSchema,
} from "./store.js"

export {
  type ProjectCaseOrigin,
  type ProjectCaseOriginError,
  ProjectCaseOriginErrorSchema,
  ProjectCaseOriginSchema,
  type ProjectCaseSetupStatus,
  ProjectCaseSetupStatusSchema,
}

const NO_LOCAL_PATH_ERROR =
  "Public case package payload must not leak local filesystem paths."

export const CasePackageSourceKindSchema = z.enum([
  "bundled-offline-pack",
  "remote-tcia-nbia",
  "synthetic-offline",
])
export type CasePackageSourceKind = z.infer<typeof CasePackageSourceKindSchema>

export const CasePackageCacheStatusSchema = z.enum([
  "not_cached",
  "downloading",
  "paused",
  "verifying",
  "ready",
  "corrupt",
  "failed",
])
export type CasePackageCacheStatus = z.infer<
  typeof CasePackageCacheStatusSchema
>

export const CaseSeriesKeySchema = z.enum(["ct", "seg"])
export type CaseSeriesKey = z.infer<typeof CaseSeriesKeySchema>

export const CaseSeriesStepStatusSchema = z.enum([
  "pending",
  "downloading",
  "downloaded",
  "verifying",
  "verified",
  "failed",
  "corrupt",
])
export type CaseSeriesStepStatus = z.infer<typeof CaseSeriesStepStatusSchema>

export const CasePackageErrorSchema = z
  .looseObject({
    code: SafePublicStringSchema,
    message: SafePublicStringSchema,
    canRetry: z.boolean(),
    relativePath: SafeRelativeRefSchema.nullable().optional(),
    occurredAt: z.iso.datetime().optional(),
  })
  .refine((value) => !containsNestedLocalFilesystemPath(value), {
    message: NO_LOCAL_PATH_ERROR,
  })
export type CasePackageError = z.infer<typeof CasePackageErrorSchema>

export const CaseSeriesProgressSchema = z.looseObject({
  seriesKey: CaseSeriesKeySchema,
  status: CaseSeriesStepStatusSchema,
  expectedFileCount: z.number().int().nonnegative(),
  verifiedFileCount: z.number().int().nonnegative(),
  expectedBytes: z.number().int().nonnegative(),
  downloadedBytes: z.number().int().nonnegative(),
  verifiedBytes: z.number().int().nonnegative(),
  verifiedAt: z.iso.datetime().nullable(),
  error: CasePackageErrorSchema.nullable(),
})
export type CaseSeriesProgress = z.infer<typeof CaseSeriesProgressSchema>

export const CasePackageProgressSchema = z.looseObject({
  totalFiles: z.number().int().nonnegative(),
  verifiedFiles: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  downloadedBytes: z.number().int().nonnegative(),
  verifiedBytes: z.number().int().nonnegative(),
  percent: z.number().finite().min(0).max(100),
  currentStep: SafePublicStringSchema.nullable(),
  series: z.array(CaseSeriesProgressSchema),
  updatedAt: z.iso.datetime().nullable(),
})
export type CasePackageProgress = z.infer<typeof CasePackageProgressSchema>

export const CasePackageCountsSchema = z.looseObject({
  ctFiles: z.number().int().nonnegative(),
  segFiles: z.number().int().nonnegative(),
  totalFiles: z.number().int().nonnegative(),
  segmentCount: z.number().int().nonnegative(),
  ctBytes: z.number().int().nonnegative(),
  segBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
})
export type CasePackageCounts = z.infer<typeof CasePackageCountsSchema>

export const CasePackageReferenceMetricSchema = z.looseObject({
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  voxelCount: z.number().int().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
})
export type CasePackageReferenceMetric = z.infer<
  typeof CasePackageReferenceMetricSchema
>

export const CasePackageInitialSceneSegmentAppearanceSchema = z.looseObject({
  segmentNumber: z.number().int().min(1),
  segmentLabel: SafePublicStringSchema,
  visible: z.boolean(),
  opacity: z.number().finite().min(0).max(1),
  color: HexColorSchema.optional(),
  visible3D: z.boolean().optional(),
  opacity3D: z.number().finite().min(0).max(1).optional(),
  reconstructionOrder: z.number().int().min(1).optional(),
})
export type CasePackageInitialSceneSegmentAppearance = z.infer<
  typeof CasePackageInitialSceneSegmentAppearanceSchema
>

export const CasePackageInitialDisplaySceneSchema = z
  .looseObject({
    schemaVersion: z.literal(SCHEMA_VERSION),
    originCategory: z.literal("initial-display-scene"),
    name: SafePublicStringSchema,
    layout: SceneLayoutModeSchema,
    show3DPanel: z.boolean().optional(),
    windowWidth: z.number().finite().positive(),
    windowLevel: z.number().finite(),
    windowPresetId: SafePublicStringSchema.optional(),
    crosshairVoxel: z.tuple([
      z.number().int().nonnegative(),
      z.number().int().nonnegative(),
      z.number().int().nonnegative(),
    ]),
    sliceIndex: z.number().int().nonnegative().optional(),
    targetSegmentNumber: z.number().int().min(1).nullable().optional(),
    targetSegmentLabel: SafePublicStringSchema.nullable().optional(),
    camera3D: SceneCamera3DSchema,
    reconstructionOrder: z
      .array(z.number().int().min(1))
      .max(64)
      .optional(),
    segmentAppearance: z
      .array(CasePackageInitialSceneSegmentAppearanceSchema)
      .min(1),
  })
  .refine((value) => !containsNestedLocalFilesystemPath(value), {
    message: "Initial display scene must not leak local filesystem paths.",
  })
export type CasePackageInitialDisplayScene = z.infer<
  typeof CasePackageInitialDisplaySceneSchema
>

const CasePackageSummaryBaseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  caseId: SafeIdSchema,
  caseVersion: SafeIdSchema,
  manifestSha256: Sha256HexSchema,
  displayName: SafePublicStringSchema,
  patientId: SafePublicStringSchema,
  modality: SafePublicStringSchema,
  organ: SafePublicStringSchema,
  sourceKind: CasePackageSourceKindSchema,
  isSynthetic: z.boolean(),
  isDefault: z.boolean(),
  licenseId: SafePublicStringSchema,
  attribution: SafePublicStringSchema,
  doiUrl: SafePublicStringSchema.nullable(),
  previewUrl: SafePublicStringSchema,
  counts: CasePackageCountsSchema,
  referenceMetrics: z.array(CasePackageReferenceMetricSchema),
  cacheStatus: CasePackageCacheStatusSchema,
  lastKnownGoodVersion: SafeIdSchema.nullable(),
  progress: CasePackageProgressSchema,
  lastError: CasePackageErrorSchema.nullable(),
  associatedProjectCount: z.number().int().nonnegative(),
})

export const CasePackageSummarySchema = CasePackageSummaryBaseSchema.refine(
  (value) => !containsNestedLocalFilesystemPath(value),
  { message: NO_LOCAL_PATH_ERROR },
)
export type CasePackageSummary = z.infer<typeof CasePackageSummarySchema>

export const CasePackageDetailSchema = CasePackageSummaryBaseSchema.extend({
  initialDisplayScene: CasePackageInitialDisplaySceneSchema,
  licenseNoticeText: SafePublicStringSchema,
  publishedAvailable: z.boolean(),
}).refine((value) => !containsNestedLocalFilesystemPath(value), {
  message: NO_LOCAL_PATH_ERROR,
})
export type CasePackageDetail = z.infer<typeof CasePackageDetailSchema>

export const CasePackageActionKindSchema = z.enum([
  "prepare",
  "pause",
  "retry",
  "verify",
])
export type CasePackageActionKind = z.infer<typeof CasePackageActionKindSchema>

export const CasePackagePrepareRequestSchema = z.looseObject({
  wait: z.boolean().optional(),
})
export type CasePackagePrepareRequest = z.infer<
  typeof CasePackagePrepareRequestSchema
>

export const CasePackageRetryRequestSchema = z.looseObject({
  clean: z.boolean().optional(),
  wait: z.boolean().optional(),
})
export type CasePackageRetryRequest = z.infer<
  typeof CasePackageRetryRequestSchema
>

export const CasePackageListDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  items: z.array(CasePackageSummarySchema),
  totalCount: z.number().int().nonnegative(),
})
export type CasePackageListData = z.infer<typeof CasePackageListDataSchema>

export const CasePackageListResponseSchema = z.looseObject({
  ok: z.literal(true),
  operationId: SafeIdSchema.optional(),
  data: CasePackageListDataSchema,
})
export type CasePackageListResponse = z.infer<
  typeof CasePackageListResponseSchema
>

export const CasePackageDetailResponseSchema = z.looseObject({
  ok: z.literal(true),
  operationId: SafeIdSchema.optional(),
  data: CasePackageDetailSchema,
})
export type CasePackageDetailResponse = z.infer<
  typeof CasePackageDetailResponseSchema
>

export const CasePackageActionDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  action: CasePackageActionKindSchema,
  accepted: z.boolean(),
  casePackage: CasePackageDetailSchema,
  verificationIssues: z.array(CasePackageErrorSchema).optional(),
})
export type CasePackageActionData = z.infer<typeof CasePackageActionDataSchema>

export const CasePackageActionResponseSchema = z.looseObject({
  ok: z.literal(true),
  operationId: SafeIdSchema.optional(),
  data: CasePackageActionDataSchema,
})
export type CasePackageActionResponse = z.infer<
  typeof CasePackageActionResponseSchema
>

const CREATION_REQUEST_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export const CreationRequestKeySchema = SafeIdSchema.max(128)
  .regex(CREATION_REQUEST_KEY_RE, {
    message:
      "creationRequestKey must start with an ASCII alphanumeric character and contain only letters, digits, '.', '_', or '-' (max 128 chars).",
  })
  .refine((value) => !value.includes(".."), {
    message: "creationRequestKey must not contain '..'.",
  })

export const CasePackageInstantiateRequestSchema = z
  .looseObject({
    workspaceId: SafeIdSchema,
    creationRequestKey: CreationRequestKeySchema,
    projectName: SafePublicStringSchema.max(256).optional(),
    resumeProjectId: SafeIdSchema.optional(),
  })
  .refine((value) => !containsNestedLocalFilesystemPath(value), {
    message: NO_LOCAL_PATH_ERROR,
  })
export type CasePackageInstantiateRequest = z.infer<
  typeof CasePackageInstantiateRequestSchema
>

export const CasePackageInstantiateDataSchema = z
  .looseObject({
    schemaVersion: z.literal(SCHEMA_VERSION),
    workspaceId: SafeIdSchema,
    projectId: SafeIdSchema,
    replayed: z.boolean(),
    resumed: z.boolean(),
    project: ProjectRecordSchema,
    caseOrigin: ProjectCaseOriginSchema,
    studyRef: ArtifactRefSchema.nullable().default(null),
    volumeRef: ArtifactRefSchema.nullable().default(null),
    segmentationRef: ArtifactRefSchema.nullable().default(null),
    sceneRef: ArtifactRefSchema.nullable().default(null),
  })
  .refine((value) => !containsNestedLocalFilesystemPath(value), {
    message: NO_LOCAL_PATH_ERROR,
  })
export type CasePackageInstantiateData = z.infer<
  typeof CasePackageInstantiateDataSchema
>

export const CasePackageInstantiateResponseSchema = z.looseObject({
  ok: z.literal(true),
  operationId: SafeIdSchema.optional(),
  data: CasePackageInstantiateDataSchema,
})
export type CasePackageInstantiateResponse = z.infer<
  typeof CasePackageInstantiateResponseSchema
>
