import { z } from "zod"
import { DraftRecordSchema } from "./annotation.js"
import { Sha256HexSchema } from "./dicom-decode.js"
import { SafeUploadFileNameSchema } from "./io-ct.js"
import {
  DicomCodedEntrySchema,
  MaskReadEncodingSchema,
  SegmentationOverlapEntrySchema,
} from "./io-seg.js"
import {
  MaskBboxXYZHalfOpenSchema,
  MaskCheckpointManifestSchema,
  SafePublicStringSchema,
} from "./mask-checkpoint.js"
import { containsLocalFilesystemPath } from "./paths.js"
import { WorkerResourceLimitsSchema } from "./scheduler.js"
import { ActorTypeSchema, PrincipalKindSchema } from "./service.js"
import {
  WorkerBooleanExistingSegmentInputSchema,
  WorkerStagedSegmentResultSchema,
} from "./spatial-boolean.js"
import {
  AffineMatrix4x4Schema,
  ArtifactRefSchema,
  AssetRefSchema,
  DimensionsXYZSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  VoxelDtypeSchema,
} from "./spatial.js"
import { ArtifactKindSchema, SafeIdSchema } from "./store.js"

// --- Constants (MS-57 / ALG-01) ---

export const ALGORITHM_GATEWAY_VERSION = "1.0.0" as const
export const ALGORITHM_SUBMIT_OP_ID = "algorithm.submitResult" as const
export const ALGORITHM_READ_ROI_OP_ID = "algorithm.readRoiInput" as const
export const ALGORITHM_INSPECT_RESULT_OP_ID = "algorithm.inspectResult" as const
export const MAX_MEASUREMENT_JSON_BYTES = 4 * 1024 * 1024
export const MAX_DERIVED_SEGMENTATION_SET_SEGMENTS = 64

export const AlgorithmResultTypeSchema = z.enum([
  "local-mask-draft",
  "derived-segmentation",
  "derived-segmentation-set",
  "derived-measurement",
])
export type AlgorithmResultType = z.infer<typeof AlgorithmResultTypeSchema>

export const AlgorithmPredictionStatusSchema = z.enum([
  "ok",
  "partial-empty",
  "empty",
])
export type AlgorithmPredictionStatus = z.infer<
  typeof AlgorithmPredictionStatusSchema
>

export const AlgorithmMaskFormatSchema = z.enum(["raw-u8", "packed-lsb"])
export type AlgorithmMaskFormat = z.infer<typeof AlgorithmMaskFormatSchema>

export const VoxelOffsetIjkSchema = z.tuple([
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
])
export type VoxelOffsetIjk = z.infer<typeof VoxelOffsetIjkSchema>

function hasLeakedFilesystemPath(value: unknown): boolean {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value)
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasLeakedFilesystemPath(item))
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      hasLeakedFilesystemPath(entry),
    )
  }
  return false
}

export const SafeJsonParametersSchema = z
  .record(z.string(), z.unknown())
  .refine((obj) => !hasLeakedFilesystemPath(obj), {
    message: "Algorithm parameters must not contain local filesystem paths.",
  })

// --- Caller-Declared vs Core-Measured Provenance Contracts (D11 & AC1) ---

export const DeclaredAlgorithmMetadataSchema = z.looseObject({
  algorithmName: SafePublicStringSchema.refine(
    (s) => s.trim().length > 0 && s.length <= 128,
    { message: "algorithmName must be 1..128 characters." },
  ).describe("Caller-declared external algorithm identifier or name."),
  algorithmVersion: SafePublicStringSchema.refine(
    (s) => s.trim().length > 0 && s.length <= 64,
    { message: "algorithmVersion must be 1..64 characters." },
  ).describe("Caller-declared semantic version or build tag of the external algorithm."),
  environment: SafePublicStringSchema.refine(
    (s) => s.trim().length > 0 && s.length <= 256,
    { message: "environment must be 1..256 characters." },
  ).describe("Caller-declared runtime/environment summary (no local filesystem paths)."),
  modelId: SafePublicStringSchema.refine(
    (s) => s.trim().length > 0 && s.length <= 128,
    { message: "modelId must be 1..128 characters." },
  )
    .optional()
    .describe("Optional caller-declared specialized AI model identifier (no local paths)."),
  modelVersion: SafePublicStringSchema.refine(
    (s) => s.trim().length > 0 && s.length <= 64,
    { message: "modelVersion must be 1..64 characters." },
  )
    .optional()
    .describe("Optional caller-declared specialized AI model version."),
  weightsSha256: Sha256HexSchema.optional().describe(
    "Optional caller-declared SHA-256 digest of the AI model weights used for inference.",
  ),
  device: SafePublicStringSchema.refine(
    (s) => s.trim().length > 0 && s.length <= 64,
    { message: "device must be 1..64 characters." },
  )
    .optional()
    .describe("Optional caller-declared compute device label (e.g. 'gpu', 'cpu', 'cuda:0')."),
  durationMs: z
    .number()
    .finite()
    .nonnegative()
    .optional()
    .describe("Optional caller-declared inference duration in milliseconds."),
  parameters: SafeJsonParametersSchema.default({}).describe(
    "Caller-declared algorithm hyperparameters (pure JSON, zero local paths).",
  ),
  description: SafePublicStringSchema.refine((s) => s.length <= 512, {
    message: "description must be <= 512 characters.",
  })
    .optional()
    .describe("Optional caller-declared summary of the external computation."),
})
export type DeclaredAlgorithmMetadata = z.infer<
  typeof DeclaredAlgorithmMetadataSchema
