import { z } from "zod"
import {
  InstanceNumberOrderSchema,
  PhysicalFovComparisonSchema,
  SafeRelativePathSchema,
  Sha256HexSchema,
} from "./dicom-decode.js"
import { containsLocalFilesystemPath } from "./paths.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  Vec3Schema,
  VolumeArrayDescriptorSchema,
} from "./spatial.js"
import { SafeIdSchema } from "./store.js"

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const WINDOWS_RESERVED_FILE_CHARS_RE = /[<>:"|?*]/

export function isSafeUploadFileName(value: string): boolean {
  if (!value || value.length > 255) return false
  if (value.trim() !== value) return false
  if (value.startsWith(".") || value.endsWith(".")) return false
  if (
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("..") ||
    CONTROL_CHAR_RE.test(value) ||
    WINDOWS_RESERVED_FILE_CHARS_RE.test(value) ||
    containsLocalFilesystemPath(value)
  ) {
    return false
  }
  return true
}

export const SafeUploadFileNameSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(isSafeUploadFileName, {
    message:
      "File name must be a safe basename without path separators, traversal segments, or host paths.",
  })

export type SafeUploadFileName = z.infer<typeof SafeUploadFileNameSchema>

// --- Upload Staging Contracts (POST /v1/uploads) ---

export const UploadStagedFileSchema = z.looseObject({
  fileName: SafeUploadFileNameSchema,
  sha256: Sha256HexSchema,
  byteLength: z.number().int().positive(),
  mediaType: z.string().min(1).max(128),
  uploadedAt: z.iso.datetime(),
})

export type UploadStagedFile = z.infer<typeof UploadStagedFileSchema>

export const UploadSessionSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  uploadSessionId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  actorId: SafeIdSchema,
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  maxBytes: z.number().int().positive(),
  maxFileBytes: z.number().int().positive(),
  maxFiles: z.number().int().positive(),
  totalBytes: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  files: z.array(UploadStagedFileSchema),
})

export type UploadSession = z.infer<typeof UploadSessionSchema>

export const UploadSessionCreateRequestSchema = z.looseObject({
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  ttlSeconds: z.number().int().min(1).max(86400).optional(),
})

export type UploadSessionCreateRequest = z.infer<
  typeof UploadSessionCreateRequestSchema
>

export const UploadSessionResponseSchema = z.looseObject({
  ok: z.literal(true),
  operationId: z.string().min(1),
  data: UploadSessionSchema,
})

export type UploadSessionResponse = z.infer<typeof UploadSessionResponseSchema>

export const UploadFileStageDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  uploadSessionId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  file: UploadStagedFileSchema,
  totalBytes: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  expiresAt: z.iso.datetime(),
  duplicate: z.boolean().optional(),
})

export type UploadFileStageData = z.infer<typeof UploadFileStageDataSchema>

export const UploadFileResponseSchema = z.looseObject({
  ok: z.literal(true),
  operationId: z.literal("uploads.stageFile"),
  data: UploadFileStageDataSchema,
})

export type UploadFileResponse = z.infer<typeof UploadFileResponseSchema>

// --- CT Study & Volume Payloads + Import Contracts (study.import) ---

export const StudyImportDirectorySourceSchema = z.looseObject({
  kind: z.literal("directory"),
  directoryPath: z
    .string()
    .min(1)
    .max(4096)
    .describe("Authorized local filesystem directory containing single-frame CT DICOM files."),
})

export type StudyImportDirectorySource = z.infer<
  typeof StudyImportDirectorySourceSchema
>

export const StudyImportUploadSessionSourceSchema = z.looseObject({
  kind: z.literal("uploadSession"),
  uploadSessionId: SafeIdSchema.describe(
    "Active uploadSessionId staged via POST /v1/uploads.",
  ),
})

export type StudyImportUploadSessionSource = z.infer<
  typeof StudyImportUploadSessionSourceSchema
>

export const StudyImportSourceSchema = z.discriminatedUnion("kind", [
  StudyImportDirectorySourceSchema,
  StudyImportUploadSessionSourceSchema,
])

export type StudyImportSource = z.infer<typeof StudyImportSourceSchema>

