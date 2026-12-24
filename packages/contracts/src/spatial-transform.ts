import { z } from "zod"
import { SafeRelativePathSchema, Sha256HexSchema } from "./dicom-decode.js"
import {
  DicomCodedEntrySchema,
  SegmentationOverlapEntrySchema,
  SegmentationSegmentRecordSchema,
} from "./io-seg.js"
import {
  MaskBboxXYZHalfOpenSchema,
  MaskCheckpointManifestSchema,
  SafePublicStringSchema,
} from "./mask-checkpoint.js"
import {
  AffineMatrix4x4Schema,
  ArtifactRefSchema,
  AssetRefSchema,
  DEFAULT_GEOMETRY_TOLERANCE_MM,
  GridComparisonRelationSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  Vec3Schema,
  VolumeArrayDescriptorSchema,
  VoxelDtypeSchema,
} from "./spatial.js"
import { SafeIdSchema } from "./store.js"

// --- Spatial Transform & Resample Constants (MS-48 / SP-02.a) ---

export const SPATIAL_COMPARE_GRIDS_ALGORITHM_ID =
  "spatial.compare-grids.lps-affine" as const
export const SPATIAL_COMPARE_GRIDS_ALGORITHM_VERSION = "1.0.0" as const

export const SPATIAL_TRANSFORM_POINT_ALGORITHM_ID =
  "spatial.transform-point.affine-chain" as const
export const SPATIAL_TRANSFORM_POINT_ALGORITHM_VERSION = "1.0.0" as const

export const SPATIAL_RESAMPLE_ALGORITHM_ID =
  "spatial.resample.simpleitk" as const
export const SPATIAL_RESAMPLE_ALGORITHM_VERSION = "1.0.0" as const

export const DEFAULT_SPATIAL_TRANSFORM_TOLERANCE_MM =
  DEFAULT_GEOMETRY_TOLERANCE_MM
export const DEFAULT_INVERSE_ROUNDTRIP_TOLERANCE_MM = 1e-6 as const
export const DEFAULT_CT_OUTSIDE_VALUE_HU = -1024 as const

// --- Shared Transform & Resample Primitives ---

export const SpatialResourceKindSchema = z.enum(["volume", "segmentation"])
export type SpatialResourceKind = z.infer<typeof SpatialResourceKindSchema>

export const TransformDirectionSchema = z.enum([
  "source-to-target",
  "target-to-source",
])
export type TransformDirection = z.infer<typeof TransformDirectionSchema>

export const ResampleInterpolationSchema = z.enum([
  "nearest",
  "linear",
  "bspline",
])
export type ResampleInterpolation = z.infer<typeof ResampleInterpolationSchema>

export const SpatialAffineTransformStepSchema = z.looseObject({
  kind: z
    .literal("affine4x4")
    .optional()
    .default("affine4x4")
    .describe("Explicit transform kind ('affine4x4')."),
  matrix: AffineMatrix4x4Schema.describe(
    "Invertible row-major 4x4 affine matrix with bottom row [0, 0, 0, 1] in LPS mm.",
  ),
  name: SafePublicStringSchema.optional().describe(
    "Optional human-readable label for this transform step.",
  ),
  orderIndex: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      "Optional declared order index; transforms are always applied strictly in declared array order.",
    ),
})

export type SpatialAffineTransformStep = z.infer<
  typeof SpatialAffineTransformStepSchema
>

export const SpatialAppliedTransformStepSchema = z.looseObject({
  applicationIndex: z.number().int().nonnegative(),
  orderIndex: z.number().int().nonnegative(),
  kind: z.literal("affine4x4"),
  name: SafePublicStringSchema.optional(),
  matrix: AffineMatrix4x4Schema,
  determinant3x3: z.number().finite(),
})

export type SpatialAppliedTransformStep = z.infer<
  typeof SpatialAppliedTransformStepSchema
>

export const SpatialExplicitTransformSpecSchema = z.looseObject({
  direction: TransformDirectionSchema.optional()
    .default("source-to-target")
    .describe(
      "Explicit direction of the declared transform chain: 'source-to-target' (forward) or 'target-to-source' (ITK pullback).",
    ),
  transforms: z
    .array(SpatialAffineTransformStepSchema)
    .max(32)
    .optional()
    .default([])
    .describe(
      "Ordered list of invertible 4x4 affine transforms applied strictly in declared array order.",
    ),
})