>

export const DeclaredAlgorithmInputsSchema = z.looseObject({
  sourceVolume: ArtifactRefSchema.describe(
    "Pinned source volume artifact reference ({ id, revision }) consumed by the external algorithm.",
  ),
  sourceVolumeDigestSha256: Sha256HexSchema.describe(
    "Expected SHA-256 digest of the pinned source volume raw compute binary (verified by Core before publish).",
  ),
  sourceSegmentation: ArtifactRefSchema.optional().describe(
    "Optional pinned source segmentation revision ({ id, revision }); required for local-mask-draft updates.",
  ),
  sourceSegmentationContentDigestSha256: Sha256HexSchema.optional().describe(
    "Expected collection contentDigestSha256 (or segmentationLogicalDigestSha256) of sourceSegmentation.",
  ),
  sourceSegmentLogicalMaskSha256: Sha256HexSchema.optional().describe(
    "Optional expected per-segment logicalMaskSha256 of the target segment.",
  ),
  verifiedInputDigestSha256: Sha256HexSchema.optional().describe(
    "Optional composite verifiedInputDigestSha256 previously returned by algorithm.readRoiInput.",
  ),
})
export type DeclaredAlgorithmInputs = z.infer<
  typeof DeclaredAlgorithmInputsSchema
>

export const CallerDeclaredAlgorithmProvenanceSchema = z.looseObject({
  algorithmName: SafePublicStringSchema,
  algorithmVersion: SafePublicStringSchema,
  environment: SafePublicStringSchema,
  modelId: SafePublicStringSchema.optional(),
  modelVersion: SafePublicStringSchema.optional(),
  weightsSha256: Sha256HexSchema.optional(),
  device: SafePublicStringSchema.optional(),
  durationMs: z.number().finite().nonnegative().optional(),
  parameters: z.record(z.string(), z.unknown()),
  parametersHash: Sha256HexSchema,
  description: SafePublicStringSchema.optional(),
  declaredInputs: z.looseObject({
    sourceVolume: ArtifactRefSchema,
    sourceVolumeDigestSha256: Sha256HexSchema,
    sourceSegmentation: ArtifactRefSchema.nullable(),
    sourceSegmentationContentDigestSha256: Sha256HexSchema.nullable(),
    sourceSegmentLogicalMaskSha256: Sha256HexSchema.nullable(),
    verifiedInputDigestSha256: Sha256HexSchema.nullable(),
  }),
})
export type CallerDeclaredAlgorithmProvenance = z.infer<
  typeof CallerDeclaredAlgorithmProvenanceSchema
>

export const CoreMeasuredSegmentSummarySchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  empty: z.boolean(),
  voxelCount: z.number().int().nonnegative(),
  volumeMm3: z.number().finite().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
})
export type CoreMeasuredSegmentSummary = z.infer<
  typeof CoreMeasuredSegmentSummarySchema
>

export const CoreMeasuredAlgorithmProvenanceSchema = z.looseObject({
  actorId: SafeIdSchema,
  actorType: ActorTypeSchema,
  principalKind: PrincipalKindSchema,
  submittedAt: z.iso.datetime(),
  uploadSessionId: SafeIdSchema.nullable(),
  uploadFileName: SafeUploadFileNameSchema.nullable(),
  uploadExpiresAt: z.iso.datetime().nullable(),
  measuredUploadSha256: Sha256HexSchema.nullable(),
  measuredUploadByteLength: z.number().int().nonnegative(),
  verifiedInputDigestSha256: Sha256HexSchema,
  measuredOutputDigestSha256: Sha256HexSchema,
  changedVoxelCount: z.number().int().nonnegative().nullable(),
  addedVoxelCount: z.number().int().nonnegative().nullable(),
  removedVoxelCount: z.number().int().nonnegative().nullable(),
  netDeltaVoxels: z.number().int().nullable(),
  actualChangedBboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  authorizedRoiIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  outOfRoiChangedVoxelCount: z.number().int().nonnegative(),
  executablePluginRejectedCheckPassed: z.literal(true),
  predictionStatus: AlgorithmPredictionStatusSchema.optional(),
  segmentCount: z.number().int().nonnegative().optional(),
  nonEmptySegmentCount: z.number().int().nonnegative().optional(),
  emptySegmentCount: z.number().int().nonnegative().optional(),
  overlapPairCount: z.number().int().nonnegative().optional(),
  segmentSummaries: z.array(CoreMeasuredSegmentSummarySchema).optional(),
})
export type CoreMeasuredAlgorithmProvenance = z.infer<
  typeof CoreMeasuredAlgorithmProvenanceSchema