export const CtSliceRescaleEntrySchema = z.looseObject({
  zIndex: z.number().int().nonnegative(),
  sopInstanceUid: z.string().min(1),
  instanceNumber: z.number().int().nullable(),
  imagePositionPatient: Vec3Schema,
  slope: z
    .number()
    .finite()
    .refine((v) => v !== 0, { message: "Rescale slope must be non-zero." }),
  intercept: z.number().finite(),
  rawAssetId: SafeIdSchema,
  sourceSha256: Sha256HexSchema,
  sourceByteLength: z.number().int().positive(),
  sourceFileName: SafeUploadFileNameSchema,
})

export type CtSliceRescaleEntry = z.infer<typeof CtSliceRescaleEntrySchema>

export const StudyRawSliceRefSchema = z.looseObject({
  zIndex: z.number().int().nonnegative(),
  sopInstanceUid: z.string().min(1),
  instanceNumber: z.number().int().nullable(),
  imagePositionPatient: Vec3Schema,
  rawAssetId: SafeIdSchema,
  sha256: Sha256HexSchema,
  byteLength: z.number().int().positive(),
  sourceFileName: SafeUploadFileNameSchema,
})

export type StudyRawSliceRef = z.infer<typeof StudyRawSliceRefSchema>

export const StudySeriesIndexEntrySchema = z.looseObject({
  seriesInstanceUid: z.string().min(1),
  modality: z.literal("CT"),
  frameOfReferenceUid: z.string().min(1),
  transferSyntaxUid: z.string().min(1),
  sliceCount: z.number().int().min(2),
  sourceSeriesDigestSha256: Sha256HexSchema,
  rawSlices: z.array(StudyRawSliceRefSchema).min(2),
})

export type StudySeriesIndexEntry = z.infer<typeof StudySeriesIndexEntrySchema>

export const StudyPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("study"),
  studyInstanceUid: z.string().min(1),
  seriesInstanceUid: z.string().min(1),
  frameOfReferenceUid: z.string().min(1),
  modality: z.literal("CT"),
  patientId: z.string().min(1).optional(),
  importSourceKind: z.enum(["directory", "uploadSession"]),
  rawSliceCount: z.number().int().min(2),
  sourceSeriesDigestSha256: Sha256HexSchema,
  series: z.array(StudySeriesIndexEntrySchema).min(1),
})

export type StudyPayload = z.infer<typeof StudyPayloadSchema>

export const HuRangeSchema = z.looseObject({
  min: z.number().finite(),
  max: z.number().finite(),
})

export type HuRange = z.infer<typeof HuRangeSchema>

/**
 * CT volume payload extending and aligning with `VolumePayloadSchema`.
 * Raw integer samples remain unmodified in the compute asset; 2D display Window/Level
 * parameters are strictly excluded from stored raw samples and applied only at display time.
 */
export const CtVolumePayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("volume"),
  studyRef: ArtifactRefSchema,
  grid: RegularGridSchema,
  regularGrid: RegularGridSchema,
  arrayDescriptor: VolumeArrayDescriptorSchema,
  computeAssetId: SafeIdSchema,
  ctRawBinarySha256: Sha256HexSchema,
  sourceSeriesDigestSha256: Sha256HexSchema,
  studyInstanceUid: z.string().min(1),
  seriesInstanceUid: z.string().min(1),
  frameOfReferenceUid: z.string().min(1),
  modality: z.literal("CT"),
  transferSyntaxUid: z.string().min(1),
  rescaleUniform: z.boolean(),
  rescaleSlope: z.number().finite().optional(),
  rescaleIntercept: z.number().finite().optional(),
  intensityUnit: z.literal("HU"),
  huRange: HuRangeSchema,
  displayWindowLevelAppliedToRawSamples: z.literal(false),
  physicalSliceSpacingMm: z.number().finite().positive(),
  sliceThicknessTagMm: z.number().finite().positive().nullable(),
  instanceNumberOrderRelativeToNormal: InstanceNumberOrderSchema,
  fovComparison: PhysicalFovComparisonSchema,
  sliceRescale: z.array(CtSliceRescaleEntrySchema).min(2),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type CtVolumePayload = z.infer<typeof CtVolumePayloadSchema>

export const StudyImportInputSchema = z.looseObject({
  source: StudyImportSourceSchema.describe(
    "Import source: either an authorized local directory or an active uploadSession.",
  ),
  name: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe("Optional human-readable display name for the imported study and CT volume."),
  studyArtifactId: SafeIdSchema.optional().describe(
    "Optional explicit artifact ID for the imported study artifact.",
  ),
  volumeArtifactId: SafeIdSchema.optional().describe(
    "Optional explicit artifact ID for the imported CT volume artifact.",
  ),
})

