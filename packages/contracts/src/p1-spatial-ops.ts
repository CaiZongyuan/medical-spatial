import { z } from "zod"
import {
  RoiPolygonConstraintSchema,
  WorkerAnnotationOtherSegmentInputSchema,
  WorkerAnnotationTargetSegmentInputSchema,
} from "./annotation.js"
import {
  SafeRelativePathSchema,
  Sha256HexSchema,
  VoxelIndexXYZSchema,
} from "./dicom-decode.js"
import { SegmentationOverlapEntrySchema } from "./io-seg.js"
import {
  MaskBboxXYZHalfOpenSchema,
  MaskCheckpointManifestSchema,
  SafePublicStringSchema,
} from "./mask-checkpoint.js"
import { containsNestedLocalFilesystemPath } from "./paths.js"
import {
  AffineMatrix4x4Schema,
  ArtifactRefSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  Vec3Schema,
} from "./spatial.js"
import { SafeIdSchema } from "./store.js"

// =============================================================================
// Shared Worker Staged Segment & Volume Schemas for P1 Operators
// =============================================================================

export const WorkerP1UpdatedSegmentSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  voxelCount: z.number().int().nonnegative(),
  volumeMm3: z.number().finite().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  nonEmptySlices: z.array(z.number().int().nonnegative()),
  nonEmptySliceCount: z.number().int().nonnegative(),
  sliceDigestsSha256: z.array(Sha256HexSchema),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
  checkpointIndex: MaskCheckpointManifestSchema,
  stagedCheckpointFileName: SafeRelativePathSchema.nullable(),
  checkpointFileSha256: Sha256HexSchema.nullable(),
  checkpointFileByteLength: z.number().int().nonnegative(),
})

export type WorkerP1UpdatedSegment = z.infer<
  typeof WorkerP1UpdatedSegmentSchema
>

export const WorkerP1VolumeSpecSchema = z.looseObject({
  volumePath: z.string().min(1),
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
})

export type WorkerP1VolumeSpec = z.infer<typeof WorkerP1VolumeSpecSchema>

function refineDraftOrSegmentationTarget(
  input: {
    segmentation?: unknown
    draftId?: unknown
    expectedHead?: unknown
    expectedRevision?: unknown
  },
  ctx: z.RefinementCtx,
): void {
  const hasDraft = input.draftId !== undefined
  const hasSeg = input.segmentation !== undefined
  if (!hasDraft && !hasSeg) {
    ctx.addIssue({
      code: "custom",
      message: 'Specify either "draftId" (with "expectedRevision" or "expectedHead") or pinned "segmentation".',
    })
  }
  if (hasDraft) {
    if (
      input.expectedHead === undefined &&
      input.expectedRevision === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["expectedRevision"],
        message:
          'When targeting a draft ("draftId"), supply CAS "expectedRevision" or "expectedHead".',
      })
    }
    if (
      input.expectedHead !== undefined &&
      input.expectedRevision !== undefined &&
      (input.expectedHead as { revision?: number }).revision !==
        input.expectedRevision
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["expectedRevision"],
        message:
          '"expectedRevision" must match "expectedHead.revision" when both are provided.',
      })
    }
  }
}

// =============================================================================
// 1. Physical-mm SDF Morphology (segmentation.morphology)
// =============================================================================

export const MorphologyOperationKindSchema = z.enum([
  "dilate",
  "erode",
  "open",
  "close",
  "fillHoles",
])
export type MorphologyOperationKind = z.infer<
  typeof MorphologyOperationKindSchema
>

export const FillHolesModeSchema = z.enum(["3d", "per-slice-axial"])
export type FillHolesMode = z.infer<typeof FillHolesModeSchema>

export const SegmentationMorphologyInputSchema = z
  .looseObject({
    segmentation: ArtifactRefSchema.optional().describe(
      "Pinned source segmentation ({ id, revision }) when emitting a derived segmentation.",
    ),
    draftId: SafeIdSchema.optional().describe(
      "Target open draft identifier for in-draft mutation.",
    ),
    expectedHead: ArtifactRefSchema.optional().describe(
      "Expected current draft head ({ id, revision }) for CAS validation.",
    ),
    expectedRevision: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Expected current draft revision integer for CAS validation."),
    segmentId: SafeIdSchema.describe("Target segment identifier."),
    operation: MorphologyOperationKindSchema.describe(
      "Physical-mm morphology operation: dilate, erode, open, close, or fillHoles.",
    ),
    radiusMm: z
      .number()
      .finite()
      .gt(0)
      .lte(250)
      .optional()
      .describe(
        "Physical radius in mm (required and > 0 for dilate/erode/open/close; optional for fillHoles).",
      ),
    fillHolesMode: FillHolesModeSchema.optional()
      .default("3d")
      .describe("Fill holes dimensionality: '3d' (default) or 'per-slice-axial'."),
    roiIjk: MaskBboxXYZHalfOpenSchema.optional().describe(
      "Optional half-open 3D ROI [x0,x1,y0,y1,z0,z1]; voxels outside remain bit-for-bit identical.",
    ),
    allowedSegmentIds: z.array(SafeIdSchema).min(1).optional(),
    commentGrantId: SafeIdSchema.optional(),
    name: SafePublicStringSchema.optional(),
    segmentationArtifactId: SafeIdSchema.optional(),
  })
  .superRefine((input, ctx) => {
    refineDraftOrSegmentationTarget(input, ctx)
    if (input.operation !== "fillHoles" && input.radiusMm === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["radiusMm"],
        message: `"radiusMm" (> 0) is required for morphology operation "${input.operation}".`,
      })
    }
  })

