import { z } from "zod"
import {
  SafeRelativePathSchema,
  Sha256HexSchema,
} from "./dicom-decode.js"
import {
  DicomCodedEntrySchema,
  SegmentationOverlapEntrySchema,
  WorkerTargetCtSliceGeometrySchema,
} from "./io-seg.js"
import {
  MaskBboxXYZHalfOpenSchema,
  MaskCheckpointManifestSchema,
  SafePublicStringSchema,
} from "./mask-checkpoint.js"
import { RgbColorSchema } from "./obs.js"
import { WorkerResourceLimitsSchema } from "./scheduler.js"
import {
  AffineMatrix4x4Schema,
  ArtifactRefSchema,
  AssetRefSchema,
  DimensionsXYZSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  Vec3Schema,
  VoxelDtypeSchema,
} from "./spatial.js"
import {
  ProvenanceSchema,
  SafeIdSchema,
  SafePublicTextSchema,
} from "./store.js"
import {
  MeshBoundsLPSTupleSchema,
  MeshParametersSchema,
  SPATIAL_RECONSTRUCT_ALGORITHM_ID,
  SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
  SPATIAL_RECONSTRUCT_ISOVALUE,
  SURFACE_VTP_MEDIA_TYPE,
} from "./surface.js"

// --- MS-52 / SP-02.e: Authorized Export Contracts (NIfTI, DICOM BINARY SEG, Formal VTP Surface) ---

export const EXPORT_NON_CLINICAL_NOTICE =
  "Research use only. Exported segmentations and reconstructed surfaces are not cleared for clinical diagnosis, treatment planning, or autonomous surgical decisions." as const

export const EXPORT_NIFTI_FORMAT_ID = "nifti-per-object-v1" as const
export const EXPORT_VOLUME_NIFTI_FORMAT_ID = "nifti-volume-v1" as const
export const EXPORT_SEG_FORMAT_ID = "dicom-binary-seg-v1" as const
export const EXPORT_MESH_FORMAT_ID = "vtk-formal-surface-v1" as const

export const EXPORT_NIFTI_GZ_MEDIA_TYPE = "application/gzip" as const
export const EXPORT_NIFTI_RAW_MEDIA_TYPE = "application/octet-stream" as const
export const EXPORT_DICOM_SEG_MEDIA_TYPE = "application/dicom" as const
export const EXPORT_MANIFEST_JSON_MEDIA_TYPE = "application/json" as const

export const ExportFormatSchema = z.enum([
  EXPORT_NIFTI_FORMAT_ID,
  EXPORT_VOLUME_NIFTI_FORMAT_ID,
  EXPORT_SEG_FORMAT_ID,
  EXPORT_MESH_FORMAT_ID,
])
export type ExportFormat = z.infer<typeof ExportFormatSchema>

export const ExportApprovalStateSchema = z.enum([
  "approved",
  "candidate-pending-review",
  "rejected",
  "unapproved-reference",
  "historical-superseded",
])
export type ExportApprovalState = z.infer<typeof ExportApprovalStateSchema>

export const ExportReviewSummarySchema = z.looseObject({
  status: z.enum(["none", "pending", "approved", "rejected"]),
  reviewId: SafeIdSchema.nullable(),
  submittedAt: z.iso.datetime().nullable(),
  decidedAt: z.iso.datetime().nullable(),
})
export type ExportReviewSummary = z.infer<typeof ExportReviewSummarySchema>

export const ExportApprovalStatusSchema = z.looseObject({
  status: ExportApprovalStateSchema,
  approvedHead: ArtifactRefSchema.nullable(),
  isPinnedRevisionApproved: z.boolean(),
  isHistorical: z.boolean(),
  latestRevision: z.number().int().min(1),
  reviewSummary: ExportReviewSummarySchema,
})
export type ExportApprovalStatus = z.infer<typeof ExportApprovalStatusSchema>

export const ExportFileRoleSchema = z.enum([
  "nifti-segment-mask",
  "nifti-label-manifest",
  "nifti-volume",
  "nifti-volume-manifest",
  "dicom-binary-seg",
  "dicom-seg-manifest",
  "formal-surface-vtp",
  "formal-surface-manifest",
])
export type ExportFileRole = z.infer<typeof ExportFileRoleSchema>

export const ExportFileEntrySchema = z.looseObject({
  fileName: SafeRelativePathSchema,
  role: ExportFileRoleSchema,
  asset: AssetRefSchema,
  segmentId: SafeIdSchema.optional(),
  segmentNumber: z.number().int().min(1).optional(),
})
export type ExportFileEntry = z.infer<typeof ExportFileEntrySchema>

