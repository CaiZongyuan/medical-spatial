import { z } from "zod"
import {
  SafeRelativePathSchema,
  SegmentOverlapRelationSchema,
  Sha256HexSchema,
  VoxelIndexXYZSchema,
} from "./dicom-decode.js"
import { SafeUploadFileNameSchema } from "./io-ct.js"
import {
  MaskBboxXYZHalfOpenSchema,
  MaskCheckpointManifestSchema,
  SafePublicStringSchema,
} from "./mask-checkpoint.js"
import {
  AffineMatrix4x4Schema,
  ArtifactRefSchema,
  AssetRefSchema,
  DimensionsXYZSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  SpatialReferenceSchema,
  Vec3Schema,
} from "./spatial.js"
import { ProvenanceSchema, SafeIdSchema } from "./store.js"

// --- DICOM Coded Entry & Source Traceability ---

export const DicomCodedEntrySchema = z.looseObject({
  codeValue: SafePublicStringSchema,
  codingSchemeDesignator: SafePublicStringSchema,
  codeMeaning: SafePublicStringSchema,
  codingSchemeVersion: SafePublicStringSchema.optional(),
})

export type DicomCodedEntry = z.infer<typeof DicomCodedEntrySchema>

export const SegmentationFrameReferenceSchema = z.looseObject({
  frameIndex: z.number().int().nonnegative(),
  ctSliceIndex: z.number().int().nonnegative(),
  referencedSopInstanceUid: z.string().min(1),
  imagePositionPatient: Vec3Schema,
  positionErrorMm: z.number().finite().nonnegative(),
  nonZeroVoxelCount: z.number().int().nonnegative(),
})

export type SegmentationFrameReference = z.infer<
  typeof SegmentationFrameReferenceSchema
>

export const DicomSourceSegmentationTypeSchema = z.enum([
  "BINARY",
  "LABELMAP",
  "FRACTIONAL",
])

export type DicomSourceSegmentationType = z.infer<
  typeof DicomSourceSegmentationTypeSchema
>

export const SegmentationSourceMetadataSchema = z.looseObject({
  sopInstanceUid: z.string().min(1),
  seriesInstanceUid: z.string().min(1),
  studyInstanceUid: z.string().min(1),
  frameOfReferenceUid: z.string().min(1),
  transferSyntaxUid: z.string().min(1),
  segmentationType: z.literal("BINARY"),
  sourceSegmentationType: DicomSourceSegmentationTypeSchema.optional(),
  fractionalThreshold: z.number().finite().gt(0).lte(1).optional(),
  maximumFractionalValue: z.number().int().positive().optional(),
  frameCount: z.number().int().nonnegative(),
  sourceFileName: SafeUploadFileNameSchema,
  sourceSha256: Sha256HexSchema,
  sourceByteLength: z.number().int().positive(),
  rawAsset: AssetRefSchema,
})

export type SegmentationSourceMetadata = z.infer<
  typeof SegmentationSourceMetadataSchema
>

// --- Per-Segment & Overlap Metadata ---

export const SegmentationSegmentRecordSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  description: SafePublicStringSchema.optional(),
  algorithmType: SafePublicStringSchema.optional(),
  algorithmName: SafePublicStringSchema.optional(),
  segmentedPropertyCategory: DicomCodedEntrySchema.optional(),
  segmentedPropertyType: DicomCodedEntrySchema.optional(),
  voxelCount: z.number().int().nonnegative(),
  volumeMm3: z.number().finite().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  nonEmptySlices: z.array(z.number().int().nonnegative()),
  nonEmptySliceCount: z.number().int().nonnegative(),
  referencedFrameCount: z.number().int().nonnegative(),
  zeroFilledSliceCount: z.number().int().nonnegative(),
  sliceDigestsSha256: z.array(Sha256HexSchema),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
  checkpointAssetId: SafeIdSchema.nullable(),
  checkpointAsset: AssetRefSchema.nullable(),
  checkpointIndex: MaskCheckpointManifestSchema,
  sourceFrameCount: z.number().int().nonnegative(),
  sourceSopReferences: z.array(SegmentationFrameReferenceSchema),
})

export type SegmentationSegmentRecord = z.infer<
  typeof SegmentationSegmentRecordSchema
>