export type SegmentationMorphologyInput = z.infer<
  typeof SegmentationMorphologyInputSchema
>

export const SegmentationMorphologyOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  outputMode: z.enum(["draft", "derived-segmentation"]),
  draftId: SafeIdSchema.nullable(),
  segmentation: ArtifactRefSchema,
  head: ArtifactRefSchema.nullable(),
  sourceSegmentation: ArtifactRefSchema,
  segmentId: SafeIdSchema,
  operation: MorphologyOperationKindSchema,
  radiusMm: z.number().finite().nullable(),
  fillHolesMode: FillHolesModeSchema.nullable(),
  roiIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  changed: z.boolean(),
  voxelCountBefore: z.number().int().nonnegative(),
  voxelCountAfter: z.number().int().nonnegative(),
  addedVoxelCount: z.number().int().nonnegative(),
  removedVoxelCount: z.number().int().nonnegative(),
  changedSlices: z.array(z.number().int().nonnegative()),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})

export type SegmentationMorphologyOutput = z.infer<
  typeof SegmentationMorphologyOutputSchema
>

export const WorkerP1LimitsSchema = z.looseObject({
  maxMemoryBytes: z.number().int().positive().optional(),
  reservedInteractiveBytes: z.number().int().nonnegative().optional(),
})
export type WorkerP1Limits = z.infer<typeof WorkerP1LimitsSchema>

export const WorkerSegmentationMorphologyPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  regularGrid: RegularGridSchema,
  targetSegment: WorkerAnnotationTargetSegmentInputSchema,
  otherSegments: z.array(WorkerAnnotationOtherSegmentInputSchema).default([]),
  existingOverlapSummary: z.array(SegmentationOverlapEntrySchema).default([]),
  operation: MorphologyOperationKindSchema,
  radiusMm: z.number().finite().optional(),
  fillHolesMode: FillHolesModeSchema.optional(),
  roiIjk: MaskBboxXYZHalfOpenSchema.optional(),
  roiPolygon: RoiPolygonConstraintSchema.optional(),
  skipStageOnNoChange: z.boolean().optional(),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: WorkerP1LimitsSchema.optional(),
})

export type WorkerSegmentationMorphologyPayload = z.infer<
  typeof WorkerSegmentationMorphologyPayloadSchema
>

export const WorkerSegmentationMorphologyDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  operation: MorphologyOperationKindSchema,
  radiusMm: z.number().finite().nullable(),
  fillHolesMode: FillHolesModeSchema.nullable(),
  roiIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  changed: z.boolean(),
  addedVoxelCount: z.number().int().nonnegative(),
  removedVoxelCount: z.number().int().nonnegative(),
  voxelCountBefore: z.number().int().nonnegative(),
  voxelCountAfter: z.number().int().nonnegative(),
  changedSlices: z.array(z.number().int().nonnegative()),
  updatedSegment: WorkerP1UpdatedSegmentSchema,
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})

export type WorkerSegmentationMorphologyData = z.infer<
  typeof WorkerSegmentationMorphologyDataSchema
>

export const WorkerSegmentationMorphologyRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("segmentation.morphology"),
  payload: WorkerSegmentationMorphologyPayloadSchema,
})

export const WorkerSegmentationMorphologyResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("segmentation.morphology"),
  result: WorkerSegmentationMorphologyDataSchema,
})

// =============================================================================
// 2. Connected Component Filtering (segmentation.filterIslands)
// =============================================================================

export const FilterIslandsModeSchema = z.enum([
  "keep-largest",
  "keep-top-k",
  "min-volume-mm3",
])
export type FilterIslandsMode = z.infer<typeof FilterIslandsModeSchema>

export const FilterIslandsConnectivitySchema = z.union([
  z.literal(6),
  z.literal(18),
  z.literal(26),
])
export type FilterIslandsConnectivity = z.infer<
  typeof FilterIslandsConnectivitySchema
>

export const SegmentationFilterIslandsInputSchema = z
  .looseObject({
    segmentation: ArtifactRefSchema.optional(),
    draftId: SafeIdSchema.optional(),
    expectedHead: ArtifactRefSchema.optional(),
    expectedRevision: z.number().int().min(1).optional(),
    segmentId: SafeIdSchema,
    mode: FilterIslandsModeSchema,
    topK: z.number().int().min(1).optional(),
    minVolumeMm3: z.number().finite().gt(0).optional(),
    connectivity: FilterIslandsConnectivitySchema.optional().default(26),
    roiIjk: MaskBboxXYZHalfOpenSchema.optional(),
    allowedSegmentIds: z.array(SafeIdSchema).min(1).optional(),
    commentGrantId: SafeIdSchema.optional(),
    name: SafePublicStringSchema.optional(),
    segmentationArtifactId: SafeIdSchema.optional(),
  })
  .superRefine((input, ctx) => {
    refineDraftOrSegmentationTarget(input, ctx)
    if (input.mode === "keep-top-k" && input.topK === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["topK"],
        message: '"topK" (>= 1) is required when mode is "keep-top-k".',
      })
    }
    if (input.mode === "min-volume-mm3" && input.minVolumeMm3 === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["minVolumeMm3"],
        message: '"minVolumeMm3" (> 0) is required when mode is "min-volume-mm3".',
      })
    }
  })

export type SegmentationFilterIslandsInput = z.infer<
  typeof SegmentationFilterIslandsInputSchema
