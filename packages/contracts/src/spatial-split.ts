import { z } from "zod"
import { DraftRecordSchema } from "./annotation.js"
import { SafeRelativePathSchema, Sha256HexSchema } from "./dicom-decode.js"
import { SegmentationOverlapEntrySchema } from "./io-seg.js"
import {
  MaskBboxXYZHalfOpenSchema,
  SafePublicStringSchema,
} from "./mask-checkpoint.js"
import { WorkerResourceLimitsSchema } from "./scheduler.js"
import { DisplayLayerStateSchema } from "./segment-ops.js"
import {
  SegmentationOperandSummarySchema,
  WorkerBooleanExistingSegmentInputSchema,
  WorkerBooleanSegmentInputSchema,
  WorkerStagedSegmentResultSchema,
} from "./spatial-boolean.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  Vec3Schema,
} from "./spatial.js"
import { SafeIdSchema } from "./store.js"

// --- Spatial Split By Plane Constants (MS-51 / SP-02.d) ---

export const SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID =
  "spatial.split-by-plane.voxel-center-lps" as const
export const SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION = "1.0.0" as const

export const DEFAULT_PLANE_TOLERANCE_MM = 1e-6 as const
export const MAX_PLANE_TOLERANCE_MM = 0.1 as const
export const PLANE_NORMAL_ZERO_EPSILON = 1e-9 as const
export const PLANE_UNIT_NORMAL_TOLERANCE = 1e-3 as const

export const SPLIT_GEOMETRIC_RATIO_SCOPE =
  "research-only-geometric-volume" as const
export const SPLIT_CLINICAL_DISCLAIMER =
  "Geometric volume split ratios are for research-only spatial quantification and do not represent functional liver remnant (FLR), physiological reserve, or clinical resectability advice." as const

export const PlaneOnPlaneSideSchema = z.enum(["positive", "negative"])
export type PlaneOnPlaneSide = z.infer<typeof PlaneOnPlaneSideSchema>

export const SplitByPlaneOutputModeSchema = z.enum([
  "derived-segmentation",
  "draft-segment",
])
export type SplitByPlaneOutputMode = z.infer<
  typeof SplitByPlaneOutputModeSchema
>

export const SplitHalfSideSchema = z.enum(["positive", "negative"])
export type SplitHalfSide = z.infer<typeof SplitHalfSideSchema>

export const PLANE_SPLIT_SIGNED_DISTANCE_FORMULA =
  "d(i,j,k) = (voxelToWorld * [i,j,k,1] - planeOriginLPS) . unitNormalLPS" as const

export const PLANE_SPLIT_NORMAL_REVERSAL_RULE =
  "Negating planeNormalLPS negates d(i,j,k) for every voxel center: all strictly off-plane voxels (|d| > planeToleranceMm) swap sides exactly between positive and negative. On-plane voxels (|d| <= planeToleranceMm) continue to follow onPlaneSide; negating planeNormalLPS and flipping onPlaneSide swaps both outputs bit-for-bit identically even when onPlaneVoxelCount > 0." as const

export function describeOnPlaneOwnershipRule(
  onPlaneSide: PlaneOnPlaneSide,
  planeToleranceMm: number,
): string {
  if (onPlaneSide === "positive") {
    return `On-plane voxel centers (|d| <= ${planeToleranceMm} mm) are assigned to positive: d >= -${planeToleranceMm} -> positive, d < -${planeToleranceMm} -> negative.`
  }
  return `On-plane voxel centers (|d| <= ${planeToleranceMm} mm) are assigned to negative: d > ${planeToleranceMm} -> positive, d <= ${planeToleranceMm} -> negative.`
}

// --- Published Plane Definition, Semantics & Conservation Schemas ---

export const PlaneSplitSemanticsSchema = z.looseObject({
  coordinateBasis: z.literal("voxel-center-lps-mm"),
  signedDistanceFormula: z.literal(PLANE_SPLIT_SIGNED_DISTANCE_FORMULA),
  displayClipPlaneUsed: z.literal(false),
  onPlaneSide: PlaneOnPlaneSideSchema,
  onPlaneOwnershipRule: z.string().min(1),
  planeToleranceMm: z.number().finite().nonnegative(),
  unitNormalTolerance: z.number().finite().positive(),
  zeroNormalEpsilon: z.number().finite().positive(),
  normalReversalRule: z.literal(PLANE_SPLIT_NORMAL_REVERSAL_RULE),
})
export type PlaneSplitSemantics = z.infer<typeof PlaneSplitSemanticsSchema>

