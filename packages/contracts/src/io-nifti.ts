import { z } from "zod"
import {
  BoundingBoxXYZHalfOpenSchema,
  FovBoundsLPSSchema,
  SafeRelativePathSchema,
  SampleVoxelSpecSchema,
  SegmentOverlapEntrySchema,
  Sha256HexSchema,
  VoxelIndexXYZSchema,
} from "./dicom-decode.js"
import { SafeUploadFileNameSchema } from "./io-ct.js"
import {
  AffineMatrix4x4Schema,
  ArtifactRefSchema,
  AssetRefSchema,
  DimensionsXYZSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  Vec3Schema,
  VolumeArrayDescriptorSchema,
  VoxelDtypeSchema,
} from "./spatial.js"
import { SafeIdSchema, SafePublicTextSchema } from "./store.js"

// --- NIfTI Import Source Schemas ---

export const NiftiPathSourceSchema = z.looseObject({
  kind: z.literal("path"),
  path: z
    .string()
    .min(1)
    .max(4096)
    .describe(
      "Authorized local filesystem path to a .nii/.nii.gz file (or directory for multi-object mask import).",
    ),
  fileName: SafeUploadFileNameSchema.optional().describe(
    "Optional NIfTI filename when path points to a directory.",
  ),
})

export type NiftiPathSource = z.infer<typeof NiftiPathSourceSchema>

export const NiftiDirectorySourceSchema = z.looseObject({
  kind: z.literal("directory"),
  path: z
    .string()
    .min(1)
    .max(4096)
    .describe(
      "Authorized local filesystem directory or file path bounded by allowedImportRoots.",
    ),
  fileName: SafeUploadFileNameSchema.optional().describe(
    "Optional NIfTI filename inside the directory.",
  ),
})

export type NiftiDirectorySource = z.infer<typeof NiftiDirectorySourceSchema>

export const NiftiUploadSourceSchema = z.looseObject({
  kind: z.literal("upload"),
  uploadId: SafeIdSchema.describe(
    "Active uploadSessionId staged via POST /v1/uploads.",
  ),
  fileName: SafeUploadFileNameSchema.optional().describe(
    "Optional staged NIfTI filename when multiple files are staged in the upload session.",
  ),
})

export type NiftiUploadSource = z.infer<typeof NiftiUploadSourceSchema>

export const NiftiImportSourceSchema = z.discriminatedUnion("kind", [
  NiftiPathSourceSchema,
  NiftiDirectorySourceSchema,
  NiftiUploadSourceSchema,
])

export type NiftiImportSource = z.infer<typeof NiftiImportSourceSchema>

// --- NIfTI Header Calibration & Provenance Schemas ---

export const NiftiFormatVersionSchema = z.enum(["nifti-1", "nifti-2"])
export type NiftiFormatVersion = z.infer<typeof NiftiFormatVersionSchema>

export const NiftiSpatialUnitSchema = z.enum(["mm", "m", "um"])
export type NiftiSpatialUnit = z.infer<typeof NiftiSpatialUnitSchema>

export const NiftiSelectedTransformSchema = z.enum(["sform", "qform"])
export type NiftiSelectedTransform = z.infer<typeof NiftiSelectedTransformSchema>

export const NiftiSelectionRuleSchema = z.enum([
  "sform_preferred_consistent_with_qform",
  "sform_only_qform_absent",
  "qform_only_sform_absent",
])
export type NiftiSelectionRule = z.infer<typeof NiftiSelectionRuleSchema>

export const NiftiIntensityCalibrationSourceSchema = z.enum([
  "cal_minmax",
  "robust_center50_p2_p98",
  "minmax",
])
export type NiftiIntensityCalibrationSource = z.infer<
  typeof NiftiIntensityCalibrationSourceSchema
>

export const NiftiIntensityCalibrationSchema = z.looseObject({
  calMin: z.number().finite().nullable(),
  calMax: z.number().finite().nullable(),
  robustMin: z.number().finite(),
  robustMax: z.number().finite(),
  recommendedWindowWidth: z.number().finite().positive(),
  recommendedWindowLevel: z.number().finite(),
  source: NiftiIntensityCalibrationSourceSchema,
})

export type NiftiIntensityCalibration = z.infer<
  typeof NiftiIntensityCalibrationSchema
>

export const NiftiDisplayWindowSchema = NiftiIntensityCalibrationSchema
export type NiftiDisplayWindow = NiftiIntensityCalibration

export const NiftiHeaderCalibrationSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  formatVersion: NiftiFormatVersionSchema,
  compressed: z.boolean(),
  endianness: z.enum(["little", "big"]),
  dimensionsXYZ: DimensionsXYZSchema,
  pixdimMm: Vec3Schema,
  qfac: z.union([z.literal(1), z.literal(-1)]),
  spatialUnitCode: z.number().int().min(1).max(3),
  spatialUnit: NiftiSpatialUnitSchema,
  unitScaleToMm: z.number().finite().positive(),
  rawDatatypeCode: z.number().int().positive(),
  rawDatatype: z.string().min(1),
  storedDtype: VoxelDtypeSchema,
  bitpix: z.number().int().positive(),
  voxOffset: z.number().int().min(348),
  sclSlope: z.number().finite(),
  sclIntercept: z.number().finite(),
  headerSclSlope: z.number().finite(),
  headerSclIntercept: z.number().finite(),
  scalingApplied: z.boolean(),
  calMin: z.number().finite().nullable().optional(),
  calMax: z.number().finite().nullable().optional(),
  obliqueAngleDeg: z.number().finite().nonnegative().optional(),
  hasObliqueOrientation: z.boolean().optional(),
  maxShearCosine: z.number().finite().nonnegative().optional(),
  isSheared: z.boolean().optional(),
  qformCode: z.number().int().nonnegative(),
  sformCode: z.number().int().nonnegative(),
  selectedTransform: NiftiSelectedTransformSchema,
  selectionRule: NiftiSelectionRuleSchema,
  qformLps: AffineMatrix4x4Schema.nullable(),
  sformLps: AffineMatrix4x4Schema.nullable(),
  voxelToWorld: AffineMatrix4x4Schema,
  voxelToWorldRas: AffineMatrix4x4Schema,
  linearDetLps: z.number().finite(),
  handednessLps: z.enum(["right-handed", "left-handed"]),
  transformMaxDeltaMm: z.number().finite().nonnegative().nullable(),
  transformToleranceMm: z.number().finite().positive(),
  sourceFileName: SafeUploadFileNameSchema,
  rawFileSha256: Sha256HexSchema,
  rawFileByteLength: z.number().int().positive(),
})

export type NiftiHeaderCalibration = z.infer<typeof NiftiHeaderCalibrationSchema>

export const NiftiValueRangeSchema = z.looseObject({
  min: z.number().finite(),
  max: z.number().finite(),
})

export type NiftiValueRange = z.infer<typeof NiftiValueRangeSchema>

// --- NIfTI Header Inspection Operation (nifti.inspectHeader) ---

export const NiftiInspectHeaderInputSchema = z.looseObject({
  source: NiftiImportSourceSchema.describe(
    "Authorized local NIfTI path/directory or active upload session.",
  ),
  referenceVolume: ArtifactRefSchema.optional().describe(
    "Optional pinned reference volume artifact to check mask grid alignment against.",
  ),
})

export type NiftiInspectHeaderInput = z.infer<typeof NiftiInspectHeaderInputSchema>

export const NiftiInspectHeaderOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  valid: z.boolean(),
  sourceFileName: SafeUploadFileNameSchema,
  rawFileSha256: Sha256HexSchema,
  rawFileByteLength: z.number().int().positive(),
  compressed: z.boolean(),
  calibration: NiftiHeaderCalibrationSchema.nullable(),
  gridAlignmentMaxCornerDeltaMm: z.number().finite().nonnegative().nullable(),
  diagnostic: z.record(z.string(), z.unknown()).nullable(),
})

export type NiftiInspectHeaderOutput = z.infer<
  typeof NiftiInspectHeaderOutputSchema
>

// --- NIfTI Volume Payload & Import Operation (nifti.importVolume) ---

export const NiftiVolumePayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("volume"),
  sourceFormat: z.literal("nifti"),
  localFrameId: z.string().min(1),
  grid: RegularGridSchema,
  regularGrid: RegularGridSchema,
  arrayDescriptor: VolumeArrayDescriptorSchema,
  computeAssetId: SafeIdSchema,
  rawAssetId: SafeIdSchema,
  rawBinarySha256: Sha256HexSchema,
  rescaleSlope: z.number().finite(),
  rescaleIntercept: z.number().finite(),
  modality: SafePublicTextSchema.max(32).optional(),
  intensityUnit: z.string().min(1).optional(),
  displayWindow: NiftiDisplayWindowSchema.optional(),
  intensityCalibration: NiftiIntensityCalibrationSchema.optional(),
  rawValueRange: NiftiValueRangeSchema,
  scaledValueRange: NiftiValueRangeSchema,
  fovBoundsLPS: FovBoundsLPSSchema,
  calibration: NiftiHeaderCalibrationSchema,
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type NiftiVolumePayload = z.infer<typeof NiftiVolumePayloadSchema>