>

export const ExternalAlgorithmProvenanceSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  resultType: AlgorithmResultTypeSchema,
  callerDeclared: CallerDeclaredAlgorithmProvenanceSchema,
  coreMeasured: CoreMeasuredAlgorithmProvenanceSchema,
})
export type ExternalAlgorithmProvenance = z.infer<
  typeof ExternalAlgorithmProvenanceSchema
>

// --- Operation 1: algorithm.readRoiInput ---

export const AlgorithmReadRoiInputSchema = z
  .looseObject({
    sourceVolume: ArtifactRefSchema.describe(
      "Pinned source volume artifact reference ({ id, revision }) to read the ROI from.",
    ),
    sourceSegmentation: ArtifactRefSchema.optional().describe(
      "Optional pinned same-grid segmentation artifact reference ({ id, revision }).",
    ),
    segmentId: SafeIdSchema.optional().describe(
      "Target segmentId within sourceSegmentation (required when sourceSegmentation is specified).",
    ),
    roiIjk: MaskBboxXYZHalfOpenSchema.describe(
      "Half-open 3D voxel ROI [x0, x1, y0, y1, z0, z1] within the pinned volume grid.",
    ),
    includeVolumeData: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "Whether to include base64-encoded little-endian raw ROI subvolume voxels alongside offset, affine, and digests.",
      ),
    maskEncoding: MaskReadEncodingSchema.optional()
      .default("u8-base64")
      .describe(
        "Mask bitmap encoding when sourceSegmentation is provided: 'u8-base64' (default) or 'packed-lsb'.",
      ),
  })
  .superRefine((val, ctx) => {
    if (val.sourceSegmentation !== undefined && val.segmentId === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["segmentId"],
        message: 'segmentId is required when "sourceSegmentation" is provided.',
      })
    }
    if (val.sourceSegmentation === undefined && val.segmentId !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["sourceSegmentation"],
        message:
          'sourceSegmentation must be provided when "segmentId" is specified.',
      })
    }
  })
export type AlgorithmReadRoiInput = z.infer<typeof AlgorithmReadRoiInputSchema>

export const AlgorithmVolumeRoiSliceRescaleSchema = z.looseObject({
  zIndex: z.number().int().nonnegative(),
  slope: z.number().finite(),
  intercept: z.number().finite(),
})

export const AlgorithmVolumeRoiDataSchema = z.looseObject({
  dtype: VoxelDtypeSchema,
  storageOrder: z.literal("x-fastest"),
  arrayShapeZYX: z.tuple([
    z.number().int().min(1),
    z.number().int().min(1),
    z.number().int().min(1),
  ]),
  byteLength: z.number().int().positive(),
  sha256: Sha256HexSchema,
  dataBase64: z.string().min(1),
  rescaleUniform: z.boolean(),
  rescaleSlope: z.number().finite().optional(),
  rescaleIntercept: z.number().finite().optional(),
  sliceRescale: z.array(AlgorithmVolumeRoiSliceRescaleSchema).optional(),
})
export type AlgorithmVolumeRoiData = z.infer<
  typeof AlgorithmVolumeRoiDataSchema
>

export const AlgorithmMaskRoiDataSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  encoding: MaskReadEncodingSchema,
  bitOrder: z.enum(["lsb-first", "uint8-boolean"]),
  rowStrideBytes: z.number().int().min(1),
  dimensionsXYZ: DimensionsXYZSchema,
  nonEmptyVoxelCount: z.number().int().nonnegative(),
  byteLength: z.number().int().positive(),
  sha256: Sha256HexSchema,
  dataBase64: z.string().min(1),
  sliceDigestsSha256: z.array(Sha256HexSchema),
})
export type AlgorithmMaskRoiData = z.infer<typeof AlgorithmMaskRoiDataSchema>

export const AlgorithmReadRoiInputOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  actorId: SafeIdSchema,
  measuredAt: z.iso.datetime(),
  sourceVolume: ArtifactRefSchema,
  sourceVolumeDigestSha256: Sha256HexSchema,
  sourceVolumeContentSha256: Sha256HexSchema,
  sourceGrid: RegularGridSchema,
  intensityUnit: SafePublicStringSchema,
  volumeDtype: VoxelDtypeSchema,
  computeAsset: AssetRefSchema,
  sourceSegmentation: ArtifactRefSchema.nullable(),
  segmentId: SafeIdSchema.nullable(),
  sourceSegmentationContentDigestSha256: Sha256HexSchema.nullable(),
  sourceSegmentLogicalMaskSha256: Sha256HexSchema.nullable(),
  roiIjk: MaskBboxXYZHalfOpenSchema,
  roiOffsetIjk: VoxelOffsetIjkSchema,
  roiDimensionsXYZ: DimensionsXYZSchema,
  roiGrid: RegularGridSchema,
  cropToSourceOffsetIjk: VoxelOffsetIjkSchema,
  cropToSourceAffine: AffineMatrix4x4Schema,
  volumeRoi: AlgorithmVolumeRoiDataSchema.nullable(),
  maskRoi: AlgorithmMaskRoiDataSchema.nullable(),
  verifiedInputDigestSha256: Sha256HexSchema,
})
export type AlgorithmReadRoiInputOutput = z.infer<
  typeof AlgorithmReadRoiInputOutputSchema