>

export const SegmentationFilterIslandsOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  outputMode: z.enum(["draft", "derived-segmentation"]),
  draftId: SafeIdSchema.nullable(),
  segmentation: ArtifactRefSchema,
  head: ArtifactRefSchema.nullable(),
  sourceSegmentation: ArtifactRefSchema,
  segmentId: SafeIdSchema,
  mode: FilterIslandsModeSchema,
  connectivity: FilterIslandsConnectivitySchema,
  keptComponentCount: z.number().int().nonnegative(),
  removedComponentCount: z.number().int().nonnegative(),
  keptVoxelCount: z.number().int().nonnegative(),
  removedVoxelCount: z.number().int().nonnegative(),
  keptVolumeMl: z.number().finite().nonnegative(),
  removedVolumeMl: z.number().finite().nonnegative(),
  roiIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  changed: z.boolean(),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})

export type SegmentationFilterIslandsOutput = z.infer<
  typeof SegmentationFilterIslandsOutputSchema
>

export const WorkerSegmentationFilterIslandsPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  regularGrid: RegularGridSchema,
  targetSegment: WorkerAnnotationTargetSegmentInputSchema,
  otherSegments: z.array(WorkerAnnotationOtherSegmentInputSchema).default([]),
  existingOverlapSummary: z.array(SegmentationOverlapEntrySchema).default([]),
  mode: FilterIslandsModeSchema,
  topK: z.number().int().min(1).optional(),
  minVolumeMm3: z.number().finite().gt(0).optional(),
  connectivity: FilterIslandsConnectivitySchema.default(26),
  roiIjk: MaskBboxXYZHalfOpenSchema.optional(),
  roiPolygon: RoiPolygonConstraintSchema.optional(),
  skipStageOnNoChange: z.boolean().optional(),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: WorkerP1LimitsSchema.optional(),
})

export type WorkerSegmentationFilterIslandsPayload = z.infer<
  typeof WorkerSegmentationFilterIslandsPayloadSchema
>

export const WorkerSegmentationFilterIslandsDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  mode: FilterIslandsModeSchema,
  connectivity: FilterIslandsConnectivitySchema,
  keptComponentCount: z.number().int().nonnegative(),
  removedComponentCount: z.number().int().nonnegative(),
  keptVoxelCount: z.number().int().nonnegative(),
  removedVoxelCount: z.number().int().nonnegative(),
  keptVolumeMl: z.number().finite().nonnegative(),
  removedVolumeMl: z.number().finite().nonnegative(),
  roiIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  changed: z.boolean(),
  addedVoxelCount: z.number().int().nonnegative(),
  voxelCountBefore: z.number().int().nonnegative(),
  voxelCountAfter: z.number().int().nonnegative(),
  changedSlices: z.array(z.number().int().nonnegative()),
  updatedSegment: WorkerP1UpdatedSegmentSchema,
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})

export type WorkerSegmentationFilterIslandsData = z.infer<
  typeof WorkerSegmentationFilterIslandsDataSchema
>

export const WorkerSegmentationFilterIslandsRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("segmentation.filterIslands"),
  payload: WorkerSegmentationFilterIslandsPayloadSchema,
})

export const WorkerSegmentationFilterIslandsResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("segmentation.filterIslands"),
  result: WorkerSegmentationFilterIslandsDataSchema,
})

// =============================================================================
// 3. Sparse Key-Slice Interpolation (segmentation.interpolate)
// =============================================================================

export const InterpolateAxisSchema = z.enum(["z", "y", "x"])
export type InterpolateAxis = z.infer<typeof InterpolateAxisSchema>

export const SegmentationInterpolateInputSchema = z
  .looseObject({
    segmentation: ArtifactRefSchema.optional(),
    draftId: SafeIdSchema.optional(),
    expectedHead: ArtifactRefSchema.optional(),
    expectedRevision: z.number().int().min(1).optional(),
    segmentId: SafeIdSchema,
    axis: InterpolateAxisSchema.optional().default("z"),
    keySlices: z.array(z.number().int().nonnegative()).min(2).optional(),
    roiIjk: MaskBboxXYZHalfOpenSchema.optional(),
    allowedSegmentIds: z.array(SafeIdSchema).min(1).optional(),
    commentGrantId: SafeIdSchema.optional(),
    name: SafePublicStringSchema.optional(),
    segmentationArtifactId: SafeIdSchema.optional(),
  })
  .superRefine((input, ctx) => {
    refineDraftOrSegmentationTarget(input, ctx)
  })

export type SegmentationInterpolateInput = z.infer<
  typeof SegmentationInterpolateInputSchema
>

export const SegmentationInterpolateOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  outputMode: z.enum(["draft", "derived-segmentation"]),
  draftId: SafeIdSchema.nullable(),
  segmentation: ArtifactRefSchema,
  head: ArtifactRefSchema.nullable(),
  sourceSegmentation: ArtifactRefSchema,
  segmentId: SafeIdSchema,
  axis: InterpolateAxisSchema,
  keySlices: z.array(z.number().int().nonnegative()),
  interpolatedSliceCount: z.number().int().nonnegative(),
  addedVoxelCount: z.number().int().nonnegative(),
  totalVoxelCount: z.number().int().nonnegative(),
  roiIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  changed: z.boolean(),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})

export type SegmentationInterpolateOutput = z.infer<
  typeof SegmentationInterpolateOutputSchema
>

export const WorkerSegmentationInterpolatePayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  regularGrid: RegularGridSchema,
  targetSegment: WorkerAnnotationTargetSegmentInputSchema,
  otherSegments: z.array(WorkerAnnotationOtherSegmentInputSchema).default([]),
  existingOverlapSummary: z.array(SegmentationOverlapEntrySchema).default([]),
  axis: InterpolateAxisSchema.default("z"),
  keySlices: z.array(z.number().int().nonnegative()).optional(),
  roiIjk: MaskBboxXYZHalfOpenSchema.optional(),
  roiPolygon: RoiPolygonConstraintSchema.optional(),
  skipStageOnNoChange: z.boolean().optional(),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: WorkerP1LimitsSchema.optional(),
})

export type WorkerSegmentationInterpolatePayload = z.infer<
  typeof WorkerSegmentationInterpolatePayloadSchema
>

export const WorkerSegmentationInterpolateDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  axis: InterpolateAxisSchema,
  keySlices: z.array(z.number().int().nonnegative()),
  interpolatedSliceCount: z.number().int().nonnegative(),
  addedVoxelCount: z.number().int().nonnegative(),
  removedVoxelCount: z.number().int().nonnegative(),
  totalVoxelCount: z.number().int().nonnegative(),
  voxelCountBefore: z.number().int().nonnegative(),
  voxelCountAfter: z.number().int().nonnegative(),
  changedSlices: z.array(z.number().int().nonnegative()),
  roiIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  changed: z.boolean(),
  updatedSegment: WorkerP1UpdatedSegmentSchema,
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})

export type WorkerSegmentationInterpolateData = z.infer<
  typeof WorkerSegmentationInterpolateDataSchema
>

export const WorkerSegmentationInterpolateRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("segmentation.interpolate"),
  payload: WorkerSegmentationInterpolatePayloadSchema,
})

export const WorkerSegmentationInterpolateResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("segmentation.interpolate"),
  result: WorkerSegmentationInterpolateDataSchema,
})

// =============================================================================
// 4. Bounded Region Growing with Leak-Protection Fuse (segmentation.regionGrow)
// =============================================================================

export const RegionGrowMethodSchema = z.enum([
  "connected-threshold",
  "confidence-connected",
])
export type RegionGrowMethod = z.infer<typeof RegionGrowMethodSchema>

export const RegionGrowCombineModeSchema = z.enum(["union", "replace"])
export type RegionGrowCombineMode = z.infer<typeof RegionGrowCombineModeSchema>

export const SegmentationRegionGrowInputSchema = z
  .looseObject({
    volume: ArtifactRefSchema.describe(
      "Pinned intensity volume ({ id, revision }) matching the target segmentation grid.",
    ),
    segmentation: ArtifactRefSchema.optional(),
    draftId: SafeIdSchema.optional(),
    expectedHead: ArtifactRefSchema.optional(),
    expectedRevision: z.number().int().min(1).optional(),
    segmentId: SafeIdSchema,
    seedsLPS: z
      .array(Vec3Schema)
      .min(1)
      .max(16)
      .describe("1..16 patient LPS mm seed coordinates inside volume and ROI."),
    method: RegionGrowMethodSchema,
    lowerIntensity: z.number().finite().optional(),
    upperIntensity: z.number().finite().optional(),
    multiplier: z.number().finite().gt(0).optional(),
    iterations: z.number().int().min(0).max(20).optional(),
    initialNeighborhoodRadius: z.number().int().min(0).max(5).optional(),
    combineMode: RegionGrowCombineModeSchema.optional().default("union"),
    maxRadiusMm: z
      .number()
      .finite()
      .gt(0)
      .lte(250)
      .describe("Mandatory physical Euclidean distance envelope (mm) from seeds."),
    maxGrowthVoxels: z
      .number()
      .int()
      .min(1)
      .describe(
        "Mandatory leak-protection voxel fuse; fails closed with LIMIT_EXCEEDED if exceeded.",
      ),
    roiIjk: MaskBboxXYZHalfOpenSchema.optional(),
    allowedSegmentIds: z.array(SafeIdSchema).min(1).optional(),
    commentGrantId: SafeIdSchema.optional(),
    name: SafePublicStringSchema.optional(),
    segmentationArtifactId: SafeIdSchema.optional(),
  })
  .superRefine((input, ctx) => {
    refineDraftOrSegmentationTarget(input, ctx)
    if (input.method === "connected-threshold") {
      if (
        input.lowerIntensity === undefined ||
        input.upperIntensity === undefined
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["lowerIntensity"],
          message:
            '"lowerIntensity" and "upperIntensity" are required for "connected-threshold".',
        })
      } else if (input.lowerIntensity > input.upperIntensity) {
        ctx.addIssue({
          code: "custom",
          path: ["lowerIntensity"],
          message: '"lowerIntensity" must be <= "upperIntensity".',
        })
      }
    }
  })

export type SegmentationRegionGrowInput = z.infer<
  typeof SegmentationRegionGrowInputSchema
>

export const SegmentationRegionGrowOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  outputMode: z.enum(["draft", "derived-segmentation"]),
  draftId: SafeIdSchema.nullable(),
  volume: ArtifactRefSchema,
  segmentation: ArtifactRefSchema,
  head: ArtifactRefSchema.nullable(),
  sourceSegmentation: ArtifactRefSchema,
  segmentId: SafeIdSchema,
  method: RegionGrowMethodSchema,
  combineMode: RegionGrowCombineModeSchema,
  seedVoxelsIjk: z.array(VoxelIndexXYZSchema),
  grownVoxelCount: z.number().int().nonnegative(),
  grownVolumeMl: z.number().finite().nonnegative(),
  maxRadiusMm: z.number().finite().positive(),
  maxGrowthVoxels: z.number().int().min(1),
  roiIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  changed: z.boolean(),
  addedVoxelCount: z.number().int().nonnegative(),
  removedVoxelCount: z.number().int().nonnegative(),
  voxelCountAfter: z.number().int().nonnegative(),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})