export const NiftiImportVolumeInputSchema = z.looseObject({
  source: NiftiImportSourceSchema.describe(
    "Authorized local .nii/.nii.gz file/directory or active upload session.",
  ),
  name: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe("Optional human-readable display name for the imported NIfTI volume."),
  volumeArtifactId: SafeIdSchema.optional().describe(
    "Optional explicit artifact ID for the imported NIfTI volume.",
  ),
  modality: SafePublicTextSchema.max(32)
    .optional()
    .describe("Optional explicit imaging modality label (e.g. 'MR', 'CT', 'OT')."),
  intensityUnit: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("Optional explicit physical intensity unit label (e.g. 'HU', 'arbitrary', 'signal', 'a.u.'); never inferred without source evidence."),
})

export type NiftiImportVolumeInput = z.infer<typeof NiftiImportVolumeInputSchema>

export const NiftiImportVolumeOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  volume: ArtifactRefSchema,
  localFrameId: z.string().min(1),
  regularGrid: RegularGridSchema,
  arrayDescriptor: VolumeArrayDescriptorSchema,
  rawAssetRef: AssetRefSchema,
  arrayAssetRef: AssetRefSchema,
  calibration: NiftiHeaderCalibrationSchema,
  qformCode: z.number().int().nonnegative(),
  sformCode: z.number().int().nonnegative(),
  selectedTransform: NiftiSelectedTransformSchema,
  selectionRule: NiftiSelectionRuleSchema,
  spatialUnit: NiftiSpatialUnitSchema,
  rawDatatype: z.string().min(1),
  sclSlope: z.number().finite(),
  sclIntercept: z.number().finite(),
  modality: SafePublicTextSchema.max(32).optional(),
  intensityUnit: z.string().min(1).nullable().optional(),
  displayWindow: NiftiDisplayWindowSchema.optional(),
  intensityCalibration: NiftiIntensityCalibrationSchema.optional(),
  voxelToWorld: AffineMatrix4x4Schema,
  dimensionsXYZ: DimensionsXYZSchema,
  rawValueRange: NiftiValueRangeSchema,
  scaledValueRange: NiftiValueRangeSchema,
  fovBoundsLPS: FovBoundsLPSSchema,
})

export type NiftiImportVolumeOutput = z.infer<
  typeof NiftiImportVolumeOutputSchema
>

// --- NIfTI Reference Label Mask Payload & Import Operation (nifti.importMask) ---

export const NiftiMaskSegmentInputSchema = z.looseObject({
  segmentId: SafeIdSchema.describe("Stable segment identifier within this segmentation."),
  segmentNumber: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Optional positive integer segment number (auto-assigned 1..N if omitted)."),
  label: z.string().min(1).max(256).describe("Human-readable semantic label (e.g. 'Liver', 'Tumor_1')."),
  fileName: SafeUploadFileNameSchema.optional().describe(
    "NIfTI mask filename within source directory or upload session (optional when source points to a single file).",
  ),
  labelValue: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "Optional positive integer label value to extract from a multi-label NIfTI file. Omit for binary {0, 1} per-object NIfTI masks.",
    ),
  categoryCodeMeaning: z.string().min(1).max(256).optional(),
  propertyTypeCodeMeaning: z.string().min(1).max(256).optional(),
})

export type NiftiMaskSegmentInput = z.infer<typeof NiftiMaskSegmentInputSchema>

export const NiftiImportMaskInputSchema = z.looseObject({
  referenceVolume: ArtifactRefSchema.describe(
    "Explicitly selected pinned reference volume artifact ({ id, revision }) that defines the authoritative spatial grid.",
  ),
  source: NiftiImportSourceSchema.describe(
    "Authorized local directory/file path or active upload session containing the NIfTI mask file(s).",
  ),
  segments: z
    .array(NiftiMaskSegmentInputSchema)
    .min(1)
    .max(256)
    .describe("Explicit per-object NIfTI mask descriptors preserving independent overlapping objects."),
  name: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe("Optional human-readable display name for the imported reference segmentation."),
  segmentationArtifactId: SafeIdSchema.optional().describe(
    "Optional explicit artifact ID for the imported segmentation artifact.",
  ),
  sampleVoxels: z
    .array(SampleVoxelSpecSchema)
    .max(256)
    .optional()
    .describe("Optional voxel indices to evaluate world LPS coordinates and segment membership."),
})