export type SpatialExplicitTransformSpec = z.infer<
  typeof SpatialExplicitTransformSpecSchema
>

export const SpatialResolvedTransformSummarySchema = z.looseObject({
  isIdentity: z.boolean(),
  direction: TransformDirectionSchema,
  transformCount: z.number().int().nonnegative(),
  appliedTransforms: z.array(SpatialAppliedTransformStepSchema),
  sourceToTargetMatrix: AffineMatrix4x4Schema,
  targetToSourceMatrix: AffineMatrix4x4Schema,
})

export type SpatialResolvedTransformSummary = z.infer<
  typeof SpatialResolvedTransformSummarySchema
>

// --- 1. spatial.compareGrids ---

export const SpatialCompareGridsInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  source: ArtifactRefSchema.describe(
    "Pinned source volume@rev or segmentation@rev artifact reference.",
  ),
  target: ArtifactRefSchema.describe(
    "Pinned target volume@rev or segmentation@rev artifact reference.",
  ),
  toleranceMm: z
    .number()
    .finite()
    .positive()
    .optional()
    .default(DEFAULT_SPATIAL_TRANSFORM_TOLERANCE_MM)
    .describe(
      "Physical LPS millimeter tolerance for grid equality comparison (default 1e-4 mm).",
    ),
})

export type SpatialCompareGridsInput = z.infer<
  typeof SpatialCompareGridsInputSchema
>

export const SpatialCompareGridsOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  algorithmId: z.literal(SPATIAL_COMPARE_GRIDS_ALGORITHM_ID),
  algorithmVersion: z.literal(SPATIAL_COMPARE_GRIDS_ALGORITHM_VERSION),
  source: ArtifactRefSchema,
  sourceKind: SpatialResourceKindSchema,
  target: ArtifactRefSchema,
  targetKind: SpatialResourceKindSchema,
  sourceGrid: RegularGridSchema,
  targetGrid: RegularGridSchema,
  toleranceMm: z.number().finite().positive(),
  relation: GridComparisonRelationSchema,
  sameFrameId: z.boolean(),
  sameDicomFrameOfReferenceUID: z.boolean(),
  sameDimensions: z.boolean(),
  sameDtype: z.boolean(),
  sameVoxelToWorld: z.boolean(),
  maxMatrixEntryDelta: z.number().finite().nonnegative(),
  maxCornerDeltaMm: z.number().finite().nonnegative(),
  originDeltaMm: z.number().finite().nonnegative(),
  originDeltaXYZMm: Vec3Schema,
  sourceSpacingMm: Vec3Schema,
  targetSpacingMm: Vec3Schema,
  spacingRatioXYZ: Vec3Schema,
  orientationDeltaDeg: z.number().finite().nonnegative(),
  axisAngleDeltaDegXYZ: Vec3Schema,
  requiresResample: z.boolean(),
  requiresExplicitFrameTransform: z.boolean(),
  differences: z.array(SafePublicStringSchema),
  explanation: SafePublicStringSchema,
})

export type SpatialCompareGridsOutput = z.infer<
  typeof SpatialCompareGridsOutputSchema
>

// --- 2. spatial.transformPoint ---