export const SplitPlaneDefinitionSchema = z.looseObject({
  frameId: SafePublicStringSchema,
  coordinateSystem: z.literal("LPS"),
  unit: z.literal("mm"),
  originLPS: Vec3Schema,
  inputNormalLPS: Vec3Schema,
  unitNormalLPS: Vec3Schema,
  inputNormalNorm: z.number().finite().positive(),
  planeToleranceMm: z.number().finite().nonnegative(),
  onPlaneSide: PlaneOnPlaneSideSchema,
})
export type SplitPlaneDefinition = z.infer<typeof SplitPlaneDefinitionSchema>

export const SplitHalfOutputRefSchema = z.looseObject({
  side: SplitHalfSideSchema,
  segmentation: ArtifactRefSchema,
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  voxelCount: z.number().int().nonnegative(),
  volumeMm3: z.number().finite().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
  geometricRatio: z.number().finite().min(0).max(1).nullable(),
  geometricPercent: z.number().finite().min(0).max(100).nullable(),
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  logicalMaskSha256: Sha256HexSchema,
  isEmpty: z.boolean(),
})
export type SplitHalfOutputRef = z.infer<typeof SplitHalfOutputRefSchema>

export const SplitHalfSummarySchema = SplitHalfOutputRefSchema.extend({
  nonEmptySliceCount: z.number().int().nonnegative(),
  checkpointAssetId: SafeIdSchema.nullable(),
})
export type SplitHalfSummary = z.infer<typeof SplitHalfSummarySchema>

export const SplitConservationReportSchema = z.looseObject({
  sourceVoxelCount: z.number().int().nonnegative(),
  positiveVoxelCount: z.number().int().nonnegative(),
  negativeVoxelCount: z.number().int().nonnegative(),
  onPlaneVoxelCount: z.number().int().nonnegative(),
  intersectionVoxelCount: z.literal(0),
  voxelSumEqualsSource: z.literal(true),
  unionEqualsSource: z.literal(true),
  unionLogicalMaskSha256: Sha256HexSchema,
  sourceVolumeMm3: z.number().finite().nonnegative(),
  sourceVolumeMl: z.number().finite().nonnegative(),
  positiveVolumeMm3: z.number().finite().nonnegative(),
  positiveVolumeMl: z.number().finite().nonnegative(),
  negativeVolumeMm3: z.number().finite().nonnegative(),
  negativeVolumeMl: z.number().finite().nonnegative(),
  volumeSumDeltaMm3: z.number().finite().nonnegative(),
  positiveGeometricRatio: z.number().finite().min(0).max(1).nullable(),
  negativeGeometricRatio: z.number().finite().min(0).max(1).nullable(),
  positiveGeometricPercent: z.number().finite().min(0).max(100).nullable(),
  negativeGeometricPercent: z.number().finite().min(0).max(100).nullable(),
  geometricRatioScope: z.literal(SPLIT_GEOMETRIC_RATIO_SCOPE),
  clinicalDisclaimer: z.literal(SPLIT_CLINICAL_DISCLAIMER),
})
export type SplitConservationReport = z.infer<
  typeof SplitConservationReportSchema
>

export const SplitByPlaneMeasurementPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("measurement"),
  measurementKind: z.literal("spatial.splitByPlane"),
  operationId: z.literal("spatial.splitByPlane"),
  operationVersion: z.string().min(1),
  algorithmId: z.literal(SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID),
  algorithmVersion: z.literal(SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION),
  sourceSegmentation: ArtifactRefSchema,
  sourceSegmentationContentSha256: Sha256HexSchema,
  sourceSegmentId: SafeIdSchema,
  sourceSegmentNumber: z.number().int().min(1),
  sourceSegmentLabel: SafePublicStringSchema,
  sourceLogicalMaskSha256: Sha256HexSchema,
  outputSegmentation: ArtifactRefSchema,
  positiveOutput: SplitHalfOutputRefSchema,
  negativeOutput: SplitHalfOutputRefSchema,
  grid: RegularGridSchema,
  affineDeterminant: z.number().finite(),
  voxelVolumeMm3: z.number().finite().positive(),
  plane: SplitPlaneDefinitionSchema,
  semantics: PlaneSplitSemanticsSchema,
  conservation: SplitConservationReportSchema,
  computedAt: z.iso.datetime(),
})
export type SplitByPlaneMeasurementPayload = z.infer<
  typeof SplitByPlaneMeasurementPayloadSchema
>

// --- Public Operation Input/Output: spatial.splitByPlane ---