>

// --- Operation 2: algorithm.submitResult ---

export const AlgorithmSubmitUploadRefSchema = z.looseObject({
  uploadSessionId: SafeIdSchema.describe(
    "Active scoped uploadSessionId created via POST /v1/uploads.",
  ),
  fileName: SafeUploadFileNameSchema.describe(
    "Staged file basename inside the upload session.",
  ),
  expectedSha256: Sha256HexSchema.optional().describe(
    "Optional caller-asserted SHA-256 verified against the Core-measured upload digest.",
  ),
  expectedByteLength: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Optional caller-asserted byte length verified against the Core-measured staged file.",
    ),
})
export type AlgorithmSubmitUploadRef = z.infer<
  typeof AlgorithmSubmitUploadRefSchema
>

export const AlgorithmSubmitMaskPayloadSchema = z.looseObject({
  format: AlgorithmMaskFormatSchema.optional()
    .default("raw-u8")
    .describe(
      "Uploaded binary mask format: 'raw-u8' ({0,1} uint8 bytes in ZYX x-fastest order) or 'packed-lsb' (row-padded LSB-first bit-packed).",
    ),
  dtype: SafePublicStringSchema.describe(
    "Declared mask voxel data type; must be 'uint8' for binary mask submissions.",
  ),
  dimensionsXYZ: DimensionsXYZSchema.describe(
    "Local mask subvolume dimensions [nx, ny, nz] matching the uploaded byte length.",
  ),
  offsetIjk: VoxelOffsetIjkSchema.optional()
    .default([0, 0, 0])
    .describe(
      "Zero-based voxel offset [x0, y0, z0] placing the local mask into targetGrid.",
    ),
  storageOrder: z
    .literal("x-fastest")
    .optional()
    .default("x-fastest")
    .describe("Array storage order (must be 'x-fastest', flat offset = x + nx*(y + ny*z))."),
  targetSegmentId: SafeIdSchema.describe(
    "Target segmentId to update in the open draft or create in the derived segmentation.",
  ),
  targetSegmentLabel: SafePublicStringSchema.optional().describe(
    "Optional human-readable segment label (used for derived-segmentation).",
  ),
  targetSegmentNumber: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Optional positive DICOM SegmentNumber for derived-segmentation."),
  draftId: SafeIdSchema.optional().describe(
    "Target open draftId (required when resultType is 'local-mask-draft').",
  ),
  expectedHead: ArtifactRefSchema.optional().describe(
    "Expected current open draft head ({ id, revision }); required for 'local-mask-draft' and CAS-checked atomically.",
  ),
  segmentationArtifactId: SafeIdSchema.optional().describe(
    "Optional explicit artifactId for 'derived-segmentation'.",
  ),
})
export type AlgorithmSubmitMaskPayload = z.infer<
  typeof AlgorithmSubmitMaskPayloadSchema
>

export const AlgorithmSubmitMeasurementPayloadSchema = z.looseObject({
  format: z
    .literal("json")
    .optional()
    .default("json")
    .describe("Uploaded derived measurement format (strictly passive JSON data)."),
  measurementKind: SafePublicStringSchema.describe(
    "Semantic measurement/table kind (e.g. 'radiomics-summary', 'lesion-metrics').",
  ),
  unit: SafePublicStringSchema.optional().describe(
    "Optional primary measurement unit (e.g. 'HU', 'mm', 'mL', 'ratio').",
  ),
  segmentId: SafeIdSchema.optional().describe(
    "Optional segmentId associated with this derived measurement.",
  ),
  measurementArtifactId: SafeIdSchema.optional().describe(
    "Optional explicit artifactId for the derived measurement artifact.",
  ),
})
export type AlgorithmSubmitMeasurementPayload = z.infer<
  typeof AlgorithmSubmitMeasurementPayloadSchema
>