export const SpatialTransformPointInputSchema = z
  .looseObject({
    schemaVersion: z
      .literal(SCHEMA_VERSION)
      .optional()
      .default(SCHEMA_VERSION)
      .describe("Contract schema version (1)."),
    points: z
      .array(Vec3Schema)
      .min(1)
      .max(10_000)
      .describe("One or more 3D physical LPS millimeter points to transform."),
    sourceFrameId: SafePublicStringSchema.optional().describe(
      "Source spatial frameId (required unless resolved from sourceArtifact).",
    ),
    targetFrameId: SafePublicStringSchema.optional().describe(
      "Target spatial frameId (required unless resolved from targetArtifact).",
    ),
    sourceArtifact: ArtifactRefSchema.optional().describe(
      "Optional pinned source volume@rev or segmentation@rev artifact reference.",
    ),
    targetArtifact: ArtifactRefSchema.optional().describe(
      "Optional pinned target volume@rev or segmentation@rev artifact reference.",
    ),
    unit: z
      .literal("mm")
      .optional()
      .default("mm")
      .describe("Physical coordinate unit ('mm')."),
    coordinateSystem: z
      .literal("LPS")
      .optional()
      .default("LPS")
      .describe("Patient physical coordinate system ('LPS')."),
    direction: TransformDirectionSchema.optional()
      .default("source-to-target")
      .describe(
        "Explicit transform direction: 'source-to-target' or 'target-to-source'.",
      ),
    transforms: z
      .array(SpatialAffineTransformStepSchema)
      .max(32)
      .optional()
      .default([])
      .describe(
        "Explicit ordered affine transforms applied in declared order. Required when sourceFrameId !== targetFrameId unless registration is provided.",
      ),
    registration: ArtifactRefSchema.optional().describe(
      "Optional pinned registration@rev artifact whose LPS 4x4 transform supplies the cross-frame mapping (mutually exclusive with non-empty transforms).",
    ),
    verifyInverse: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "Whether to verify exact inverse round-trip error <= inverseToleranceMm (default true).",
      ),
    inverseToleranceMm: z
      .number()
      .finite()
      .positive()
      .optional()
      .default(DEFAULT_INVERSE_ROUNDTRIP_TOLERANCE_MM)
      .describe("Maximum allowed inverse round-trip error in mm (default 1e-6)."),
  })
  .superRefine((input, ctx) => {
    if (!input.sourceFrameId && !input.sourceArtifact) {
      ctx.addIssue({
        code: "custom",
        path: ["sourceFrameId"],
        message: 'Specify either "sourceFrameId" or "sourceArtifact".',
      })
    }
    if (!input.targetFrameId && !input.targetArtifact) {
      ctx.addIssue({
        code: "custom",
        path: ["targetFrameId"],
        message: 'Specify either "targetFrameId" or "targetArtifact".',
      })
    }
    if (input.registration !== undefined && input.transforms.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["registration"],
        message:
          'Specify either "registration" or explicit "transforms", not both.',
      })
    }
  })

export type SpatialTransformPointInput = z.infer<
  typeof SpatialTransformPointInputSchema
>

export const SpatialTransformedPointEntrySchema = z.looseObject({
  index: z.number().int().nonnegative(),
  inputPointLPS: Vec3Schema,
  transformedPointLPS: Vec3Schema,
  roundtripPointLPS: Vec3Schema.nullable(),
  inverseErrorMm: z.number().finite().nonnegative().nullable(),
})

export type SpatialTransformedPointEntry = z.infer<
  typeof SpatialTransformedPointEntrySchema
>

export const SpatialTransformPointOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  algorithmId: z.literal(SPATIAL_TRANSFORM_POINT_ALGORITHM_ID),
  algorithmVersion: z.literal(SPATIAL_TRANSFORM_POINT_ALGORITHM_VERSION),
  sourceFrameId: SafePublicStringSchema,
  targetFrameId: SafePublicStringSchema,
  inputFrameId: SafePublicStringSchema,
  outputFrameId: SafePublicStringSchema,
  sourceArtifact: ArtifactRefSchema.nullable(),
  targetArtifact: ArtifactRefSchema.nullable(),
  registration: ArtifactRefSchema.nullable().optional(),
  unit: z.literal("mm"),
  coordinateSystem: z.literal("LPS"),
  direction: TransformDirectionSchema,
  transformCount: z.number().int().nonnegative(),
  appliedTransforms: z.array(SpatialAppliedTransformStepSchema),
  compositeMatrix: AffineMatrix4x4Schema,
  inverseMatrix: AffineMatrix4x4Schema,
  sourceToTargetMatrix: AffineMatrix4x4Schema,
  targetToSourceMatrix: AffineMatrix4x4Schema,
  compositeDeterminant3x3: z.number().finite(),
  verifyInverse: z.boolean(),
  inverseToleranceMm: z.number().finite().positive(),
  maxInverseErrorMm: z.number().finite().nonnegative(),
  inverseVerified: z.boolean(),
  points: z.array(SpatialTransformedPointEntrySchema).min(1),
  transformedPoints: z.array(Vec3Schema).min(1),
})