export const ExportSourceSegmentationSummarySchema = z.looseObject({
  ref: ArtifactRefSchema,
  name: SafePublicStringSchema,
  sourceFormat: z.enum(["dicom-seg", "nifti"]),
  contentSha256: Sha256HexSchema,
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})
export type ExportSourceSegmentationSummary = z.infer<
  typeof ExportSourceSegmentationSummarySchema
>

export const ExportSourceVolumeSummarySchema = z.looseObject({
  ref: ArtifactRefSchema,
  sourceFormat: z.enum(["dicom-ct", "nifti", "generic-volume"]),
  studyInstanceUid: z.string().min(1).optional(),
  seriesInstanceUid: z.string().min(1).optional(),
  frameOfReferenceUid: z.string().min(1).optional(),
  intensityUnit: z.string().min(1).nullable().optional(),
})
export type ExportSourceVolumeSummary = z.infer<
  typeof ExportSourceVolumeSummarySchema
>

export const ExportProvenanceBlockSchema = z.looseObject({
  operationId: SafeIdSchema,
  operationVersion: z.string().min(1),
  engineVersion: z.string().min(1),
  parametersHash: Sha256HexSchema,
  actorId: SafeIdSchema,
  exportedAt: z.iso.datetime(),
  sourceProvenance: ProvenanceSchema,
})
export type ExportProvenanceBlock = z.infer<typeof ExportProvenanceBlockSchema>

// --- 1. NIfTI Per-Object Export Contracts (`export.nifti`) ---

export const NiftiExportCompressionSchema = z.enum(["gzip", "none"])
export type NiftiExportCompression = z.infer<typeof NiftiExportCompressionSchema>

export const NiftiExportVersionSchema = z.enum(["nifti-1", "nifti-2"])
export type NiftiExportVersion = z.infer<typeof NiftiExportVersionSchema>

export const ExportNiftiInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  segmentation: ArtifactRefSchema.describe(
    "Pinned segmentation artifact reference ({ id, revision }) to export (historical or current).",
  ),
  segmentIds: z
    .array(SafeIdSchema)
    .min(1)
    .max(256)
    .optional()
    .describe(
      "Optional subset of segmentIds to export; omit to export all segments in the pinned revision.",
    ),
  compression: NiftiExportCompressionSchema.optional()
    .default("gzip")
    .describe('NIfTI compression mode: "gzip" (.nii.gz, default) or "none" (.nii).'),
  niftiVersion: NiftiExportVersionSchema.optional()
    .default("nifti-1")
    .describe('NIfTI header version: "nifti-1" (default) or "nifti-2".'),
  exportId: SafeIdSchema.optional().describe(
    "Optional explicit export bundle identifier.",
  ),
})
export type ExportNiftiInput = z.infer<typeof ExportNiftiInputSchema>

export const NiftiExportedSegmentEntrySchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  description: SafePublicStringSchema.optional(),
  colorRgb: RgbColorSchema.optional(),
  partitionGroup: SafePublicStringSchema.optional(),
  algorithmType: SafePublicStringSchema.optional(),
  algorithmName: SafePublicStringSchema.optional(),
  segmentedPropertyCategory: DicomCodedEntrySchema.optional(),
  segmentedPropertyType: DicomCodedEntrySchema.optional(),
  fileName: SafeRelativePathSchema,
  assetId: SafeIdSchema.optional(),
  sha256: Sha256HexSchema,
  byteLength: z.number().int().positive(),
  compression: NiftiExportCompressionSchema,
  niftiVersion: NiftiExportVersionSchema,
  dtype: z.literal("uint8"),
  empty: z.boolean(),
  voxelCount: z.number().int().nonnegative(),
  volumeMm3: z.number().finite().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  nonEmptySliceCount: z.number().int().nonnegative(),
  nonEmptySlices: z.array(z.number().int().nonnegative()),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
  verifiedXorVoxels: z.literal(0),
  verifiedCornerMaxDeltaMm: z.number().finite().nonnegative(),
})
export type NiftiExportedSegmentEntry = z.infer<
  typeof NiftiExportedSegmentEntrySchema
>

export const NiftiExportSpatialSummarySchema = z.looseObject({
  coordinateSystem: z.literal("LPS"),
  niftiCoordinateSystem: z.literal("RAS+"),
  rasToLpsConversion: z.literal("diag(-1,-1,1,1)"),
  unit: z.literal("mm"),
  frameId: z.string().min(1),
  dicomFrameOfReferenceUID: z.string().min(1).optional(),
  dimensionsXYZ: DimensionsXYZSchema,
  voxelToWorld: AffineMatrix4x4Schema,
  voxelToWorldRas: AffineMatrix4x4Schema,
  spacingMm: Vec3Schema,
  hasShear: z.boolean(),
  qformCode: z.number().int().nonnegative(),
  sformCode: z.number().int().min(1),
  qformOmittedDueToShear: z.boolean(),
})
export type NiftiExportSpatialSummary = z.infer<
  typeof NiftiExportSpatialSummarySchema