export type StudyImportInput = z.infer<typeof StudyImportInputSchema>

export const StudyImportOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  study: ArtifactRefSchema,
  volume: ArtifactRefSchema,
  studyInstanceUid: z.string().min(1),
  seriesInstanceUid: z.string().min(1),
  frameOfReferenceUid: z.string().min(1),
  regularGrid: RegularGridSchema,
  arrayDescriptor: VolumeArrayDescriptorSchema,
  computeAsset: AssetRefSchema,
  rawSliceCount: z.number().int().min(2),
  sourceSeriesDigestSha256: Sha256HexSchema,
  ctRawBinarySha256: Sha256HexSchema,
  huRange: HuRangeSchema,
  physicalSliceSpacingMm: z.number().finite().positive(),
  sliceThicknessTagMm: z.number().finite().positive().nullable(),
  instanceNumberOrderRelativeToNormal: InstanceNumberOrderSchema,
  sliceRescale: z.array(CtSliceRescaleEntrySchema).min(2),
})

export type StudyImportOutput = z.infer<typeof StudyImportOutputSchema>

// --- Python Worker Standalone CT Decode Protocol (dicom.decodeCtSeries) ---

export const DicomDecodeCtRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  ctDir: z.string().min(1),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
})

export type DicomDecodeCtRequest = z.infer<typeof DicomDecodeCtRequestSchema>

export const WorkerCtSliceMetadataSchema = z.looseObject({
  zIndex: z.number().int().nonnegative(),
  sopInstanceUid: z.string().min(1),
  instanceNumber: z.number().int().nullable(),
  imagePositionPatient: Vec3Schema,
  rescaleSlope: z
    .number()
    .finite()
    .refine((v) => v !== 0, { message: "rescaleSlope must be non-zero." }),
  rescaleIntercept: z.number().finite(),
  sourceFileName: SafeUploadFileNameSchema,
  sha256: Sha256HexSchema,
  byteLength: z.number().int().positive(),
})

export type WorkerCtSliceMetadata = z.infer<typeof WorkerCtSliceMetadataSchema>

export const WorkerDicomDecodeCtDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  patientId: z.string().min(1).optional(),
  studyInstanceUid: z.string().min(1),
  seriesInstanceUid: z.string().min(1),
  frameOfReferenceUid: z.string().min(1),
  modality: z.literal("CT"),
  transferSyntaxUid: z.string().min(1),
  sliceCount: z.number().int().min(2),
  sliceThicknessTagMm: z.number().finite().positive().nullable(),
  physicalSliceSpacingMm: z.number().finite().positive(),
  physicalSpacingMaxDeviationMm: z.number().finite().nonnegative(),
  maxLateralDriftMm: z.number().finite().nonnegative(),
  instanceNumberOrderRelativeToNormal: InstanceNumberOrderSchema,
  regularGrid: RegularGridSchema,
  arrayDescriptor: VolumeArrayDescriptorSchema,
  stagedBinaryFileName: SafeRelativePathSchema,
  ctRawBinarySha256: Sha256HexSchema,
  ctRawBinaryByteLength: z.number().int().min(1),
  sourceSeriesDigestSha256: Sha256HexSchema,
  rescaleUniform: z.boolean(),
  rescaleSlopeRange: z.tuple([z.number().finite(), z.number().finite()]),
  rescaleInterceptRange: z.tuple([z.number().finite(), z.number().finite()]),
  huRange: HuRangeSchema,
  fovComparison: PhysicalFovComparisonSchema,
  slices: z.array(WorkerCtSliceMetadataSchema).min(2),
})

export type WorkerDicomDecodeCtData = z.infer<
  typeof WorkerDicomDecodeCtDataSchema
>

export const WorkerDicomDecodeCtRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("dicom.decodeCtSeries"),
  payload: DicomDecodeCtRequestSchema,
})

export type WorkerDicomDecodeCtRequest = z.infer<
  typeof WorkerDicomDecodeCtRequestSchema
>

export const WorkerDicomDecodeCtResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("dicom.decodeCtSeries"),
  result: WorkerDicomDecodeCtDataSchema,
})

export type WorkerDicomDecodeCtResponse = z.infer<
  typeof WorkerDicomDecodeCtResponseSchema
>