export type SpatialTransformPointOutput = z.infer<
  typeof SpatialTransformPointOutputSchema
>

// --- 3. spatial.resample ---

export const SpatialResampleInputSchema = z
  .looseObject({
    schemaVersion: z
      .literal(SCHEMA_VERSION)
      .optional()
      .default(SCHEMA_VERSION)
      .describe("Contract schema version (1)."),
    source: ArtifactRefSchema.describe(
      "Pinned source volume@rev or segmentation@rev artifact reference to resample.",
    ),
    targetGrid: RegularGridSchema.optional().describe(
      "Explicit target RegularGrid in patient LPS mm space (mutually exclusive with targetGridArtifact).",
    ),
    targetGridArtifact: ArtifactRefSchema.optional().describe(
      "Pinned volume@rev or segmentation@rev artifact whose RegularGrid defines the target sampling grid (mutually exclusive with targetGrid).",
    ),
    transform: SpatialExplicitTransformSpecSchema.optional().describe(
      "Optional explicit ordered affine transform chain. Required whenever source and target spatial frameIds differ unless registration is provided.",
    ),
    registration: ArtifactRefSchema.optional().describe(
      "Optional pinned registration@rev artifact whose LPS 4x4 transform supplies the cross-frame mapping and is recorded in revision_sources provenance (mutually exclusive with non-empty transform).",
    ),
    interpolation: ResampleInterpolationSchema.optional().describe(
      "Interpolation policy: 'linear' | 'bspline' | 'nearest' for continuous volumes (default 'linear'); strictly 'nearest' for binary segmentations.",
    ),
    outsideValue: z
      .number()
      .finite()
      .optional()
      .describe(
        "Declared out-of-bounds padding value (default -1024 HU for CT volumes, 0 for non-HU volumes and binary masks; binary masks require 0).",
      ),
    toleranceMm: z
      .number()
      .finite()
      .positive()
      .optional()
      .default(DEFAULT_SPATIAL_TRANSFORM_TOLERANCE_MM)
      .describe("Spatial geometry tolerance in mm (default 1e-4)."),
    outputDtype: VoxelDtypeSchema.optional().describe(
      "Optional output voxel dtype override for continuous volume resampling.",
    ),
    name: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("Optional human-readable display name for the resampled artifact."),
    outputArtifactId: SafeIdSchema.optional().describe(
      "Optional explicit artifact ID for the new immutable resampled revision.",
    ),
  })
  .superRefine((input, ctx) => {
    const hasGrid = input.targetGrid !== undefined
    const hasArt = input.targetGridArtifact !== undefined
    if (hasGrid === hasArt) {
      ctx.addIssue({
        code: "custom",
        path: ["targetGrid"],
        message:
          'Specify exactly one of "targetGrid" or "targetGridArtifact".',
      })
    }
    if (
      input.registration !== undefined &&
      (input.transform?.transforms?.length ?? 0) > 0
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["registration"],
        message:
          'Specify either "registration" or explicit "transform", not both.',
      })
    }
  })

export type SpatialResampleInput = z.infer<typeof SpatialResampleInputSchema>

export const SpatialResampleValueRangeSchema = z.looseObject({
  min: z.number().finite(),
  max: z.number().finite(),
})

export type SpatialResampleValueRange = z.infer<
  typeof SpatialResampleValueRangeSchema
>

export const SpatialResampleVolumeSummarySchema = z.looseObject({
  computeAsset: AssetRefSchema,
  arrayDescriptor: VolumeArrayDescriptorSchema,
  binarySha256: Sha256HexSchema,
  intensityUnit: SafePublicStringSchema.nullable(),
  valueRange: SpatialResampleValueRangeSchema,
  outsideVoxelCount: z.number().int().nonnegative(),
})

export type SpatialResampleVolumeSummary = z.infer<
  typeof SpatialResampleVolumeSummarySchema
>

export const SpatialResampleSegmentationSummarySchema = z.looseObject({
  approvedHead: z.null(),
  segmentCount: z.number().int().min(1),
  segments: z.array(SegmentationSegmentRecordSchema).min(1),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})

export type SpatialResampleSegmentationSummary = z.infer<
  typeof SpatialResampleSegmentationSummarySchema
>