export const SegmentationOverlapEntrySchema = z.looseObject({
  segmentIds: z.tuple([SafeIdSchema, SafeIdSchema]),
  segmentNumbers: z.tuple([z.number().int().min(1), z.number().int().min(1)]),
  segmentLabels: z.tuple([SafePublicStringSchema, SafePublicStringSchema]),
  overlapVoxelCount: z.number().int().nonnegative(),
  overlapVolumeMm3: z.number().finite().nonnegative(),
  overlapVolumeMl: z.number().finite().nonnegative(),
  relation: SegmentOverlapRelationSchema,
})

export type SegmentationOverlapEntry = z.infer<
  typeof SegmentationOverlapEntrySchema
>

// --- Segmentation Artifact Payload ---

export const SegmentationSourceNiftiSummarySchema = z.looseObject({
  referenceVolume: ArtifactRefSchema,
  segmentCount: z.number().int().min(1),
  sourceFiles: z.array(SafeUploadFileNameSchema).min(1),
})

export type SegmentationSourceNiftiSummary = z.infer<
  typeof SegmentationSourceNiftiSummarySchema
>

export const SegmentationPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("segmentation"),
  sourceFormat: z.enum(["dicom-seg", "nifti"]).optional(),
  targetVolume: ArtifactRefSchema,
  grid: RegularGridSchema,
  regularGrid: RegularGridSchema,
  overlapPolicy: z.literal("allow-overlap"),
  approvedHead: ArtifactRefSchema.nullable(),
  referenceStatus: z.enum(["unapproved-reference", "approved"]),
  sourceSeg: SegmentationSourceMetadataSchema.nullable(),
  sourceNifti: SegmentationSourceNiftiSummarySchema.optional(),
  segmentCount: z.number().int().min(1),
  segments: z.array(SegmentationSegmentRecordSchema).min(1),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})

export type SegmentationPayload = z.infer<typeof SegmentationPayloadSchema>

// --- Operation Contracts: segmentation.import ---

export const SegmentationImportDirectorySourceSchema = z
  .looseObject({
    kind: z.literal("directory"),
    path: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        "Authorized local filesystem path to a multi-frame DICOM SEG file or a directory containing it.",
      ),
    directoryPath: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe("Alias for path matching study.import directory source syntax."),
  })
  .refine(
    (src) =>
      Boolean(src.path?.trim()) || Boolean(src.directoryPath?.trim()),
    {
      message:
        'Directory source must specify a non-empty "path" (or "directoryPath").',
    },
  )

export type SegmentationImportDirectorySource = z.infer<
  typeof SegmentationImportDirectorySourceSchema
>

export const SegmentationImportUploadSourceSchema = z.looseObject({
  kind: z.literal("upload"),
  uploadId: SafeIdSchema.describe(
    "Active uploadSessionId staged via POST /v1/uploads.",
  ),
  fileName: SafeUploadFileNameSchema.optional().describe(
    "Optional staged file basename when the upload session contains multiple files.",
  ),
})

export type SegmentationImportUploadSource = z.infer<
  typeof SegmentationImportUploadSourceSchema
>

export const SegmentationImportUploadSessionSourceSchema = z.looseObject({
  kind: z.literal("uploadSession"),
  uploadSessionId: SafeIdSchema.describe(
    "Active uploadSessionId staged via POST /v1/uploads.",
  ),
  fileName: SafeUploadFileNameSchema.optional().describe(
    "Optional staged file basename when the upload session contains multiple files.",
  ),
})

export type SegmentationImportUploadSessionSource = z.infer<
  typeof SegmentationImportUploadSessionSourceSchema
>

export const SegmentationImportSourceSchema = z.discriminatedUnion("kind", [
  SegmentationImportDirectorySourceSchema,
  SegmentationImportUploadSourceSchema,
  SegmentationImportUploadSessionSourceSchema,
])

export type SegmentationImportSource = z.infer<
  typeof SegmentationImportSourceSchema
>

export const SegmentationImportInputSchema = z.looseObject({
  volume: ArtifactRefSchema.describe(
    "Pinned target CT volume artifact reference ({ id, revision }).",
  ),
  source: SegmentationImportSourceSchema.describe(
    "SEG input source: an authorized local file/directory or an active upload session.",
  ),
  fractionalThreshold: z
    .number()
    .finite()
    .gt(0)
    .lte(1)
    .optional()
    .describe(
      "Explicit normalized threshold in (0, 1] required when importing a DICOM FRACTIONAL SEG (applied against MaximumFractionalValue).",
    ),
  name: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe("Optional human-readable display name for the segmentation."),
  segmentationArtifactId: SafeIdSchema.optional().describe(
    "Optional explicit artifact ID for the imported segmentation artifact.",
  ),
})