export const SpatialSplitByPlaneInputSchema = z
  .looseObject({
    schemaVersion: z
      .literal(SCHEMA_VERSION)
      .optional()
      .default(SCHEMA_VERSION)
      .describe("Contract schema version (1)."),
    segmentation: ArtifactRefSchema.describe(
      "Pinned source segmentation artifact reference ({ id, revision }).",
    ),
    segmentId: SafeIdSchema.describe(
      "Target segmentId within the pinned source segmentation to split.",
    ),
    planeOriginLPS: Vec3Schema.describe(
      "Plane origin point [x, y, z] in patient LPS millimeters.",
    ),
    planeNormalLPS: Vec3Schema.describe(
      "Plane unit normal vector [nx, ny, nz] in patient LPS coordinates (||n|| within 1e-3 of 1.0; zero or non-unit normals are rejected).",
    ),
    frameId: SafePublicStringSchema.optional().describe(
      "Optional expected patient spatial frameId for the plane; when provided it must match the source segmentation grid frameId or SPATIAL_MISMATCH is returned.",
    ),
    planeCoordinateSystem: z
      .string()
      .min(1)
      .optional()
      .default("LPS")
      .describe('Plane coordinate system; must be "LPS".'),
    planeUnit: z
      .string()
      .min(1)
      .optional()
      .default("mm")
      .describe('Plane coordinate unit; must be "mm".'),
    planeToleranceMm: z
      .number()
      .finite()
      .min(0)
      .max(MAX_PLANE_TOLERANCE_MM)
      .optional()
      .default(DEFAULT_PLANE_TOLERANCE_MM)
      .describe(
        "Numerical tolerance in mm for classifying voxel centers lying on the splitting plane (|d| <= planeToleranceMm; default 1e-6 mm).",
      ),
    onPlaneSide: PlaneOnPlaneSideSchema.optional()
      .default("positive")
      .describe(
        'Deterministic ownership for on-plane voxel centers (|d| <= planeToleranceMm): "positive" (default) or "negative".',
      ),
    outputMode: SplitByPlaneOutputModeSchema.optional()
      .default("derived-segmentation")
      .describe(
        'Where to commit the complementary pair: "derived-segmentation" (new immutable segmentation@1 + measurement@1) or "draft-segment" (append/update both halves atomically in an open draft + measurement@1).',
      ),
    positiveSegmentLabel: SafePublicStringSchema.optional().describe(
      "Optional human-readable label for the positive-half segment.",
    ),
    negativeSegmentLabel: SafePublicStringSchema.optional().describe(
      "Optional human-readable label for the negative-half segment.",
    ),
    positiveSegmentId: SafeIdSchema.optional().describe(
      "Optional stable segmentId for the positive-half segment (must differ from negativeSegmentId).",
    ),
    negativeSegmentId: SafeIdSchema.optional().describe(
      "Optional stable segmentId for the negative-half segment (must differ from positiveSegmentId).",
    ),
    name: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe(
        "Optional human-readable display name for the derived segmentation artifact.",
      ),
    segmentationArtifactId: SafeIdSchema.optional().describe(
      'Optional explicit artifact ID for the derived segmentation when outputMode is "derived-segmentation".',
    ),
    measurementArtifactId: SafeIdSchema.optional().describe(
      "Optional explicit artifact ID for the derived split conservation measurement artifact.",
    ),
    draftId: SafeIdSchema.optional().describe(
      'Open draftId required when outputMode is "draft-segment".',
    ),
    expectedHead: ArtifactRefSchema.optional().describe(
      'Expected current draft head ({ id, revision }) required when outputMode is "draft-segment".',
    ),
    displayState: z
      .array(DisplayLayerStateSchema)
      .max(256)
      .optional()
      .describe(
        "Optional viewer display state snapshot; strictly ignored by formal voxel-center LPS plane splitting.",
      ),
  })
  .superRefine((input, ctx) => {
    if (input.outputMode === "draft-segment") {
      if (!input.draftId) {
        ctx.addIssue({
          code: "custom",
          path: ["draftId"],
          message: 'draftId is required when outputMode is "draft-segment".',
        })
      }
      if (!input.expectedHead) {
        ctx.addIssue({
          code: "custom",
          path: ["expectedHead"],
          message:
            'expectedHead is required when outputMode is "draft-segment".',
        })
      }
      if (input.segmentationArtifactId !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["segmentationArtifactId"],
          message:
            'segmentationArtifactId cannot be specified when outputMode is "draft-segment".',
        })
      }
    } else {
      if (input.draftId !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["draftId"],
          message:
            'draftId is only allowed when outputMode is "draft-segment".',
        })
      }
      if (input.expectedHead !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["expectedHead"],
          message:
            'expectedHead is only allowed when outputMode is "draft-segment".',
        })
      }
    }

    if (
      input.positiveSegmentId !== undefined &&
      input.negativeSegmentId !== undefined &&
      input.positiveSegmentId.trim() === input.negativeSegmentId.trim()
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["negativeSegmentId"],
        message:
          "positiveSegmentId and negativeSegmentId must be distinct so complementary halves do not overwrite each other.",
      })
    }
  })