export const SpatialResampleOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  source: ArtifactRefSchema,
  sourceKind: SpatialResourceKindSchema,
  targetGridArtifact: ArtifactRefSchema.nullable(),
  registration: ArtifactRefSchema.nullable().optional(),
  output: ArtifactRefSchema,
  outputKind: SpatialResourceKindSchema,
  algorithmId: z.literal(SPATIAL_RESAMPLE_ALGORITHM_ID),
  algorithmVersion: z.literal(SPATIAL_RESAMPLE_ALGORITHM_VERSION),
  simpleItkVersion: SafePublicStringSchema,
  interpolation: ResampleInterpolationSchema,
  outsideValue: z.number().finite(),
  toleranceMm: z.number().finite().positive(),
  sourceGrid: RegularGridSchema,
  targetGrid: RegularGridSchema,
  transform: SpatialResolvedTransformSummarySchema,
  sourceContentSha256: Sha256HexSchema,
  outputContentSha256: Sha256HexSchema,
  volumeSummary: SpatialResampleVolumeSummarySchema.optional(),
  segmentationSummary: SpatialResampleSegmentationSummarySchema.optional(),
  computedAt: z.iso.datetime(),
})

export type SpatialResampleOutput = z.infer<typeof SpatialResampleOutputSchema>

// --- Python Worker Protocol Contracts: spatial.transformPoint & spatial.resample ---

export const WorkerSpatialTransformPointPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  points: z.array(Vec3Schema).min(1).max(10_000),
  sourceFrameId: SafePublicStringSchema,
  targetFrameId: SafePublicStringSchema,
  unit: z.literal("mm"),
  coordinateSystem: z.literal("LPS"),
  direction: TransformDirectionSchema,
  transforms: z.array(SpatialAffineTransformStepSchema).max(32),
  verifyInverse: z.boolean(),
  inverseToleranceMm: z.number().finite().positive(),
})

export type WorkerSpatialTransformPointPayload = z.infer<
  typeof WorkerSpatialTransformPointPayloadSchema
>

export const WorkerSpatialTransformPointDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  algorithmId: z.literal(SPATIAL_TRANSFORM_POINT_ALGORITHM_ID),
  algorithmVersion: z.literal(SPATIAL_TRANSFORM_POINT_ALGORITHM_VERSION),
  sourceFrameId: SafePublicStringSchema,
  targetFrameId: SafePublicStringSchema,
  inputFrameId: SafePublicStringSchema,
  outputFrameId: SafePublicStringSchema,
  unit: z.literal("mm"),
  coordinateSystem: z.literal("LPS"),
  direction: TransformDirectionSchema,
  transformCount: z.number().int().nonnegative(),
  appliedTransforms: z.array(SpatialAppliedTransformStepSchema),
  compositeMatrix: AffineMatrix4x4Schema,
  inverseMatrix: AffineMatrix4x4Schema,
  sourceToTargetMatrix: AffineMatrix4x4Schema,
  targetToSourceMatrix: AffineMatrix4x4Schema,
  compositeDeterminant3x3: z.number().finite(),
  verifyInverse: z.boolean(),
  inverseToleranceMm: z.number().finite().positive(),
  maxInverseErrorMm: z.number().finite().nonnegative(),
  inverseVerified: z.boolean(),
  points: z.array(SpatialTransformedPointEntrySchema).min(1),
  transformedPoints: z.array(Vec3Schema).min(1),
})

export type WorkerSpatialTransformPointData = z.infer<
  typeof WorkerSpatialTransformPointDataSchema
>

export const WorkerSpatialTransformPointRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("spatial.transformPoint"),
  payload: WorkerSpatialTransformPointPayloadSchema,
})

export type WorkerSpatialTransformPointRequest = z.infer<
  typeof WorkerSpatialTransformPointRequestSchema
>

export const WorkerSpatialTransformPointResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("spatial.transformPoint"),
  result: WorkerSpatialTransformPointDataSchema,
})

export type WorkerSpatialTransformPointResponse = z.infer<
  typeof WorkerSpatialTransformPointResponseSchema
>

export const WorkerSpatialResampleVolumeSpecSchema = z.looseObject({
  volumeBinaryPath: z.string().min(1),
  regularGrid: RegularGridSchema,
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
  intensityUnit: SafePublicStringSchema.nullable().optional(),
})