>

export const NiftiLabelManifestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  format: z.literal(EXPORT_NIFTI_FORMAT_ID),
  exportId: SafeIdSchema,
  nonClinicalNotice: SafePublicTextSchema,
  sourceSegmentation: ExportSourceSegmentationSummarySchema,
  sourceVolume: ExportSourceVolumeSummarySchema,
  approvalStatus: ExportApprovalStatusSchema,
  spatial: NiftiExportSpatialSummarySchema,
  overlapPolicy: z.literal("allow-overlap"),
  segmentCount: z.number().int().min(1),
  segments: z.array(NiftiExportedSegmentEntrySchema).min(1),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  provenance: ExportProvenanceBlockSchema,
})
export type NiftiLabelManifest = z.infer<typeof NiftiLabelManifestSchema>

export const ExportNiftiOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  exportId: SafeIdSchema,
  format: z.literal(EXPORT_NIFTI_FORMAT_ID),
  nonClinicalNotice: SafePublicTextSchema,
  sourceSegmentation: ArtifactRefSchema,
  sourceVolume: ArtifactRefSchema,
  approvalStatus: ExportApprovalStatusSchema,
  spatial: NiftiExportSpatialSummarySchema,
  manifestAsset: AssetRefSchema,
  files: z.array(ExportFileEntrySchema).min(2),
  manifest: NiftiLabelManifestSchema,
  exportedAt: z.iso.datetime(),
})
export type ExportNiftiOutput = z.infer<typeof ExportNiftiOutputSchema>

// --- 2. Verified DICOM BINARY SEG Export Contracts (`export.seg`) ---

export const ExportSegInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  segmentation: ArtifactRefSchema.describe(
    "Pinned segmentation artifact reference ({ id, revision }) bound to a DICOM CT volume.",
  ),
  segmentIds: z
    .array(SafeIdSchema)
    .min(1)
    .max(256)
    .optional()
    .describe(
      "Optional subset of segmentIds to export; omit to export all segments in the pinned revision.",
    ),
  omitEmptyFrames: z
    .boolean()
    .optional()
    .default(true)
    .describe(
      "Omit empty slices as sparse DICOM SEG frames (default true). If all exported segments are empty, emits 1 zero-filled reference frame on z=0 with emptyFallbackFrame=true.",
    ),
  seriesDescription: SafePublicStringSchema.max(64)
    .optional()
    .describe("Optional DICOM SeriesDescription override (max 64 chars, no local paths)."),
  exportId: SafeIdSchema.optional().describe(
    "Optional explicit export bundle identifier.",
  ),
})
export type ExportSegInput = z.infer<typeof ExportSegInputSchema>

export const DicomSegExportedSegmentEntrySchema = z.looseObject({
  segmentId: SafeIdSchema,
  sourceSegmentNumber: z.number().int().min(1),
  exportedSegmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  description: SafePublicStringSchema.optional(),
  colorRgb: RgbColorSchema.optional(),
  recommendedDisplayCIELab: z.tuple([
    z.number().int().min(0).max(65535),
    z.number().int().min(0).max(65535),
    z.number().int().min(0).max(65535),
  ]),
  algorithmType: SafePublicStringSchema,
  algorithmName: SafePublicStringSchema.optional(),
  segmentedPropertyCategory: DicomCodedEntrySchema,
  segmentedPropertyType: DicomCodedEntrySchema,
  empty: z.boolean(),
  voxelCount: z.number().int().nonnegative(),
  volumeMm3: z.number().finite().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  nonEmptySliceCount: z.number().int().nonnegative(),
  nonEmptySlices: z.array(z.number().int().nonnegative()),
  emittedFrameCount: z.number().int().nonnegative(),
  zeroFilledSliceCount: z.number().int().nonnegative(),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
  verifiedXorVoxels: z.literal(0),
})
export type DicomSegExportedSegmentEntry = z.infer<
  typeof DicomSegExportedSegmentEntrySchema
>

export const DicomSegMetadataSummarySchema = z.looseObject({
  sopClassUid: z.literal("1.2.840.10008.5.1.4.1.1.66.4"),
  transferSyntaxUid: z.literal("1.2.840.10008.1.2.1"),
  segmentationType: z.literal("BINARY"),
  bitsAllocated: z.literal(1),
  bitsStored: z.literal(1),
  highBit: z.literal(0),
  studyInstanceUid: z.string().min(1),
  seriesInstanceUid: z.string().min(1),
  sopInstanceUid: z.string().min(1),
  frameOfReferenceUid: z.string().min(1),
  referencedCtSeriesInstanceUid: z.string().min(1),
  referencedCtInstanceCount: z.number().int().min(1),
  rows: z.number().int().min(1),
  columns: z.number().int().min(1),
  numberOfFrames: z.number().int().min(1),
  omitEmptyFrames: z.boolean(),
  emptyFallbackFrame: z.boolean(),
  seriesDescription: SafePublicStringSchema,
})
export type DicomSegMetadataSummary = z.infer<typeof DicomSegMetadataSummarySchema>