export type SegmentationImportInput = z.infer<
  typeof SegmentationImportInputSchema
>

export const SegmentationImportOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  segmentation: ArtifactRefSchema,
  targetVolume: ArtifactRefSchema,
  approvedHead: ArtifactRefSchema.nullable(),
  regularGrid: RegularGridSchema,
  sourceSeg: SegmentationSourceMetadataSchema,
  segmentCount: z.number().int().min(1),
  segments: z.array(SegmentationSegmentRecordSchema).min(1),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})

export type SegmentationImportOutput = z.infer<
  typeof SegmentationImportOutputSchema
>

// --- Operation Contracts: segmentation.inspect ---

export const SegmentationInspectInputSchema = z.looseObject({
  segmentation: ArtifactRefSchema.describe(
    "Pinned segmentation artifact reference ({ id, revision }).",
  ),
})

export type SegmentationInspectInput = z.infer<
  typeof SegmentationInspectInputSchema
>

export const SegmentationInspectOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  segmentation: ArtifactRefSchema,
  name: z.string().min(1),
  sourceFormat: z.enum(["dicom-seg", "nifti"]).optional(),
  targetVolume: ArtifactRefSchema,
  approvedHead: ArtifactRefSchema.nullable(),
  isApproved: z.boolean(),
  referenceLabel: z.enum(["reference-segmentation", "approved-segmentation"]),
  regularGrid: RegularGridSchema,
  spatial: SpatialReferenceSchema,
  sourceSeg: SegmentationSourceMetadataSchema.nullable(),
  sourceNifti: SegmentationSourceNiftiSummarySchema.optional(),
  segmentCount: z.number().int().min(1),
  segments: z.array(SegmentationSegmentRecordSchema).min(1),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
  contentSha256: Sha256HexSchema,
  sources: z.array(ArtifactRefSchema),
  assets: z.array(AssetRefSchema),
  provenance: ProvenanceSchema,
})

export type SegmentationInspectOutput = z.infer<
  typeof SegmentationInspectOutputSchema
>

// --- Operation Contracts: segmentation.readMask ---

export const MaskReadEncodingSchema = z.enum(["packed-lsb", "u8-base64"])
export type MaskReadEncoding = z.infer<typeof MaskReadEncodingSchema>

export const Bbox2dHalfOpenSchema = z
  .tuple([
    z.number().int().nonnegative(),
    z.number().int().min(1),
    z.number().int().nonnegative(),
    z.number().int().min(1),
  ])
  .superRefine((bbox, ctx) => {
    const [x0, x1, y0, y1] = bbox
    if (x1 <= x0 || y1 <= y0) {
      ctx.addIssue({
        code: "custom",
        message: "bbox2d must satisfy x0 < x1 and y0 < y1.",
      })
    }
  })

export type Bbox2dHalfOpen = z.infer<typeof Bbox2dHalfOpenSchema>

export const ZRangeHalfOpenSchema = z
  .tuple([z.number().int().nonnegative(), z.number().int().min(1)])
  .superRefine(([z0, z1], ctx) => {
    if (z1 <= z0) {
      ctx.addIssue({
        code: "custom",
        message: "zRange must satisfy zStart < zEnd.",
      })
    }
  })

export type ZRangeHalfOpen = z.infer<typeof ZRangeHalfOpenSchema>

export const SegmentationReadMaskInputSchema = z
  .looseObject({
    segmentation: ArtifactRefSchema.describe(
      "Pinned segmentation artifact reference ({ id, revision }).",
    ),
    segmentId: SafeIdSchema.optional().describe(
      "Stable segmentId within the segmentation revision.",
    ),
    segmentNumber: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Positive DICOM SegmentNumber within the segmentation revision."),
    zSlice: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Single zero-based global axial slice index."),
    zRange: ZRangeHalfOpenSchema.optional().describe(
      "Half-open global Z range [zStart, zEnd).",
    ),
    bbox2d: Bbox2dHalfOpenSchema.optional().describe(
      "Optional half-open 2D in-slice ROI [xStart, xEnd, yStart, yEnd].",
    ),
    roiIjk: MaskBboxXYZHalfOpenSchema.optional().describe(
      "Optional half-open 3D ROI [xStart, xEnd, yStart, yEnd, zStart, zEnd].",
    ),
    encoding: MaskReadEncodingSchema.optional()
      .default("packed-lsb")
      .describe(
        "Output bitmap encoding: 'packed-lsb' (row-padded LSB-first bit-packed) or 'u8-base64' ({0,1} uint8 bytes).",
      ),
  })
  .superRefine((input, ctx) => {
    if (input.segmentId === undefined && input.segmentNumber === undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'Specify either "segmentId" or "segmentNumber".',
      })
    }
    const zSpecCount =
      (input.zSlice !== undefined ? 1 : 0) +
      (input.zRange !== undefined ? 1 : 0) +
      (input.roiIjk !== undefined ? 1 : 0)
    if (zSpecCount !== 1) {
      ctx.addIssue({
        code: "custom",
        message:
          'Specify exactly one spatial Z selector: "zSlice", "zRange", or "roiIjk".',
      })
    }
    if (input.roiIjk !== undefined && input.bbox2d !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'Cannot combine "roiIjk" with "bbox2d".',
      })
    }
  })