export type NiftiImportMaskInput = z.infer<typeof NiftiImportMaskInputSchema>

export const NiftiLandmarkCheckSchema = z.looseObject({
  id: z.string().min(1),
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: z.string().min(1),
  voxelXYZ: VoxelIndexXYZSchema,
  worldLPS: Vec3Schema,
  insideMask: z.boolean(),
})

export type NiftiLandmarkCheck = z.infer<typeof NiftiLandmarkCheckSchema>

export const NiftiImportedSegmentRecordSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: z.string().min(1),
  categoryCodeMeaning: z.string().min(1).optional(),
  propertyTypeCodeMeaning: z.string().min(1).optional(),
  sourceFileName: SafeUploadFileNameSchema,
  labelValue: z.number().int().min(1).nullable(),
  rawAssetRef: AssetRefSchema,
  checkpointAssetRef: AssetRefSchema.nullable(),
  checkpointManifestAssetRef: AssetRefSchema,
  calibration: NiftiHeaderCalibrationSchema,
  gridAlignmentMaxCornerDeltaMm: z.number().finite().nonnegative(),
  voxelCount: z.number().int().nonnegative(),
  volumeMm3: z.number().finite().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
  nonEmptySliceCount: z.number().int().nonnegative(),
  empty: z.boolean(),
  boundingBoxXYZHalfOpen: BoundingBoxXYZHalfOpenSchema.nullable(),
  logicalMaskSha256: Sha256HexSchema,
  chunkCount: z.number().int().nonnegative(),
  checkpointByteLength: z.number().int().nonnegative(),
  landmarks: z.array(NiftiLandmarkCheckSchema),
})

export type NiftiImportedSegmentRecord = z.infer<
  typeof NiftiImportedSegmentRecordSchema
>

export const NiftiSegmentationPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("segmentation"),
  sourceFormat: z.literal("nifti"),
  referenceVolume: ArtifactRefSchema,
  referenceGrid: RegularGridSchema,
  approvedHead: z.null(),
  allowOverlap: z.literal(true),
  segmentationLogicalDigestSha256: Sha256HexSchema,
  segments: z.array(NiftiImportedSegmentRecordSchema).min(1),
  overlaps: z.array(SegmentOverlapEntrySchema),
  sampleChecks: z.array(NiftiLandmarkCheckSchema),
})

export type NiftiSegmentationPayload = z.infer<
  typeof NiftiSegmentationPayloadSchema
>

export const NiftiImportMaskOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  segmentation: ArtifactRefSchema,
  referenceVolume: ArtifactRefSchema,
  approvedHead: z.null(),
  referenceGrid: RegularGridSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
  segments: z.array(NiftiImportedSegmentRecordSchema).min(1),
  overlaps: z.array(SegmentOverlapEntrySchema),
  sampleChecks: z.array(NiftiLandmarkCheckSchema),
})

export type NiftiImportMaskOutput = z.infer<typeof NiftiImportMaskOutputSchema>

// --- Python Worker NIfTI Protocol Contracts ---

export const WorkerNiftiInspectHeaderPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  niftiPath: z.string().min(1),
  referenceGrid: RegularGridSchema.optional(),
  allowedInputRoot: z.string().min(1).optional(),
})

export type WorkerNiftiInspectHeaderPayload = z.infer<
  typeof WorkerNiftiInspectHeaderPayloadSchema
>

export const WorkerNiftiInspectHeaderRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("nifti.inspectHeader"),
  payload: WorkerNiftiInspectHeaderPayloadSchema,
})

export const WorkerNiftiInspectHeaderResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("nifti.inspectHeader"),
  result: NiftiInspectHeaderOutputSchema,
})

export const WorkerNiftiDecodeVolumePayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  niftiPath: z.string().min(1),
  outputDir: z.string().min(1),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
})

export type WorkerNiftiDecodeVolumePayload = z.infer<
  typeof WorkerNiftiDecodeVolumePayloadSchema
>

export const WorkerNiftiDecodeVolumeDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  localFrameId: z.string().min(1),
  regularGrid: RegularGridSchema,
  arrayDescriptor: VolumeArrayDescriptorSchema,
  calibration: NiftiHeaderCalibrationSchema,
  stagedBinaryFileName: SafeRelativePathSchema,
  rawBinarySha256: Sha256HexSchema,
  rawBinaryByteLength: z.number().int().positive(),
  rawValueRange: NiftiValueRangeSchema,
  scaledValueRange: NiftiValueRangeSchema,
  displayWindow: NiftiDisplayWindowSchema.optional(),
  intensityCalibration: NiftiIntensityCalibrationSchema.optional(),
  fovBoundsLPS: FovBoundsLPSSchema,
  maxRoundtripErrorMm: z.number().finite().nonnegative(),
})

export type WorkerNiftiDecodeVolumeData = z.infer<
  typeof WorkerNiftiDecodeVolumeDataSchema
>

export const WorkerNiftiDecodeVolumeRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("nifti.decodeVolume"),
  payload: WorkerNiftiDecodeVolumePayloadSchema,
})

export const WorkerNiftiDecodeVolumeResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("nifti.decodeVolume"),
  result: WorkerNiftiDecodeVolumeDataSchema,
})

export const WorkerNiftiMaskSegmentSpecSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: z.string().min(1),
  filePath: z.string().min(1),
  labelValue: z.number().int().min(1).nullable().optional(),
  categoryCodeMeaning: z.string().min(1).optional(),
  propertyTypeCodeMeaning: z.string().min(1).optional(),
})

export type WorkerNiftiMaskSegmentSpec = z.infer<
  typeof WorkerNiftiMaskSegmentSpecSchema
>

export const WorkerNiftiDecodeMaskSetPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  referenceGrid: RegularGridSchema,
  segments: z.array(WorkerNiftiMaskSegmentSpecSchema).min(1).max(256),
  outputDir: z.string().min(1),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  sampleVoxels: z.array(SampleVoxelSpecSchema).max(256).optional(),
})

export type WorkerNiftiDecodeMaskSetPayload = z.infer<
  typeof WorkerNiftiDecodeMaskSetPayloadSchema
>

export const WorkerNiftiDecodedSegmentSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: z.string().min(1),
  categoryCodeMeaning: z.string().min(1).optional(),
  propertyTypeCodeMeaning: z.string().min(1).optional(),
  sourceFileName: SafeUploadFileNameSchema,
  labelValue: z.number().int().min(1).nullable(),
  rawFileSha256: Sha256HexSchema,
  rawFileByteLength: z.number().int().positive(),
  calibration: NiftiHeaderCalibrationSchema,
  gridAlignmentMaxCornerDeltaMm: z.number().finite().nonnegative(),
  voxelCount: z.number().int().nonnegative(),
  volumeMm3: z.number().finite().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
  nonEmptySliceCount: z.number().int().nonnegative(),
  empty: z.boolean(),
  boundingBoxXYZHalfOpen: BoundingBoxXYZHalfOpenSchema.nullable(),
  logicalMaskSha256: Sha256HexSchema,
  chunkCount: z.number().int().nonnegative(),
  checkpointByteLength: z.number().int().nonnegative(),
  stagedCheckpointFileName: SafeRelativePathSchema.nullable(),
  stagedCheckpointSha256: Sha256HexSchema.nullable(),
  stagedManifestFileName: SafeRelativePathSchema,
  stagedManifestSha256: Sha256HexSchema,
  stagedManifestByteLength: z.number().int().positive(),
  landmarks: z.array(NiftiLandmarkCheckSchema),
})

export type WorkerNiftiDecodedSegment = z.infer<
  typeof WorkerNiftiDecodedSegmentSchema
>

export const WorkerNiftiDecodeMaskSetDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  referenceGrid: RegularGridSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
  segments: z.array(WorkerNiftiDecodedSegmentSchema).min(1),
  overlaps: z.array(SegmentOverlapEntrySchema),
  sampleChecks: z.array(NiftiLandmarkCheckSchema),
})

export type WorkerNiftiDecodeMaskSetData = z.infer<
  typeof WorkerNiftiDecodeMaskSetDataSchema
>

export const WorkerNiftiDecodeMaskSetRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("nifti.decodeMaskSet"),
  payload: WorkerNiftiDecodeMaskSetPayloadSchema,
})

export const WorkerNiftiDecodeMaskSetResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("nifti.decodeMaskSet"),
  result: WorkerNiftiDecodeMaskSetDataSchema,
})