export type SpatialSplitByPlaneInput = z.infer<
  typeof SpatialSplitByPlaneInputSchema
>

export const SpatialSplitByPlaneOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  outputMode: SplitByPlaneOutputModeSchema,
  segmentation: ArtifactRefSchema,
  measurement: ArtifactRefSchema,
  measurementAsset: AssetRefSchema,
  approvedHead: ArtifactRefSchema.nullable(),
  draft: DraftRecordSchema.nullable(),
  source: SegmentationOperandSummarySchema,
  sources: z.array(ArtifactRefSchema).min(1),
  positive: SplitHalfSummarySchema,
  negative: SplitHalfSummarySchema,
  plane: SplitPlaneDefinitionSchema,
  semantics: PlaneSplitSemanticsSchema,
  conservation: SplitConservationReportSchema,
  grid: RegularGridSchema,
  affineDeterminant: z.number().finite(),
  voxelVolumeMm3: z.number().finite().positive(),
  operationId: z.literal("spatial.splitByPlane"),
  operationVersion: z.string().min(1),
  algorithmId: z.literal(SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID),
  algorithmVersion: z.literal(SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION),
  displayStateIgnored: z.literal(true),
  computedAt: z.iso.datetime(),
})

export type SpatialSplitByPlaneOutput = z.infer<
  typeof SpatialSplitByPlaneOutputSchema
>

// --- Python Worker Protocol Contracts: spatial.splitByPlane ---

export const WorkerSpatialSplitByPlanePayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  sourceSegmentation: ArtifactRefSchema,
  grid: RegularGridSchema,
  sourceSegment: WorkerBooleanSegmentInputSchema,
  planeOriginLPS: Vec3Schema,
  planeNormalLPS: Vec3Schema,
  frameId: SafePublicStringSchema.optional(),
  planeCoordinateSystem: z.string().min(1).optional(),
  planeUnit: z.string().min(1).optional(),
  planeToleranceMm: z.number().finite().min(0).max(MAX_PLANE_TOLERANCE_MM),
  onPlaneSide: PlaneOnPlaneSideSchema,
  positiveSegmentId: SafeIdSchema,
  positiveSegmentNumber: z.number().int().min(1),
  positiveSegmentLabel: SafePublicStringSchema,
  negativeSegmentId: SafeIdSchema,
  negativeSegmentNumber: z.number().int().min(1),
  negativeSegmentLabel: SafePublicStringSchema,
  existingDraftSegments: z
    .array(WorkerBooleanExistingSegmentInputSchema)
    .optional(),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: WorkerResourceLimitsSchema.optional(),
})
export type WorkerSpatialSplitByPlanePayload = z.infer<
  typeof WorkerSpatialSplitByPlanePayloadSchema
>

export const WorkerSpatialSplitByPlaneDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  algorithmId: z.literal(SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID),
  algorithmVersion: z.literal(SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION),
  affineDeterminant: z.number().finite(),
  voxelVolumeMm3: z.number().finite().positive(),
  sourceVoxelCount: z.number().int().nonnegative(),
  plane: SplitPlaneDefinitionSchema,
  semantics: PlaneSplitSemanticsSchema,
  conservation: SplitConservationReportSchema,
  positiveSegment: WorkerStagedSegmentResultSchema,
  negativeSegment: WorkerStagedSegmentResultSchema,
  newSegmentOverlaps: z.array(SegmentationOverlapEntrySchema),
  stagedReportFileName: SafeRelativePathSchema,
  stagedReportSha256: Sha256HexSchema,
  stagedReportByteLength: z.number().int().positive(),
  computedAt: z.iso.datetime(),
})
export type WorkerSpatialSplitByPlaneData = z.infer<
  typeof WorkerSpatialSplitByPlaneDataSchema
>

export const WorkerSpatialSplitByPlaneRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("spatial.splitByPlane"),
  payload: WorkerSpatialSplitByPlanePayloadSchema,
})
export type WorkerSpatialSplitByPlaneRequest = z.infer<
  typeof WorkerSpatialSplitByPlaneRequestSchema
>

export const WorkerSpatialSplitByPlaneResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("spatial.splitByPlane"),
  result: WorkerSpatialSplitByPlaneDataSchema,
})
export type WorkerSpatialSplitByPlaneResponse = z.infer<
  typeof WorkerSpatialSplitByPlaneResponseSchema
>