export type SegmentationReadMaskInput = z.infer<
  typeof SegmentationReadMaskInputSchema
>

export const ReadMaskSliceDigestEntrySchema = z.looseObject({
  zIndex: z.number().int().nonnegative(),
  roiDigestSha256: Sha256HexSchema,
  fullSliceCanonicalDigestSha256: Sha256HexSchema,
  nonEmptyVoxelCount: z.number().int().nonnegative(),
})

export type ReadMaskSliceDigestEntry = z.infer<
  typeof ReadMaskSliceDigestEntrySchema
>

export const ReadMaskPhysicalMappingSchema = z.looseObject({
  coordinateSystem: z.literal("LPS"),
  unit: z.literal("mm"),
  frameId: z.string().min(1),
  originLPS: Vec3Schema,
  stepXLPS: Vec3Schema,
  stepYLPS: Vec3Schema,
  stepZLPS: Vec3Schema,
  voxelToWorld: AffineMatrix4x4Schema,
})

export type ReadMaskPhysicalMapping = z.infer<
  typeof ReadMaskPhysicalMappingSchema
>

export const SegmentationReadMaskOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  segmentation: ArtifactRefSchema,
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  segmentLabel: SafePublicStringSchema,
  empty: z.boolean(),
  roiIjk: MaskBboxXYZHalfOpenSchema,
  originIjk: VoxelIndexXYZSchema,
  dimensionsXYZ: DimensionsXYZSchema,
  rowStrideBytes: z.number().int().min(1),
  encoding: MaskReadEncodingSchema,
  bitOrder: z.literal("little"),
  dataBase64: z.string().min(1),
  dataSha256: Sha256HexSchema,
  dataByteLength: z.number().int().positive(),
  nonEmptyVoxelCount: z.number().int().nonnegative(),
  decodedChunkIndices: z.array(z.number().int().nonnegative()),
  sliceDigestsSha256: z.array(ReadMaskSliceDigestEntrySchema).min(1),
  physicalMapping: ReadMaskPhysicalMappingSchema,
})

export type SegmentationReadMaskOutput = z.infer<
  typeof SegmentationReadMaskOutputSchema
>

// --- Python Worker Protocol Contracts: segmentation.import & segmentation.readMask ---

export const WorkerTargetCtSliceGeometrySchema = z.looseObject({
  zIndex: z.number().int().nonnegative(),
  sopInstanceUid: z.string().min(1),
  instanceNumber: z.number().int().nullable(),
  imagePositionPatient: Vec3Schema,
})

export type WorkerTargetCtSliceGeometry = z.infer<
  typeof WorkerTargetCtSliceGeometrySchema
>

export const WorkerTargetCtReferenceSchema = z.looseObject({
  studyInstanceUid: z.string().min(1),
  seriesInstanceUid: z.string().min(1),
  frameOfReferenceUid: z.string().min(1),
  regularGrid: RegularGridSchema,
  slices: z.array(WorkerTargetCtSliceGeometrySchema).min(2),
})

export type WorkerTargetCtReference = z.infer<
  typeof WorkerTargetCtReferenceSchema
>

export const WorkerSegImportPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  segFile: z.string().min(1),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  fractionalThreshold: z.number().finite().gt(0).lte(1).optional(),
  targetCt: WorkerTargetCtReferenceSchema,
})

export type WorkerSegImportPayload = z.infer<
  typeof WorkerSegImportPayloadSchema
>

export const WorkerSegImportSegmentDataSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  description: SafePublicStringSchema.optional(),
  algorithmType: SafePublicStringSchema.optional(),
  algorithmName: SafePublicStringSchema.optional(),
  segmentedPropertyCategory: DicomCodedEntrySchema.optional(),
  segmentedPropertyType: DicomCodedEntrySchema.optional(),
  voxelCount: z.number().int().nonnegative(),
  volumeMm3: z.number().finite().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  nonEmptySlices: z.array(z.number().int().nonnegative()),
  nonEmptySliceCount: z.number().int().nonnegative(),
  referencedFrameCount: z.number().int().nonnegative(),
  zeroFilledSliceCount: z.number().int().nonnegative(),
  sliceDigestsSha256: z.array(Sha256HexSchema),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
  checkpointIndex: MaskCheckpointManifestSchema,
  stagedCheckpointFileName: SafeRelativePathSchema.nullable(),
  checkpointFileSha256: Sha256HexSchema.nullable(),
  checkpointFileByteLength: z.number().int().nonnegative(),
  sourceFrameCount: z.number().int().nonnegative(),
  sourceSopReferences: z.array(SegmentationFrameReferenceSchema),
})

export type WorkerSegImportSegmentData = z.infer<
  typeof WorkerSegImportSegmentDataSchema
>

export const WorkerSegImportDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  sourceSeg: z.looseObject({
    sopInstanceUid: z.string().min(1),
    seriesInstanceUid: z.string().min(1),
    studyInstanceUid: z.string().min(1),
    frameOfReferenceUid: z.string().min(1),
    transferSyntaxUid: z.string().min(1),
    segmentationType: z.literal("BINARY"),
    sourceSegmentationType: DicomSourceSegmentationTypeSchema.optional(),
    fractionalThreshold: z.number().finite().gt(0).lte(1).optional(),
    maximumFractionalValue: z.number().int().positive().optional(),
    frameCount: z.number().int().nonnegative(),
    sourceFileName: SafeUploadFileNameSchema,
    sourceSha256: Sha256HexSchema,
    sourceByteLength: z.number().int().positive(),
  }),
  regularGrid: RegularGridSchema,
  segmentCount: z.number().int().min(1),
  segments: z.array(WorkerSegImportSegmentDataSchema).min(1),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})

export type WorkerSegImportData = z.infer<typeof WorkerSegImportDataSchema>

export const WorkerSegImportRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("segmentation.import"),
  payload: WorkerSegImportPayloadSchema,
})

export type WorkerSegImportRequest = z.infer<
  typeof WorkerSegImportRequestSchema
>

export const WorkerSegImportResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("segmentation.import"),
  result: WorkerSegImportDataSchema,
})

export type WorkerSegImportResponse = z.infer<
  typeof WorkerSegImportResponseSchema
>

export const WorkerSegReadMaskPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  checkpointManifest: MaskCheckpointManifestSchema,
  checkpointPayloadPath: z.string().min(1).nullable(),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  roiIjk: MaskBboxXYZHalfOpenSchema,
  encoding: MaskReadEncodingSchema,
  expectedFullSliceDigests: z.array(Sha256HexSchema).optional(),
})

export type WorkerSegReadMaskPayload = z.infer<
  typeof WorkerSegReadMaskPayloadSchema
>

export const WorkerSegReadMaskDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  empty: z.boolean(),
  roiIjk: MaskBboxXYZHalfOpenSchema,
  originIjk: VoxelIndexXYZSchema,
  dimensionsXYZ: DimensionsXYZSchema,
  rowStrideBytes: z.number().int().min(1),
  encoding: MaskReadEncodingSchema,
  bitOrder: z.literal("little"),
  dataBase64: z.string().min(1),
  dataSha256: Sha256HexSchema,
  dataByteLength: z.number().int().positive(),
  nonEmptyVoxelCount: z.number().int().nonnegative(),
  decodedChunkIndices: z.array(z.number().int().nonnegative()),
  sliceDigestsSha256: z.array(ReadMaskSliceDigestEntrySchema).min(1),
  physicalMapping: ReadMaskPhysicalMappingSchema,
})

export type WorkerSegReadMaskData = z.infer<typeof WorkerSegReadMaskDataSchema>

export const WorkerSegReadMaskRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("segmentation.readMask"),
  payload: WorkerSegReadMaskPayloadSchema,
})

export type WorkerSegReadMaskRequest = z.infer<
  typeof WorkerSegReadMaskRequestSchema
>

export const WorkerSegReadMaskResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("segmentation.readMask"),
  result: WorkerSegReadMaskDataSchema,
})

export type WorkerSegReadMaskResponse = z.infer<
  typeof WorkerSegReadMaskResponseSchema
>