export type SegmentationRegionGrowOutput = z.infer<
  typeof SegmentationRegionGrowOutputSchema
>

export const WorkerSegmentationRegionGrowPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  regularGrid: RegularGridSchema,
  volume: WorkerP1VolumeSpecSchema,
  targetSegment: WorkerAnnotationTargetSegmentInputSchema,
  otherSegments: z.array(WorkerAnnotationOtherSegmentInputSchema).default([]),
  existingOverlapSummary: z.array(SegmentationOverlapEntrySchema).default([]),
  seedsLPS: z.array(Vec3Schema).min(1).max(16),
  method: RegionGrowMethodSchema,
  lowerIntensity: z.number().finite().optional(),
  upperIntensity: z.number().finite().optional(),
  multiplier: z.number().finite().gt(0).optional(),
  iterations: z.number().int().min(0).max(20).optional(),
  initialNeighborhoodRadius: z.number().int().min(0).max(5).optional(),
  combineMode: RegionGrowCombineModeSchema.default("union"),
  maxRadiusMm: z.number().finite().gt(0).lte(250),
  maxGrowthVoxels: z.number().int().min(1),
  roiIjk: MaskBboxXYZHalfOpenSchema.optional(),
  roiPolygon: RoiPolygonConstraintSchema.optional(),
  skipStageOnNoChange: z.boolean().optional(),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: WorkerP1LimitsSchema.optional(),
})

export type WorkerSegmentationRegionGrowPayload = z.infer<
  typeof WorkerSegmentationRegionGrowPayloadSchema
>

export const WorkerSegmentationRegionGrowDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  method: RegionGrowMethodSchema,
  combineMode: RegionGrowCombineModeSchema,
  seedVoxelsIjk: z.array(VoxelIndexXYZSchema),
  grownVoxelCount: z.number().int().nonnegative(),
  grownVolumeMl: z.number().finite().nonnegative(),
  maxRadiusMm: z.number().finite().positive(),
  maxGrowthVoxels: z.number().int().min(1),
  roiIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  changed: z.boolean(),
  addedVoxelCount: z.number().int().nonnegative(),
  removedVoxelCount: z.number().int().nonnegative(),
  voxelCountBefore: z.number().int().nonnegative(),
  voxelCountAfter: z.number().int().nonnegative(),
  changedSlices: z.array(z.number().int().nonnegative()),
  updatedSegment: WorkerP1UpdatedSegmentSchema,
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})

export type WorkerSegmentationRegionGrowData = z.infer<
  typeof WorkerSegmentationRegionGrowDataSchema
>

export const WorkerSegmentationRegionGrowRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("segmentation.regionGrow"),
  payload: WorkerSegmentationRegionGrowPayloadSchema,
})

export const WorkerSegmentationRegionGrowResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("segmentation.regionGrow"),
  result: WorkerSegmentationRegionGrowDataSchema,
})

// =============================================================================
// 5. Rigid/Affine Registration (spatial.register) & "registration" Artifact
// =============================================================================

export const RegistrationTransformTypeSchema = z.enum(["rigid", "affine"])
export type RegistrationTransformType = z.infer<
  typeof RegistrationTransformTypeSchema
>

export const RegistrationHandednessSchema = z.enum([
  "radiological",
  "neurological",
])
export type RegistrationHandedness = z.infer<
  typeof RegistrationHandednessSchema
>

export const RegistrationSourceMethodSchema = z.enum([
  "sitk-mattes-mi",
  "fsl-flirt",
])
export type RegistrationSourceMethod = z.infer<
  typeof RegistrationSourceMethodSchema
>

export const RegistrationPayloadSchema = z
  .looseObject({
    schemaVersion: z.literal(SCHEMA_VERSION),
    kind: z.literal("registration"),
    fixedVolumeRef: ArtifactRefSchema,
    movingVolumeRef: ArtifactRefSchema,
    fixedFrameId: SafePublicStringSchema,
    movingFrameId: SafePublicStringSchema,
    transformType: RegistrationTransformTypeSchema,
    coordinateSystem: z.literal("LPS"),
    unit: z.literal("mm"),
    movingToFixedLPS: AffineMatrix4x4Schema,
    fixedToMovingLPS: AffineMatrix4x4Schema,
    metric: z.enum(["mattes-mutual-information", "external-flirt"]),
    sourceMethod: RegistrationSourceMethodSchema.optional(),
    initialMetricValue: z.number().finite().optional(),
    finalMetricValue: z.number().finite().optional(),
    optimizerStopCondition: SafePublicStringSchema.optional(),
    iterations: z.number().int().nonnegative().optional(),
    inverseRoundTripMaxErrorMm: z.number().finite().nonnegative(),
    matrixInverseMaxError: z.number().finite().nonnegative().optional(),
    pyramidShrinkFactors: z.array(z.number().int().min(1)).optional(),
    pyramidSmoothingSigmasMm: z.array(z.number().finite().nonnegative()).optional(),
    histogramBins: z.number().int().min(16).max(256).optional(),
    flirtMatrix: AffineMatrix4x4Schema.optional(),
    movingHandedness: RegistrationHandednessSchema.optional(),
    fixedHandedness: RegistrationHandednessSchema.optional(),
    xAxisFlipAppliedMoving: z.boolean().optional(),
    xAxisFlipAppliedFixed: z.boolean().optional(),
    determinantMovingToFixed: z.number().finite().optional(),
    computedAt: z.iso.datetime(),
  })
  .refine((val) => !containsNestedLocalFilesystemPath(val), {
    message: "Registration payload must not leak local filesystem paths.",
  })