export const DicomSegExportManifestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  format: z.literal(EXPORT_SEG_FORMAT_ID),
  exportId: SafeIdSchema,
  nonClinicalNotice: SafePublicTextSchema,
  sourceSegmentation: ExportSourceSegmentationSummarySchema,
  sourceVolume: ExportSourceVolumeSummarySchema,
  approvalStatus: ExportApprovalStatusSchema,
  dicom: DicomSegMetadataSummarySchema,
  spatial: z.looseObject({
    coordinateSystem: z.literal("LPS"),
    unit: z.literal("mm"),
    frameId: z.string().min(1),
    dicomFrameOfReferenceUID: z.string().min(1),
    regularGrid: RegularGridSchema,
    imageOrientationPatient: z.array(z.number().finite()).length(6),
    pixelSpacingMm: z.tuple([
      z.number().finite().positive(),
      z.number().finite().positive(),
    ]),
    sliceSpacingMm: z.number().finite().positive(),
  }),
  overlapPolicy: z.literal("allow-overlap"),
  segmentCount: z.number().int().min(1),
  segments: z.array(DicomSegExportedSegmentEntrySchema).min(1),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  dicomFile: z.looseObject({
    fileName: SafeRelativePathSchema,
    assetId: SafeIdSchema.optional(),
    sha256: Sha256HexSchema,
    byteLength: z.number().int().positive(),
    mediaType: z.literal(EXPORT_DICOM_SEG_MEDIA_TYPE),
  }),
  provenance: ExportProvenanceBlockSchema,
})
export type DicomSegExportManifest = z.infer<typeof DicomSegExportManifestSchema>

export const ExportSegOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  exportId: SafeIdSchema,
  format: z.literal(EXPORT_SEG_FORMAT_ID),
  nonClinicalNotice: SafePublicTextSchema,
  sourceSegmentation: ArtifactRefSchema,
  sourceVolume: ArtifactRefSchema,
  approvalStatus: ExportApprovalStatusSchema,
  dicomAsset: AssetRefSchema,
  manifestAsset: AssetRefSchema,
  files: z.array(ExportFileEntrySchema).min(2),
  manifest: DicomSegExportManifestSchema,
  exportedAt: z.iso.datetime(),
})
export type ExportSegOutput = z.infer<typeof ExportSegOutputSchema>

// --- 3. Formal Surface Export Contracts (`export.mesh`) ---

export const ExportMeshInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  mesh: ArtifactRefSchema.describe(
    'Pinned formal 3D surface mesh artifact reference ({ id, revision }). Preview meshes ("preview") are rejected.',
  ),
  exportId: SafeIdSchema.optional().describe(
    "Optional explicit export bundle identifier.",
  ),
})
export type ExportMeshInput = z.infer<typeof ExportMeshInputSchema>

export const FormalSurfaceSimplificationMetricsSchema = z.looseObject({
  isSimplifiedOrSmoothed: z.boolean(),
  parameters: MeshParametersSchema,
  errorMeasurementMethod: z.enum([
    "exact-zero-unsimplified",
    "vtk-cell-locator-vs-raw-flying-edges",
    "volume-delta-only",
  ]),
  maxSimplificationErrorMm: z.number().finite().nonnegative().nullable(),
  meanSimplificationErrorMm: z.number().finite().nonnegative().nullable(),
  rmsSimplificationErrorMm: z.number().finite().nonnegative().nullable(),
  rawReferenceVertexCount: z.number().int().nonnegative().nullable(),
  rawReferenceTriangleCount: z.number().int().nonnegative().nullable(),
  vertexReductionRatio: z.number().finite().nullable(),
  triangleReductionRatio: z.number().finite().nullable(),
  enclosedVolumeDeltaMm3: z.number().finite(),
  enclosedVolumeRelativeErrorPct: z.number().finite().nullable(),
  volumeMeasurementNote: SafePublicTextSchema,
})
export type FormalSurfaceSimplificationMetrics = z.infer<
  typeof FormalSurfaceSimplificationMetricsSchema
>

export const FormalSurfaceExportManifestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  format: z.literal(EXPORT_MESH_FORMAT_ID),
  exportId: SafeIdSchema,
  nonClinicalNotice: SafePublicTextSchema,
  sourceMesh: z.looseObject({
    ref: ArtifactRefSchema,
    name: SafePublicStringSchema,
    meshRole: z.literal("formal"),
    contentSha256: Sha256HexSchema,
    surfaceSha256: Sha256HexSchema,
    cacheKeySha256: Sha256HexSchema,
  }),
  sourceSegmentation: z.looseObject({
    ref: ArtifactRefSchema,
    contentSha256: Sha256HexSchema,
    logicalDigestSha256: Sha256HexSchema,
    sourceLogicalMaskSha256: Sha256HexSchema,
    segmentId: SafeIdSchema,
    segmentNumber: z.number().int().min(1),
    label: SafePublicStringSchema,
  }),
  approvalStatus: ExportApprovalStatusSchema,
  spatial: z.looseObject({
    coordinateSystem: z.literal("LPS"),
    unit: z.literal("mm"),
    frameId: SafeIdSchema,
    dicomFrameOfReferenceUID: z.string().min(1).optional(),
    boundsLPS: MeshBoundsLPSTupleSchema,
    grid: RegularGridSchema,
  }),
  algorithm: z.looseObject({
    algorithmId: z.literal(SPATIAL_RECONSTRUCT_ALGORITHM_ID),
    algorithmVersion: z.string().min(1),
    vtkVersion: z.string().min(1),
    isovalue: z.literal(SPATIAL_RECONSTRUCT_ISOVALUE),
    boundaryPadVoxels: z.literal(SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS),
  }),
  simplification: FormalSurfaceSimplificationMetricsSchema,
  geometry: z.looseObject({
    vertexCount: z.number().int().min(1),
    triangleCount: z.number().int().min(1),
    degenerateTriangleCount: z.literal(0),
    surfaceAreaMm2: z.number().finite().nonnegative(),
    meshEnclosedVolumeMm3: z.number().finite().nonnegative(),
    sourceMaskVoxelCount: z.number().int().nonnegative(),
    sourceMaskVolumeMm3: z.number().finite().nonnegative(),
    sourceMaskVolumeMl: z.number().finite().nonnegative(),
    verifiedBoundsMaxDeltaMm: z.number().finite().nonnegative(),
  }),
  vtpFile: z.looseObject({
    fileName: SafeRelativePathSchema,
    assetId: SafeIdSchema.optional(),
    sha256: Sha256HexSchema,
    byteLength: z.number().int().positive(),
    mediaType: z.literal(SURFACE_VTP_MEDIA_TYPE),
    embeddedFieldDataKeys: z.array(z.string().min(1)).min(1),
  }),
  provenance: ExportProvenanceBlockSchema,
})
export type FormalSurfaceExportManifest = z.infer<
  typeof FormalSurfaceExportManifestSchema
>

export const ExportMeshOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  exportId: SafeIdSchema,
  format: z.literal(EXPORT_MESH_FORMAT_ID),
  nonClinicalNotice: SafePublicTextSchema,
  sourceMesh: ArtifactRefSchema,
  sourceSegmentation: ArtifactRefSchema,
  approvalStatus: ExportApprovalStatusSchema,
  vtpAsset: AssetRefSchema,
  manifestAsset: AssetRefSchema,
  files: z.array(ExportFileEntrySchema).min(2),
  manifest: FormalSurfaceExportManifestSchema,
  exportedAt: z.iso.datetime(),
})
export type ExportMeshOutput = z.infer<typeof ExportMeshOutputSchema>

// --- 4. Export Bundle Record & Inspect Contracts (`export.inspect`) ---

export const ExportBundleRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  exportId: SafeIdSchema,
  format: ExportFormatSchema,
  actorId: SafeIdSchema,
  sourceArtifact: ArtifactRefSchema,
  sourceSegmentation: ArtifactRefSchema.nullable(),
  segmentIds: z.array(SafeIdSchema),
  manifestFileName: SafeRelativePathSchema,
  manifestAsset: AssetRefSchema,
  files: z.array(ExportFileEntrySchema).min(2),
  approvalStatus: ExportApprovalStatusSchema,
  nonClinicalNotice: SafePublicTextSchema,
  manifest: z.record(z.string(), z.unknown()),
  exportedAt: z.iso.datetime(),
})
export type ExportBundleRecord = z.infer<typeof ExportBundleRecordSchema>

export const ExportInspectInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  exportId: SafeIdSchema.describe("Committed export bundle identifier to inspect."),
})
export type ExportInspectInput = z.infer<typeof ExportInspectInputSchema>

export const ExportInspectOutputSchema = ExportBundleRecordSchema
export type ExportInspectOutput = z.infer<typeof ExportInspectOutputSchema>

// --- 5. Python Worker Protocol Contracts for Export ---

export const WorkerExportSegmentInputSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  description: SafePublicStringSchema.optional(),
  colorRgb: RgbColorSchema.optional(),
  partitionGroup: SafePublicStringSchema.optional(),
  algorithmType: SafePublicStringSchema.optional(),
  algorithmName: SafePublicStringSchema.optional(),
  segmentedPropertyCategory: DicomCodedEntrySchema.optional(),
  segmentedPropertyType: DicomCodedEntrySchema.optional(),
  voxelCount: z.number().int().nonnegative(),
  volumeMm3: z.number().finite().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
  checkpointPayloadPath: z.string().min(1).nullable(),
  checkpointManifest: MaskCheckpointManifestSchema,
})
export type WorkerExportSegmentInput = z.infer<
  typeof WorkerExportSegmentInputSchema
>

export const WorkerExportNiftiPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  exportId: SafeIdSchema,
  grid: RegularGridSchema,
  compression: NiftiExportCompressionSchema,
  niftiVersion: NiftiExportVersionSchema,
  sourceSegmentation: ExportSourceSegmentationSummarySchema,
  sourceVolume: ExportSourceVolumeSummarySchema,
  approvalStatus: ExportApprovalStatusSchema,
  nonClinicalNotice: SafePublicTextSchema,
  provenance: ExportProvenanceBlockSchema,
  segments: z.array(WorkerExportSegmentInputSchema).min(1).max(256),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  outputDir: z.string().min(1),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: WorkerResourceLimitsSchema.optional(),
})
export type WorkerExportNiftiPayload = z.infer<
  typeof WorkerExportNiftiPayloadSchema
>

export const WorkerExportStagedFileSchema = z.looseObject({
  fileName: SafeRelativePathSchema,
  role: ExportFileRoleSchema,
  sha256: Sha256HexSchema,
  byteLength: z.number().int().positive(),
  mediaType: z.string().min(1),
  segmentId: SafeIdSchema.optional(),
  segmentNumber: z.number().int().min(1).optional(),
})
export type WorkerExportStagedFile = z.infer<typeof WorkerExportStagedFileSchema>

export const WorkerExportNiftiDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  exportId: SafeIdSchema,
  spatial: NiftiExportSpatialSummarySchema,
  manifestFileName: SafeRelativePathSchema,
  manifestSha256: Sha256HexSchema,
  manifestByteLength: z.number().int().positive(),
  manifest: NiftiLabelManifestSchema,
  stagedFiles: z.array(WorkerExportStagedFileSchema).min(2),
})
export type WorkerExportNiftiData = z.infer<typeof WorkerExportNiftiDataSchema>

export const WorkerExportNiftiRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("export.nifti"),
  payload: WorkerExportNiftiPayloadSchema,
})

export const WorkerExportNiftiResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("export.nifti"),
  result: WorkerExportNiftiDataSchema,
})

export const WorkerExportSegTargetCtSchema = z.looseObject({
  studyInstanceUid: z.string().min(1),
  seriesInstanceUid: z.string().min(1),
  frameOfReferenceUid: z.string().min(1),
  regularGrid: RegularGridSchema,
  slices: z.array(WorkerTargetCtSliceGeometrySchema).min(2),
})
export type WorkerExportSegTargetCt = z.infer<typeof WorkerExportSegTargetCtSchema>

export const WorkerExportSegPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  exportId: SafeIdSchema,
  targetCt: WorkerExportSegTargetCtSchema,
  omitEmptyFrames: z.boolean(),
  seriesDescription: SafePublicStringSchema.max(64).optional(),
  sourceSegmentation: ExportSourceSegmentationSummarySchema,
  sourceVolume: ExportSourceVolumeSummarySchema,
  approvalStatus: ExportApprovalStatusSchema,
  nonClinicalNotice: SafePublicTextSchema,
  provenance: ExportProvenanceBlockSchema,
  segments: z.array(WorkerExportSegmentInputSchema).min(1).max(256),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  outputDir: z.string().min(1),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: WorkerResourceLimitsSchema.optional(),
})
export type WorkerExportSegPayload = z.infer<typeof WorkerExportSegPayloadSchema>

export const WorkerExportSegDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  exportId: SafeIdSchema,
  dicomFileName: SafeRelativePathSchema,
  dicomSha256: Sha256HexSchema,
  dicomByteLength: z.number().int().positive(),
  manifestFileName: SafeRelativePathSchema,
  manifestSha256: Sha256HexSchema,
  manifestByteLength: z.number().int().positive(),
  manifest: DicomSegExportManifestSchema,
  stagedFiles: z.array(WorkerExportStagedFileSchema).min(2),
})
export type WorkerExportSegData = z.infer<typeof WorkerExportSegDataSchema>