export const AlgorithmSubmitSegmentEntrySchema = z
  .looseObject({
    targetSegmentId: SafeIdSchema.describe(
      "Unique segmentId for this entry in the multi-segment derived segmentation.",
    ),
    targetSegmentLabel: SafePublicStringSchema.optional().describe(
      "Optional human-readable segment label.",
    ),
    targetSegmentNumber: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Optional positive DICOM SegmentNumber."),
    empty: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Explicitly marks a legal 0-voxel empty prediction (e.g. lesion detector finding 0 lesions). When true, upload may be omitted.",
      ),
    upload: AlgorithmSubmitUploadRefSchema.optional().describe(
      "Scoped upload reference for this segment's binary mask (required unless empty=true).",
    ),
    format: AlgorithmMaskFormatSchema.optional()
      .default("raw-u8")
      .describe("Uploaded binary mask format ('raw-u8' or 'packed-lsb')."),
    dtype: SafePublicStringSchema.optional()
      .default("uint8")
      .describe("Declared mask voxel dtype; must be 'uint8'."),
    dimensionsXYZ: DimensionsXYZSchema.optional().describe(
      "Local mask subvolume dimensions [nx, ny, nz] (required when upload is provided).",
    ),
    offsetIjk: VoxelOffsetIjkSchema.optional()
      .default([0, 0, 0])
      .describe("Zero-based voxel offset [x0, y0, z0] placing the mask in targetGrid."),
    storageOrder: z
      .literal("x-fastest")
      .optional()
      .default("x-fastest")
      .describe("Array storage order ('x-fastest')."),
  })
  .superRefine((val, ctx) => {
    if (!val.empty && !val.upload) {
      ctx.addIssue({
        code: "custom",
        path: ["upload"],
        message: "upload is required for non-empty segment entries (or set empty=true for a 0-voxel prediction).",
      })
    }
    if (val.upload && !val.dimensionsXYZ) {
      ctx.addIssue({
        code: "custom",
        path: ["dimensionsXYZ"],
        message: "dimensionsXYZ is required when upload is provided on a segment entry.",
      })
    }
  })
export type AlgorithmSubmitSegmentEntry = z.infer<
  typeof AlgorithmSubmitSegmentEntrySchema
>

export const AlgorithmSubmitMaskSetPayloadSchema = z
  .looseObject({
    segments: z
      .array(AlgorithmSubmitSegmentEntrySchema)
      .min(1)
      .max(MAX_DERIVED_SEGMENTATION_SET_SEGMENTS)
      .describe(
        `Ordered list of 1..${MAX_DERIVED_SEGMENTATION_SET_SEGMENTS} segment entries published atomically into a single segmentation artifact.`,
      ),
    segmentationArtifactId: SafeIdSchema.optional().describe(
      "Optional explicit artifactId for 'derived-segmentation-set'.",
    ),
  })
  .superRefine((val, ctx) => {
    const seenIds = new Set<string>()
    const seenNums = new Set<number>()
    val.segments.forEach((seg, idx) => {
      if (seenIds.has(seg.targetSegmentId)) {
        ctx.addIssue({
          code: "custom",
          path: ["segments", idx, "targetSegmentId"],
          message: `Duplicate targetSegmentId "${seg.targetSegmentId}" in maskSetPayload.segments.`,
        })
      }
      seenIds.add(seg.targetSegmentId)
      if (seg.targetSegmentNumber !== undefined) {
        if (seenNums.has(seg.targetSegmentNumber)) {
          ctx.addIssue({
            code: "custom",
            path: ["segments", idx, "targetSegmentNumber"],
            message: `Duplicate targetSegmentNumber ${seg.targetSegmentNumber} in maskSetPayload.segments.`,
          })
        }
        seenNums.add(seg.targetSegmentNumber)
      }
    })
  })
export type AlgorithmSubmitMaskSetPayload = z.infer<
  typeof AlgorithmSubmitMaskSetPayloadSchema
>