export type RegistrationPayload = z.infer<typeof RegistrationPayloadSchema>

export const SpatialRegisterInputSchema = z.looseObject({
  fixedVolume: ArtifactRefSchema.describe(
    "Pinned fixed reference volume ({ id, revision }).",
  ),
  movingVolume: ArtifactRefSchema.describe(
    "Pinned moving volume ({ id, revision }) to register to fixedVolume.",
  ),
  transformType: RegistrationTransformTypeSchema.optional()
    .default("rigid")
    .describe("Linear registration transform type: 'rigid' (Euler3D) or 'affine'."),
  histogramBins: z.number().int().min(16).max(256).optional().default(80),
  maxIterations: z.number().int().min(10).max(2000).optional().default(400),
  samplingPercentage: z.number().finite().gt(0).lte(1).optional(),
  samplingSeed: z.number().int().nonnegative().optional().default(42),
  name: SafePublicStringSchema.optional(),
  registrationArtifactId: SafeIdSchema.optional(),
})

export type SpatialRegisterInput = z.infer<typeof SpatialRegisterInputSchema>

export const SpatialRegisterOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  registration: ArtifactRefSchema,
  fixedVolumeRef: ArtifactRefSchema,
  movingVolumeRef: ArtifactRefSchema,
  fixedFrameId: SafePublicStringSchema,
  movingFrameId: SafePublicStringSchema,
  transformType: RegistrationTransformTypeSchema,
  metric: z.literal("mattes-mutual-information"),
  movingToFixedLPS: AffineMatrix4x4Schema,
  fixedToMovingLPS: AffineMatrix4x4Schema,
  initialMetricValue: z.number().finite(),
  finalMetricValue: z.number().finite(),
  optimizerStopCondition: SafePublicStringSchema,
  iterations: z.number().int().nonnegative(),
  inverseRoundTripMaxErrorMm: z.number().finite().nonnegative(),
  computedAt: z.iso.datetime(),
})

export type SpatialRegisterOutput = z.infer<typeof SpatialRegisterOutputSchema>

export const WorkerSpatialRegisterPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  fixedVolume: WorkerP1VolumeSpecSchema,
  movingVolume: WorkerP1VolumeSpecSchema,
  transformType: RegistrationTransformTypeSchema.default("rigid"),
  histogramBins: z.number().int().min(16).max(256).default(80),
  maxIterations: z.number().int().min(10).max(2000).default(400),
  samplingPercentage: z.number().finite().gt(0).lte(1).optional(),
  samplingSeed: z.number().int().nonnegative().default(42),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  limits: WorkerP1LimitsSchema.optional(),
})

export type WorkerSpatialRegisterPayload = z.infer<
  typeof WorkerSpatialRegisterPayloadSchema
>

export const WorkerSpatialRegisterDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  fixedFrameId: SafePublicStringSchema,
  movingFrameId: SafePublicStringSchema,
  transformType: RegistrationTransformTypeSchema,
  metric: z.literal("mattes-mutual-information"),
  fixedToMovingLPS: AffineMatrix4x4Schema,
  movingToFixedLPS: AffineMatrix4x4Schema,
  initialMetricValue: z.number().finite(),
  finalMetricValue: z.number().finite(),
  optimizerStopCondition: SafePublicStringSchema,
  iterations: z.number().int().nonnegative(),
  inverseRoundTripMaxErrorMm: z.number().finite().nonnegative(),
  matrixInverseMaxError: z.number().finite().nonnegative(),
  pyramidShrinkFactors: z.array(z.number().int().min(1)),
  pyramidSmoothingSigmasMm: z.array(z.number().finite().nonnegative()),
  histogramBins: z.number().int().min(16).max(256),
  computedAt: z.iso.datetime(),
})

export type WorkerSpatialRegisterData = z.infer<
  typeof WorkerSpatialRegisterDataSchema
>

export const WorkerSpatialRegisterRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("spatial.register"),
  payload: WorkerSpatialRegisterPayloadSchema,
})

export const WorkerSpatialRegisterResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("spatial.register"),
  result: WorkerSpatialRegisterDataSchema,
})

// =============================================================================
// 6. Vascular Territory Partitioning & Ridge Centerline (vascular.territory)
// =============================================================================

export const VascularTerritorySegmentMetricSchema = z.looseObject({
  vesselSegmentId: SafeIdSchema,
  vesselLabel: SafePublicStringSchema,
  territorySegmentId: SafeIdSchema,
  territoryLabel: SafePublicStringSchema,
  voxelCount: z.number().int().nonnegative(),
  volumeMm3: z.number().finite().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
  fractionOfOrgan: z.number().finite().min(0).max(1),
  meanDistanceToVesselMm: z.number().finite().nonnegative().nullable(),
  maxDistanceToVesselMm: z.number().finite().nonnegative().nullable(),
})

export type VascularTerritorySegmentMetric = z.infer<
  typeof VascularTerritorySegmentMetricSchema
>