export type WorkerSpatialResampleVolumeSpec = z.infer<
  typeof WorkerSpatialResampleVolumeSpecSchema
>

export const WorkerSpatialResampleSegmentInputSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  description: SafePublicStringSchema.optional(),
  algorithmType: SafePublicStringSchema.optional(),
  algorithmName: SafePublicStringSchema.optional(),
  segmentedPropertyCategory: DicomCodedEntrySchema.optional(),
  segmentedPropertyType: DicomCodedEntrySchema.optional(),
  checkpointAssetId: SafeIdSchema.nullable(),
  checkpointPayloadPath: z.string().min(1).nullable(),
  checkpointManifest: MaskCheckpointManifestSchema,
  sourceLogicalMaskSha256: Sha256HexSchema,
})

export type WorkerSpatialResampleSegmentInput = z.infer<
  typeof WorkerSpatialResampleSegmentInputSchema
>

export const WorkerSpatialResamplePayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  sourceKind: SpatialResourceKindSchema,
  sourceGrid: RegularGridSchema,
  targetGrid: RegularGridSchema,
  transform: SpatialExplicitTransformSpecSchema.optional(),
  interpolation: ResampleInterpolationSchema,
  outsideValue: z.number().finite(),
  toleranceMm: z.number().finite().positive(),
  volume: WorkerSpatialResampleVolumeSpecSchema.optional(),
  segments: z
    .array(WorkerSpatialResampleSegmentInputSchema)
    .min(1)
    .max(256)
    .optional(),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: z.record(z.string(), z.unknown()).optional(),
})

export type WorkerSpatialResamplePayload = z.infer<
  typeof WorkerSpatialResamplePayloadSchema
>

export const WorkerSpatialResampleSegmentOutputSchema = z.looseObject({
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
})

export type WorkerSpatialResampleSegmentOutput = z.infer<
  typeof WorkerSpatialResampleSegmentOutputSchema
>

export const WorkerSpatialResampleDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  sourceKind: SpatialResourceKindSchema,
  algorithmId: z.literal(SPATIAL_RESAMPLE_ALGORITHM_ID),
  algorithmVersion: z.literal(SPATIAL_RESAMPLE_ALGORITHM_VERSION),
  simpleItkVersion: SafePublicStringSchema,
  interpolation: ResampleInterpolationSchema,
  outsideValue: z.number().finite(),
  toleranceMm: z.number().finite().positive(),
  sourceGrid: RegularGridSchema,
  targetGrid: RegularGridSchema,
  transform: SpatialResolvedTransformSummarySchema,
  computedAt: z.iso.datetime(),
  // Volume outputs
  stagedVolumeFileName: SafeRelativePathSchema.optional(),
  stagedVolumeSha256: Sha256HexSchema.optional(),
  stagedVolumeByteLength: z.number().int().positive().optional(),
  arrayDescriptor: VolumeArrayDescriptorSchema.optional(),
  intensityUnit: SafePublicStringSchema.nullable().optional(),
  valueRange: SpatialResampleValueRangeSchema.optional(),
  outsideVoxelCount: z.number().int().nonnegative().optional(),
  // Segmentation outputs
  segmentCount: z.number().int().min(1).optional(),
  segments: z.array(WorkerSpatialResampleSegmentOutputSchema).min(1).optional(),
  overlapSummary: z.array(SegmentationOverlapEntrySchema).optional(),
  contentDigestSha256: Sha256HexSchema.optional(),
  segmentationLogicalDigestSha256: Sha256HexSchema.optional(),
})

export type WorkerSpatialResampleData = z.infer<
  typeof WorkerSpatialResampleDataSchema
>

export const WorkerSpatialResampleRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("spatial.resample"),
  payload: WorkerSpatialResamplePayloadSchema,
})

export type WorkerSpatialResampleRequest = z.infer<
  typeof WorkerSpatialResampleRequestSchema
>

export const WorkerSpatialResampleResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("spatial.resample"),
  result: WorkerSpatialResampleDataSchema,
})

export type WorkerSpatialResampleResponse = z.infer<
  typeof WorkerSpatialResampleResponseSchema
>