export const AlgorithmSubmitResultInputSchema = z
  .looseObject({
    upload: AlgorithmSubmitUploadRefSchema.optional().describe(
      "Scoped expiring upload reference containing the externally computed result bytes (required for single-mask and measurement submissions; per-segment uploads are specified inside maskSetPayload for 'derived-segmentation-set').",
    ),
    resultType: AlgorithmResultTypeSchema.describe(
      "Target publish mode: 'local-mask-draft', 'derived-segmentation', 'derived-segmentation-set', or 'derived-measurement'.",
    ),
    declaredAlgorithm: DeclaredAlgorithmMetadataSchema.describe(
      "Caller-declared algorithm name, version, environment, and parameters (recorded separately from Core-measured provenance).",
    ),
    declaredInputs: DeclaredAlgorithmInputsSchema.describe(
      "Pinned source revision references and expected digests verified by Core before publishing.",
    ),
    targetGrid: RegularGridSchema.describe(
      "Expected patient-LPS RegularGrid verified strictly against the pinned volume and target segmentation.",
    ),
    authorizedRoiIjk: MaskBboxXYZHalfOpenSchema.optional().describe(
      "Optional authorized half-open voxel ROI [x0, x1, y0, y1, z0, z1]; any voxel modification outside this ROI rejects the submission atomically.",
    ),
    maskPayload: AlgorithmSubmitMaskPayloadSchema.optional().describe(
      "Mask layout and target draft/segment descriptor (required for 'local-mask-draft' and 'derived-segmentation').",
    ),
    maskSetPayload: AlgorithmSubmitMaskSetPayloadSchema.optional().describe(
      "Multi-segment (1..64) atomic submission descriptor (required for 'derived-segmentation-set').",
    ),
    measurementPayload: AlgorithmSubmitMeasurementPayloadSchema.optional().describe(
      "Measurement descriptor (required for 'derived-measurement').",
    ),
    name: SafePublicStringSchema.optional().describe(
      "Optional human-readable display name for derived artifacts.",
    ),
  })
  .superRefine((val, ctx) => {
    if (val.resultType === "derived-segmentation-set") {
      if (!val.maskSetPayload) {
        ctx.addIssue({
          code: "custom",
          path: ["maskSetPayload"],
          message:
            'maskSetPayload is required when resultType is "derived-segmentation-set".',
        })
      }
      if (val.maskPayload) {
        ctx.addIssue({
          code: "custom",
          path: ["maskPayload"],
          message:
            'maskPayload is not permitted when resultType is "derived-segmentation-set".',
        })
      }
      if (val.measurementPayload) {
        ctx.addIssue({
          code: "custom",
          path: ["measurementPayload"],
          message:
            'measurementPayload is not permitted when resultType is "derived-segmentation-set".',
        })
      }
      return
    }

    if (!val.upload) {
      ctx.addIssue({
        code: "custom",
        path: ["upload"],
        message: `upload is required when resultType is "${val.resultType}".`,
      })
    }
    if (val.maskSetPayload) {
      ctx.addIssue({
        code: "custom",
        path: ["maskSetPayload"],
        message: `maskSetPayload is only permitted when resultType is "derived-segmentation-set".`,
      })
    }

    if (
      val.resultType === "local-mask-draft" ||
      val.resultType === "derived-segmentation"
    ) {
      if (!val.maskPayload) {
        ctx.addIssue({
          code: "custom",
          path: ["maskPayload"],
          message: `maskPayload is required when resultType is "${val.resultType}".`,
        })
      }
      if (val.measurementPayload) {
        ctx.addIssue({
          code: "custom",
          path: ["measurementPayload"],
          message: `measurementPayload is not permitted when resultType is "${val.resultType}".`,
        })
      }
      if (val.resultType === "local-mask-draft") {
        if (!val.maskPayload?.draftId) {
          ctx.addIssue({
            code: "custom",
            path: ["maskPayload", "draftId"],
            message:
              'maskPayload.draftId is required when resultType is "local-mask-draft".',
          })
        }
        if (!val.maskPayload?.expectedHead) {
          ctx.addIssue({
            code: "custom",
            path: ["maskPayload", "expectedHead"],
            message:
              'maskPayload.expectedHead is required when resultType is "local-mask-draft".',
          })
        }
        if (!val.declaredInputs.sourceSegmentation) {
          ctx.addIssue({
            code: "custom",
            path: ["declaredInputs", "sourceSegmentation"],
            message:
              'declaredInputs.sourceSegmentation is required when resultType is "local-mask-draft".',
          })
        }
      }
    } else if (val.resultType === "derived-measurement") {
      if (!val.measurementPayload) {
        ctx.addIssue({
          code: "custom",
          path: ["measurementPayload"],
          message:
            'measurementPayload is required when resultType is "derived-measurement".',
        })
      }
      if (val.maskPayload) {
        ctx.addIssue({
          code: "custom",
          path: ["maskPayload"],
          message:
            'maskPayload is not permitted when resultType is "derived-measurement".',
        })
      }
    }
  })
export type AlgorithmSubmitResultInput = z.infer<
  typeof AlgorithmSubmitResultInputSchema
>

export const AlgorithmMaskDeltaSummarySchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  beforeVoxelCount: z.number().int().nonnegative(),
  afterVoxelCount: z.number().int().nonnegative(),
  addedVoxelCount: z.number().int().nonnegative(),
  removedVoxelCount: z.number().int().nonnegative(),
  changedVoxelCount: z.number().int().nonnegative(),
  netDeltaVoxels: z.number().int(),
  beforeVolumeMm3: z.number().finite().nonnegative(),
  afterVolumeMm3: z.number().finite().nonnegative(),
  afterVolumeMl: z.number().finite().nonnegative(),
  actualChangedBboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  changedSlices: z.array(z.number().int().nonnegative()),
  outOfRoiChangedVoxelCount: z.number().int().nonnegative(),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
  isNoOp: z.boolean(),
})
export type AlgorithmMaskDeltaSummary = z.infer<
  typeof AlgorithmMaskDeltaSummarySchema
>

export const AlgorithmMeasurementPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("measurement"),
  measurementType: z.literal("external-algorithm"),
  measurementKind: SafePublicStringSchema,
  unit: SafePublicStringSchema.optional(),
  segmentId: SafeIdSchema.optional(),
  targetVolume: ArtifactRefSchema,
  sourceSegmentation: ArtifactRefSchema.nullable(),
  regularGrid: RegularGridSchema,
  authorizedRoiIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  resultAsset: AssetRefSchema,
  data: z.record(z.string(), z.unknown()),
  dataDigestSha256: Sha256HexSchema,
  externalAlgorithmProvenance: ExternalAlgorithmProvenanceSchema,
})
export type AlgorithmMeasurementPayload = z.infer<
  typeof AlgorithmMeasurementPayloadSchema
>

export const AlgorithmSubmitResultOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  resultType: AlgorithmResultTypeSchema,
  publishedArtifact: ArtifactRefSchema,
  publishedArtifactKind: ArtifactKindSchema,
  draft: DraftRecordSchema.nullable(),
  segmentation: ArtifactRefSchema.nullable(),
  measurement: ArtifactRefSchema.nullable(),
  targetGrid: RegularGridSchema,
  predictionStatus: AlgorithmPredictionStatusSchema.optional(),
  maskDelta: AlgorithmMaskDeltaSummarySchema.nullable(),
  maskSetDeltas: z.array(AlgorithmMaskDeltaSummarySchema).optional(),
  overlapSummary: z.array(SegmentationOverlapEntrySchema).optional(),
  measurementSummary: z
    .looseObject({
      measurementKind: SafePublicStringSchema,
      unit: SafePublicStringSchema.optional(),
      segmentId: SafeIdSchema.optional(),
      resultAsset: AssetRefSchema,
      dataDigestSha256: Sha256HexSchema,
      topLevelKeys: z.array(SafePublicStringSchema),
    })
    .nullable(),
  externalAlgorithmProvenance: ExternalAlgorithmProvenanceSchema,
})
export type AlgorithmSubmitResultOutput = z.infer<
  typeof AlgorithmSubmitResultOutputSchema
>

// --- Operation 3: algorithm.inspectResult ---

export const AlgorithmInspectResultInputSchema = z.looseObject({
  artifact: ArtifactRefSchema.describe(
    "Pinned artifact revision ({ id, revision }) published by algorithm.submitResult.",
  ),
})
export type AlgorithmInspectResultInput = z.infer<
  typeof AlgorithmInspectResultInputSchema
>

export const AlgorithmInspectResultOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  artifact: ArtifactRefSchema,
  artifactKind: ArtifactKindSchema,
  name: SafePublicStringSchema,
  resultType: AlgorithmResultTypeSchema,
  approvedHead: ArtifactRefSchema.nullable(),
  isApproved: z.boolean(),
  sources: z.array(ArtifactRefSchema),
  assets: z.array(AssetRefSchema),
  externalAlgorithmProvenance: ExternalAlgorithmProvenanceSchema,
  measurementData: z.record(z.string(), z.unknown()).nullable(),
})
export type AlgorithmInspectResultOutput = z.infer<
  typeof AlgorithmInspectResultOutputSchema
>

// --- Python Worker Protocol Schemas ---

export const WorkerAlgorithmReadRoiSegmentInputSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  checkpointPayloadPath: z.string().min(1).nullable(),
  checkpointManifest: MaskCheckpointManifestSchema,
})
export type WorkerAlgorithmReadRoiSegmentInput = z.infer<
  typeof WorkerAlgorithmReadRoiSegmentInputSchema
>

export const WorkerAlgorithmReadRoiPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  grid: RegularGridSchema,
  roiIjk: MaskBboxXYZHalfOpenSchema,
  includeVolumeData: z.boolean(),
  volumeAssetPath: z.string().min(1).nullable(),
  volumeDtype: VoxelDtypeSchema,
  segment: WorkerAlgorithmReadRoiSegmentInputSchema.nullable(),
  maskEncoding: MaskReadEncodingSchema,
  allowedInputRoot: z.string().min(1),
  limits: WorkerResourceLimitsSchema.optional(),
})
export type WorkerAlgorithmReadRoiPayload = z.infer<
  typeof WorkerAlgorithmReadRoiPayloadSchema
>

export const WorkerAlgorithmReadRoiDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  roiIjk: MaskBboxXYZHalfOpenSchema,
  roiOffsetIjk: VoxelOffsetIjkSchema,
  roiDimensionsXYZ: DimensionsXYZSchema,
  roiGrid: RegularGridSchema,
  cropToSourceOffsetIjk: VoxelOffsetIjkSchema,
  cropToSourceAffine: AffineMatrix4x4Schema,
  volumeRoi: z
    .looseObject({
      dtype: VoxelDtypeSchema,
      storageOrder: z.literal("x-fastest"),
      arrayShapeZYX: z.tuple([
        z.number().int().min(1),
        z.number().int().min(1),
        z.number().int().min(1),
      ]),
      byteLength: z.number().int().positive(),
      sha256: Sha256HexSchema,
      dataBase64: z.string().min(1),
    })
    .nullable(),
  maskRoi: AlgorithmMaskRoiDataSchema.nullable(),
})
export type WorkerAlgorithmReadRoiData = z.infer<
  typeof WorkerAlgorithmReadRoiDataSchema
>

export const WorkerAlgorithmReadRoiRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("algorithm.readRoi"),
  payload: WorkerAlgorithmReadRoiPayloadSchema,
})
export type WorkerAlgorithmReadRoiRequest = z.infer<
  typeof WorkerAlgorithmReadRoiRequestSchema
>

export const WorkerAlgorithmReadRoiResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("algorithm.readRoi"),
  result: WorkerAlgorithmReadRoiDataSchema,
})
export type WorkerAlgorithmReadRoiResponse = z.infer<
  typeof WorkerAlgorithmReadRoiResponseSchema
>

export const WorkerAlgorithmApplyMaskPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  resultType: z.enum(["local-mask-draft", "derived-segmentation"]),
  targetGrid: RegularGridSchema,
  stagedUploadFilePath: z.string().min(1),
  uploadFileName: SafeUploadFileNameSchema,
  expectedUploadSha256: Sha256HexSchema,
  expectedUploadByteLength: z.number().int().positive(),
  maskFormat: AlgorithmMaskFormatSchema,
  maskDtype: SafePublicStringSchema,
  dimensionsXYZ: DimensionsXYZSchema,
  offsetIjk: VoxelOffsetIjkSchema,
  authorizedRoiIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  targetSegmentId: SafeIdSchema,
  targetSegmentNumber: z.number().int().min(1),
  targetSegmentLabel: SafePublicStringSchema,
  segmentedPropertyCategory: DicomCodedEntrySchema.nullable().optional(),
  segmentedPropertyType: DicomCodedEntrySchema.nullable().optional(),
  existingTargetSegment: WorkerAlgorithmReadRoiSegmentInputSchema.nullable(),
  otherDraftSegments: z.array(WorkerBooleanExistingSegmentInputSchema).optional(),
  preservedOverlapSummary: z.array(SegmentationOverlapEntrySchema).optional(),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedUploadRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: WorkerResourceLimitsSchema.optional(),
})
export type WorkerAlgorithmApplyMaskPayload = z.infer<
  typeof WorkerAlgorithmApplyMaskPayloadSchema
>

export const WorkerAlgorithmApplyMaskDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  measuredUploadSha256: Sha256HexSchema,
  measuredUploadByteLength: z.number().int().positive(),
  stagedSegment: WorkerStagedSegmentResultSchema,
  delta: AlgorithmMaskDeltaSummarySchema,
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
})
export type WorkerAlgorithmApplyMaskData = z.infer<
  typeof WorkerAlgorithmApplyMaskDataSchema
>

export const WorkerAlgorithmApplyMaskRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("algorithm.applyMask"),
  payload: WorkerAlgorithmApplyMaskPayloadSchema,
})
export type WorkerAlgorithmApplyMaskRequest = z.infer<
  typeof WorkerAlgorithmApplyMaskRequestSchema
>

export const WorkerAlgorithmApplyMaskResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("algorithm.applyMask"),
  result: WorkerAlgorithmApplyMaskDataSchema,
})
export type WorkerAlgorithmApplyMaskResponse = z.infer<
  typeof WorkerAlgorithmApplyMaskResponseSchema
>

export const WorkerAlgorithmApplyMaskSetSegmentInputSchema = z.looseObject({
  targetSegmentId: SafeIdSchema,
  targetSegmentNumber: z.number().int().min(1),
  targetSegmentLabel: SafePublicStringSchema,
  empty: z.boolean(),
  stagedUploadFilePath: z.string().min(1).nullable(),
  uploadFileName: SafeUploadFileNameSchema.nullable(),
  expectedUploadSha256: Sha256HexSchema.nullable(),
  expectedUploadByteLength: z.number().int().nonnegative(),
  allowedUploadRoot: z.string().min(1).nullable().optional(),
  maskFormat: AlgorithmMaskFormatSchema,
  maskDtype: SafePublicStringSchema,
  dimensionsXYZ: DimensionsXYZSchema.nullable(),
  offsetIjk: VoxelOffsetIjkSchema,
})
export type WorkerAlgorithmApplyMaskSetSegmentInput = z.infer<
  typeof WorkerAlgorithmApplyMaskSetSegmentInputSchema
>

export const WorkerAlgorithmApplyMaskSetPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  targetGrid: RegularGridSchema,
  authorizedRoiIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  segments: z
    .array(WorkerAlgorithmApplyMaskSetSegmentInputSchema)
    .min(1)
    .max(MAX_DERIVED_SEGMENTATION_SET_SEGMENTS),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedUploadRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: WorkerResourceLimitsSchema.optional(),
})
export type WorkerAlgorithmApplyMaskSetPayload = z.infer<
  typeof WorkerAlgorithmApplyMaskSetPayloadSchema
>

export const WorkerAlgorithmApplyMaskSetDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  predictionStatus: AlgorithmPredictionStatusSchema,
  totalMeasuredUploadByteLength: z.number().int().nonnegative(),
  combinedUploadDigestSha256: Sha256HexSchema.nullable(),
  stagedSegments: z.array(WorkerStagedSegmentResultSchema),
  deltas: z.array(AlgorithmMaskDeltaSummarySchema),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
})
export type WorkerAlgorithmApplyMaskSetData = z.infer<
  typeof WorkerAlgorithmApplyMaskSetDataSchema
>

export const WorkerAlgorithmApplyMaskSetRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("algorithm.applyMaskSet"),
  payload: WorkerAlgorithmApplyMaskSetPayloadSchema,
})
export type WorkerAlgorithmApplyMaskSetRequest = z.infer<
  typeof WorkerAlgorithmApplyMaskSetRequestSchema
>

export const WorkerAlgorithmApplyMaskSetResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("algorithm.applyMaskSet"),
  result: WorkerAlgorithmApplyMaskSetDataSchema,
})
export type WorkerAlgorithmApplyMaskSetResponse = z.infer<
  typeof WorkerAlgorithmApplyMaskSetResponseSchema
>