export const WorkerExportSegRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("export.seg"),
  payload: WorkerExportSegPayloadSchema,
})

export const WorkerExportSegResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("export.seg"),
  result: WorkerExportSegDataSchema,
})

export const WorkerExportMeshPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  exportId: SafeIdSchema,
  sourceMesh: z.looseObject({
    ref: ArtifactRefSchema,
    name: SafePublicStringSchema,
    meshRole: z.literal("formal"),
    contentSha256: Sha256HexSchema,
    surfaceSha256: Sha256HexSchema,
    cacheKeySha256: Sha256HexSchema,
    vtpPath: z.string().min(1),
    expectedVtpSha256: Sha256HexSchema,
    expectedVertexCount: z.number().int().min(1),
    expectedTriangleCount: z.number().int().min(1),
    expectedBoundsLPS: MeshBoundsLPSTupleSchema,
    surfaceAreaMm2: z.number().finite().nonnegative(),
    meshEnclosedVolumeMm3: z.number().finite().nonnegative(),
    sourceMaskVoxelCount: z.number().int().nonnegative(),
    sourceMaskVolumeMm3: z.number().finite().nonnegative(),
    sourceMaskVolumeMl: z.number().finite().nonnegative(),
    volumeMeasurementNote: SafePublicTextSchema,
    algorithmId: z.literal(SPATIAL_RECONSTRUCT_ALGORITHM_ID),
    algorithmVersion: z.string().min(1),
    vtkVersion: z.string().min(1),
    isovalue: z.literal(SPATIAL_RECONSTRUCT_ISOVALUE),
    boundaryPadVoxels: z.literal(SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS),
    parameters: MeshParametersSchema,
  }),
  sourceSegmentation: z.looseObject({
    ref: ArtifactRefSchema,
    contentSha256: Sha256HexSchema,
    logicalDigestSha256: Sha256HexSchema,
    sourceLogicalMaskSha256: Sha256HexSchema,
    segmentId: SafeIdSchema,
    segmentNumber: z.number().int().min(1),
    label: SafePublicStringSchema,
    checkpointPayloadPath: z.string().min(1).nullable().optional(),
    checkpointManifest: MaskCheckpointManifestSchema.optional(),
  }),
  grid: RegularGridSchema,
  approvalStatus: ExportApprovalStatusSchema,
  nonClinicalNotice: SafePublicTextSchema,
  provenance: ExportProvenanceBlockSchema,
  outputDir: z.string().min(1),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: WorkerResourceLimitsSchema.optional(),
})
export type WorkerExportMeshPayload = z.infer<typeof WorkerExportMeshPayloadSchema>

export const WorkerExportMeshDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  exportId: SafeIdSchema,
  vtpFileName: SafeRelativePathSchema,
  vtpSha256: Sha256HexSchema,
  vtpByteLength: z.number().int().positive(),
  manifestFileName: SafeRelativePathSchema,
  manifestSha256: Sha256HexSchema,
  manifestByteLength: z.number().int().positive(),
  manifest: FormalSurfaceExportManifestSchema,
  stagedFiles: z.array(WorkerExportStagedFileSchema).min(2),
})
export type WorkerExportMeshData = z.infer<typeof WorkerExportMeshDataSchema>

export const WorkerExportMeshRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("export.mesh"),
  payload: WorkerExportMeshPayloadSchema,
})

export const WorkerExportMeshResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("export.mesh"),
  result: WorkerExportMeshDataSchema,
})

// --- 6. Lossless Volume NIfTI Export Contracts (`export.volumeNifti`) ---

export const ExportVolumeNiftiInputSchema = z
  .looseObject({
    schemaVersion: z
      .literal(SCHEMA_VERSION)
      .optional()
      .default(SCHEMA_VERSION)
      .describe("Contract schema version (1)."),
    volume: ArtifactRefSchema.describe(
      "Pinned volume artifact reference ({ id, revision }) to export as lossless NIfTI.",
    ),
    compression: NiftiExportCompressionSchema.optional().describe(
      'NIfTI compression mode: "gzip" (.nii.gz, default) or "none" (.nii).',
    ),
    gzip: z
      .boolean()
      .optional()
      .describe("Convenience boolean for gzip compression (default true when compression is omitted)."),
    niftiVersion: NiftiExportVersionSchema.optional()
      .default("nifti-1")
      .describe('NIfTI header version: "nifti-1" (default) or "nifti-2".'),
    exportId: SafeIdSchema.optional().describe(
      "Optional explicit export bundle identifier.",
    ),
  })
  .superRefine((input, ctx) => {
    if (
      (input.compression === "none" && input.gzip === true) ||
      (input.compression === "gzip" && input.gzip === false)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["compression"],
        message:
          'Conflicting "compression" and "gzip" flags: do not combine compression="none" with gzip=true or compression="gzip" with gzip=false.',
      })
    }
  })