export const VascularCenterlineResultSchema = z.looseObject({
  pointCount: z.number().int().min(2),
  polylineLPS: z.array(Vec3Schema).min(2),
  arcLengthMm: z.number().finite().nonnegative(),
  meanRadiusMm: z.number().finite().nonnegative(),
  minRadiusMm: z.number().finite().nonnegative(),
  maxRadiusMm: z.number().finite().nonnegative(),
  startVoxelIjk: VoxelIndexXYZSchema,
  endVoxelIjk: VoxelIndexXYZSchema,
})

export type VascularCenterlineResult = z.infer<
  typeof VascularCenterlineResultSchema
>

export const VascularTerritoryMeasurementPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("measurement"),
  measurementKind: z.literal("vascular.territory"),
  sourceSegmentation: ArtifactRefSchema,
  territorySegmentation: ArtifactRefSchema,
  organSegmentId: SafeIdSchema,
  vesselSegmentIds: z.array(SafeIdSchema).min(2).max(16),
  grid: RegularGridSchema,
  organVoxelCount: z.number().int().positive(),
  organVolumeMm3: z.number().finite().positive(),
  organVolumeMl: z.number().finite().positive(),
  territoryVoxelSum: z.number().int().positive(),
  conserved: z.boolean(),
  territories: z.array(VascularTerritorySegmentMetricSchema).min(2),
  centerline: VascularCenterlineResultSchema.nullable(),
  computedAt: z.iso.datetime(),
})

export type VascularTerritoryMeasurementPayload = z.infer<
  typeof VascularTerritoryMeasurementPayloadSchema
>

export const VascularTerritoryInputSchema = z
  .looseObject({
    segmentation: ArtifactRefSchema.describe(
      "Pinned segmentation ({ id, revision }) containing organ and vessel segments on the same RegularGrid.",
    ),
    organSegmentId: SafeIdSchema.describe("Organ parenchyma segmentId (e.g. Liver)."),
    vesselSegmentIds: z
      .array(SafeIdSchema)
      .min(2)
      .max(16)
      .describe("2..16 distinct vessel branch segmentIds in deterministic tie-break order."),
    computeCenterline: z.boolean().optional().default(false),
    centerlineSegmentId: SafeIdSchema.optional(),
    centerlineEndpointsLPS: z.tuple([Vec3Schema, Vec3Schema]).optional(),
    name: SafePublicStringSchema.optional(),
    segmentationArtifactId: SafeIdSchema.optional(),
    measurementArtifactId: SafeIdSchema.optional(),
  })
  .superRefine((input, ctx) => {
    const uniq = new Set(input.vesselSegmentIds)
    if (uniq.size !== input.vesselSegmentIds.length) {
      ctx.addIssue({
        code: "custom",
        path: ["vesselSegmentIds"],
        message: '"vesselSegmentIds" must contain distinct segmentIds.',
      })
    }
    if (
      input.centerlineSegmentId !== undefined &&
      !uniq.has(input.centerlineSegmentId)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["centerlineSegmentId"],
        message:
          '"centerlineSegmentId" must be one of the supplied "vesselSegmentIds".',
      })
    }
    if (
      input.computeCenterline &&
      input.centerlineEndpointsLPS === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["centerlineEndpointsLPS"],
        message:
          '"centerlineEndpointsLPS" ([startLPS, endLPS]) is required when computeCenterline is true.',
      })
    }
  })

export type VascularTerritoryInput = z.infer<
  typeof VascularTerritoryInputSchema
>

export const VascularTerritoryOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  sourceSegmentation: ArtifactRefSchema,
  territorySegmentation: ArtifactRefSchema,
  measurement: ArtifactRefSchema,
  organSegmentId: SafeIdSchema,
  organVoxelCount: z.number().int().positive(),
  organVolumeMm3: z.number().finite().positive(),
  organVolumeMl: z.number().finite().positive(),
  territoryVoxelSum: z.number().int().positive(),
  conserved: z.boolean(),
  territories: z.array(VascularTerritorySegmentMetricSchema).min(2),
  centerline: VascularCenterlineResultSchema.nullable(),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
  computedAt: z.iso.datetime(),
})

export type VascularTerritoryOutput = z.infer<
  typeof VascularTerritoryOutputSchema
>

export const WorkerVascularTerritoryPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  regularGrid: RegularGridSchema,
  organSegment: WorkerAnnotationTargetSegmentInputSchema,
  vesselSegments: z.array(WorkerAnnotationTargetSegmentInputSchema).min(2).max(16),
  computeCenterline: z.boolean().default(false),
  centerlineSegmentId: SafeIdSchema.optional(),
  centerlineEndpointsLPS: z.tuple([Vec3Schema, Vec3Schema]).optional(),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: WorkerP1LimitsSchema.optional(),
})

export type WorkerVascularTerritoryPayload = z.infer<
  typeof WorkerVascularTerritoryPayloadSchema
>

export const WorkerVascularTerritoryDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  organSegmentId: SafeIdSchema,
  organVoxelCount: z.number().int().positive(),
  organVolumeMm3: z.number().finite().positive(),
  organVolumeMl: z.number().finite().positive(),
  territoryVoxelSum: z.number().int().positive(),
  conserved: z.boolean(),
  territories: z
    .array(
      VascularTerritorySegmentMetricSchema.extend({
        stagedSegment: WorkerP1UpdatedSegmentSchema,
      }),
    )
    .min(2),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
  centerline: VascularCenterlineResultSchema.nullable(),
  stagedReportFileName: SafeRelativePathSchema,
  stagedReportSha256: Sha256HexSchema,
  stagedReportByteLength: z.number().int().positive(),
  computedAt: z.iso.datetime(),
})

export type WorkerVascularTerritoryData = z.infer<
  typeof WorkerVascularTerritoryDataSchema
>

export const WorkerVascularTerritoryRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("vascular.territory"),
  payload: WorkerVascularTerritoryPayloadSchema,
})

export const WorkerVascularTerritoryResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("vascular.territory"),
  result: WorkerVascularTerritoryDataSchema,
})

// =============================================================================
// 7. FSL FLIRT -> LPS Registration Importer (spatial.importFlirtRegistration)
// =============================================================================

export const SpatialImportFlirtRegistrationInputSchema = z
  .looseObject({
    fixedVolume: ArtifactRefSchema.describe(
      "Pinned fixed reference volume ({ id, revision }) used as FLIRT -ref.",
    ),
    movingVolume: ArtifactRefSchema.describe(
      "Pinned moving volume ({ id, revision }) used as FLIRT -in.",
    ),
    flirtMatrix: AffineMatrix4x4Schema.optional().describe(
      "Row-major 16-number FSL FLIRT 4x4 matrix mapping moving FSL scaled-voxel coords to fixed FSL scaled-voxel coords.",
    ),
    flirtMatrixText: SafePublicStringSchema.max(4096)
      .optional()
      .describe(
        "Standard 4-line whitespace-delimited FSL FLIRT .mat text contents (never a local file path).",
      ),
    transformType: RegistrationTransformTypeSchema.optional()
      .default("affine")
      .describe("Linear registration transform type ('rigid' or 'affine')."),
    name: SafePublicStringSchema.optional(),
    registrationArtifactId: SafeIdSchema.optional(),
  })
  .superRefine((input, ctx) => {
    const hasArr = input.flirtMatrix !== undefined
    const hasTxt = input.flirtMatrixText !== undefined
    if (hasArr === hasTxt) {
      ctx.addIssue({
        code: "custom",
        path: ["flirtMatrix"],
        message:
          'Specify exactly one of "flirtMatrix" (16-number array) or "flirtMatrixText" (4-line .mat text).',
      })
    }
  })

export type SpatialImportFlirtRegistrationInput = z.infer<
  typeof SpatialImportFlirtRegistrationInputSchema
>

export const SpatialImportFlirtRegistrationOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  registration: ArtifactRefSchema,
  fixedVolumeRef: ArtifactRefSchema,
  movingVolumeRef: ArtifactRefSchema,
  fixedFrameId: SafePublicStringSchema,
  movingFrameId: SafePublicStringSchema,
  transformType: RegistrationTransformTypeSchema,
  sourceMethod: z.literal("fsl-flirt"),
  metric: z.literal("external-flirt"),
  flirtMatrix: AffineMatrix4x4Schema,
  movingToFixedLPS: AffineMatrix4x4Schema,
  fixedToMovingLPS: AffineMatrix4x4Schema,
  movingHandedness: RegistrationHandednessSchema,
  fixedHandedness: RegistrationHandednessSchema,
  xAxisFlipAppliedMoving: z.boolean(),
  xAxisFlipAppliedFixed: z.boolean(),
  determinantMovingToFixed: z.number().finite(),
  matrixInverseMaxError: z.number().finite().nonnegative(),
  inverseRoundTripMaxErrorMm: z.number().finite().nonnegative(),
  computedAt: z.iso.datetime(),
})

export type SpatialImportFlirtRegistrationOutput = z.infer<
  typeof SpatialImportFlirtRegistrationOutputSchema
>

export const WorkerSpatialImportFlirtPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  fixedGrid: RegularGridSchema,
  movingGrid: RegularGridSchema,
  flirtMatrix: AffineMatrix4x4Schema.optional(),
  flirtMatrixText: z.string().min(1).max(4096).optional(),
  transformType: RegistrationTransformTypeSchema.default("affine"),
})

export type WorkerSpatialImportFlirtPayload = z.infer<
  typeof WorkerSpatialImportFlirtPayloadSchema
>

export const WorkerSpatialImportFlirtDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  fixedFrameId: SafePublicStringSchema,
  movingFrameId: SafePublicStringSchema,
  transformType: RegistrationTransformTypeSchema,
  sourceMethod: z.literal("fsl-flirt"),
  metric: z.literal("external-flirt"),
  flirtMatrix: AffineMatrix4x4Schema,
  movingToFixedLPS: AffineMatrix4x4Schema,
  fixedToMovingLPS: AffineMatrix4x4Schema,
  movingHandedness: RegistrationHandednessSchema,
  fixedHandedness: RegistrationHandednessSchema,
  xAxisFlipAppliedMoving: z.boolean(),
  xAxisFlipAppliedFixed: z.boolean(),
  determinantMovingToFixed: z.number().finite(),
  matrixInverseMaxError: z.number().finite().nonnegative(),
  inverseRoundTripMaxErrorMm: z.number().finite().nonnegative(),
  computedAt: z.iso.datetime(),
})

export type WorkerSpatialImportFlirtData = z.infer<
  typeof WorkerSpatialImportFlirtDataSchema
>

export const WorkerSpatialImportFlirtRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("spatial.importFlirtRegistration"),
  payload: WorkerSpatialImportFlirtPayloadSchema,
})

export const WorkerSpatialImportFlirtResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("spatial.importFlirtRegistration"),
  result: WorkerSpatialImportFlirtDataSchema,
})