export type ExportVolumeNiftiInput = z.infer<typeof ExportVolumeNiftiInputSchema>

export const VolumeNiftiExportManifestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  format: z.literal(EXPORT_VOLUME_NIFTI_FORMAT_ID),
  exportId: SafeIdSchema,
  nonClinicalNotice: SafePublicTextSchema,
  sourceVolume: ExportSourceVolumeSummarySchema,
  approvalStatus: ExportApprovalStatusSchema,
  spatial: NiftiExportSpatialSummarySchema,
  dtype: VoxelDtypeSchema,
  sclSlope: z.number().finite(),
  sclIntercept: z.number().finite(),
  calMin: z.number().finite().nullable(),
  calMax: z.number().finite().nullable(),
  modality: SafePublicTextSchema.max(32).nullable(),
  intensityUnit: SafePublicTextSchema.max(64).nullable(),
  niftiFile: z.looseObject({
    fileName: SafeRelativePathSchema,
    assetId: SafeIdSchema.optional(),
    sha256: Sha256HexSchema,
    byteLength: z.number().int().positive(),
    mediaType: z.string().min(1),
    compression: NiftiExportCompressionSchema,
    niftiVersion: NiftiExportVersionSchema,
    verifiedCornerMaxDeltaMm: z.number().finite().nonnegative(),
    verifiedExactVoxelParity: z.literal(true),
  }),
  provenance: ExportProvenanceBlockSchema,
})
export type VolumeNiftiExportManifest = z.infer<
  typeof VolumeNiftiExportManifestSchema
>

export const ExportVolumeNiftiOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  exportId: SafeIdSchema,
  format: z.literal(EXPORT_VOLUME_NIFTI_FORMAT_ID),
  nonClinicalNotice: SafePublicTextSchema,
  sourceVolume: ArtifactRefSchema,
  approvalStatus: ExportApprovalStatusSchema,
  spatial: NiftiExportSpatialSummarySchema,
  niftiAsset: AssetRefSchema,
  manifestAsset: AssetRefSchema,
  files: z.array(ExportFileEntrySchema).min(2),
  manifest: VolumeNiftiExportManifestSchema,
  exportedAt: z.iso.datetime(),
})
export type ExportVolumeNiftiOutput = z.infer<
  typeof ExportVolumeNiftiOutputSchema
>

export const WorkerExportVolumeNiftiPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  exportId: SafeIdSchema,
  volumeBinaryPath: z.string().min(1),
  grid: RegularGridSchema,
  compression: NiftiExportCompressionSchema,
  niftiVersion: NiftiExportVersionSchema,
  rescaleSlope: z.number().finite().optional(),
  rescaleIntercept: z.number().finite().optional(),
  sliceRescale: z
    .array(
      z.looseObject({
        zIndex: z.number().int().nonnegative(),
        slope: z.number().finite(),
        intercept: z.number().finite(),
      }),
    )
    .optional(),
  calMin: z.number().finite().nullable().optional(),
  calMax: z.number().finite().nullable().optional(),
  modality: SafePublicTextSchema.max(32).nullable().optional(),
  intensityUnit: SafePublicTextSchema.max(64).nullable().optional(),
  sourceVolume: ExportSourceVolumeSummarySchema,
  approvalStatus: ExportApprovalStatusSchema,
  nonClinicalNotice: SafePublicTextSchema,
  provenance: ExportProvenanceBlockSchema,
  outputDir: z.string().min(1),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: WorkerResourceLimitsSchema.optional(),
})
export type WorkerExportVolumeNiftiPayload = z.infer<
  typeof WorkerExportVolumeNiftiPayloadSchema
>

export const WorkerExportVolumeNiftiDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  exportId: SafeIdSchema,
  spatial: NiftiExportSpatialSummarySchema,
  niftiFileName: SafeRelativePathSchema,
  niftiSha256: Sha256HexSchema,
  niftiByteLength: z.number().int().positive(),
  manifestFileName: SafeRelativePathSchema,
  manifestSha256: Sha256HexSchema,
  manifestByteLength: z.number().int().positive(),
  manifest: VolumeNiftiExportManifestSchema,
  stagedFiles: z.array(WorkerExportStagedFileSchema).min(2),
})
export type WorkerExportVolumeNiftiData = z.infer<
  typeof WorkerExportVolumeNiftiDataSchema
>

export const WorkerExportVolumeNiftiRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("export.volumeNifti"),
  payload: WorkerExportVolumeNiftiPayloadSchema,
})

export const WorkerExportVolumeNiftiResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("export.volumeNifti"),
  result: WorkerExportVolumeNiftiDataSchema,
})
