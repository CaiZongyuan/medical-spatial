import { z } from "zod"
import { DraftRecordSchema } from "./annotation.js"
import {
  SafeRelativePathSchema,
  Sha256HexSchema,
  VoxelIndexXYZSchema,
} from "./dicom-decode.js"
import {
  SegmentationOverlapEntrySchema,
  SegmentationSegmentRecordSchema,
} from "./io-seg.js"
import {
  MaskBboxXYZHalfOpenSchema,
  MaskCheckpointManifestSchema,
  SafePublicStringSchema,
} from "./mask-checkpoint.js"
import { WorkerResourceLimitsSchema } from "./scheduler.js"
import { DisplayLayerStateSchema } from "./segment-ops.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  Vec3Schema,
} from "./spatial.js"
import { SafeIdSchema } from "./store.js"

// --- Spatial Boolean & Connected Components Constants (MS-49 / SP-02.b) ---

export const SEGMENTATION_BOOLEAN_ALGORITHM_ID =
  "segmentation.boolean.binary-set-op" as const
export const SEGMENTATION_BOOLEAN_ALGORITHM_VERSION = "1.0.0" as const

export const SEGMENTATION_COMPONENTS_ALGORITHM_ID =
  "segmentation.components.connected-labeling" as const
export const SEGMENTATION_COMPONENTS_ALGORITHM_VERSION = "1.0.0" as const

export const BOOLEAN_GRID_ORIGIN_TOLERANCE_MM = 1e-4 as const
export const BOOLEAN_GRID_CORNER_TOLERANCE_MM = 1e-3 as const

export const BooleanOperationKindSchema = z.enum([
  "union",
  "intersect",
  "subtract",
])
export type BooleanOperationKind = z.infer<typeof BooleanOperationKindSchema>

export const BooleanOutputModeSchema = z.enum([
  "derived-segmentation",
  "draft-segment",
])
export type BooleanOutputMode = z.infer<typeof BooleanOutputModeSchema>

export const ConnectivityRuleSchema = z.enum([
  "6-face",
  "18-edge",
  "26-corner",
])
export type ConnectivityRule = z.infer<typeof ConnectivityRuleSchema>

export const CONNECTIVITY_RULE_DESCRIPTIONS: Readonly<
  Record<ConnectivityRule, string>
> = {
  "6-face":
    "6-face connectivity: voxels sharing a face (Manhattan distance == 1; dx^2 + dy^2 + dz^2 == 1).",
  "18-edge":
    "18-edge connectivity: voxels sharing a face or edge (1 <= dx^2 + dy^2 + dz^2 <= 2; corner-only excluded).",
  "26-corner":
    "26-corner connectivity: voxels sharing a face, edge, or corner (Chebyshev distance == 1; max(|dx|,|dy|,|dz|) == 1).",
}

// --- Operand & Grid Diff Schemas ---

export const SegmentationOperandRefSchema = z.looseObject({
  segmentation: ArtifactRefSchema.describe(
    "Pinned segmentation artifact reference ({ id, revision }).",
  ),
  segmentId: SafeIdSchema.describe(
    "Stable segmentId within the pinned segmentation.",
  ),
})
export type SegmentationOperandRef = z.infer<
  typeof SegmentationOperandRefSchema
>

export const SegmentationOperandSummarySchema = z.looseObject({
  segmentation: ArtifactRefSchema,
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  voxelCount: z.number().int().nonnegative(),
  logicalMaskSha256: Sha256HexSchema,
  contentSha256: Sha256HexSchema,
})
export type SegmentationOperandSummary = z.infer<
  typeof SegmentationOperandSummarySchema
>

export const BooleanGridDiffSchema = z.looseObject({
  frameIdMatch: z.boolean(),
  leftFrameId: z.string().min(1),
  rightFrameId: z.string().min(1),
  dimensionsMatch: z.boolean(),
  leftDimensionsXYZ: z.tuple([
    z.number().int().min(1),
    z.number().int().min(1),
    z.number().int().min(1),
  ]),
  rightDimensionsXYZ: z.tuple([
    z.number().int().min(1),
    z.number().int().min(1),
    z.number().int().min(1),
  ]),
  storageOrderMatch: z.boolean(),
  leftStorageOrder: z.string().min(1),
  rightStorageOrder: z.string().min(1),
  leftOriginLPS: Vec3Schema,
  rightOriginLPS: Vec3Schema,
  originDeltaMm: z.number().finite().nonnegative(),
  leftSpacingMm: Vec3Schema,
  rightSpacingMm: Vec3Schema,
  maxSpacingDeltaMm: z.number().finite().nonnegative(),
  maxAffineElementDelta: z.number().finite().nonnegative(),
  maxCornerDeltaMm: z.number().finite().nonnegative(),
  originToleranceMm: z.number().finite().positive(),
  cornerToleranceMm: z.number().finite().positive(),
})
export type BooleanGridDiff = z.infer<typeof BooleanGridDiffSchema>

// --- Public Operation Input/Output: segmentation.{union, intersect, subtract} ---

export const SegmentationBooleanInputSchema = z
  .looseObject({
    schemaVersion: z
      .literal(SCHEMA_VERSION)
      .optional()
      .default(SCHEMA_VERSION)
      .describe("Contract schema version (1)."),
    left: SegmentationOperandRefSchema.describe(
      "Ordered left operand ({ segmentation, segmentId }); for subtract this is the minuend A in A \\ B.",
    ),
    right: SegmentationOperandRefSchema.describe(
      "Ordered right operand ({ segmentation, segmentId }); for subtract this is the subtrahend B in A \\ B.",
    ),
    outputMode: BooleanOutputModeSchema.optional()
      .default("derived-segmentation")
      .describe(
        'Where to write the result: "derived-segmentation" (new immutable segmentation@1) or "draft-segment" (new segment revision inside an open draft with expectedHead check).',
      ),
    outputSegmentLabel: SafePublicStringSchema.optional().describe(
      "Optional human-readable label for the computed result segment.",
    ),
    outputSegmentId: SafeIdSchema.optional().describe(
      "Optional stable segmentId for the computed result segment.",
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
      'Optional explicit artifact ID when outputMode is "derived-segmentation".',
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
        "Optional viewer layer visibility/opacity snapshot; strictly ignored by set math so hidden objects never alter mathematical results.",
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
  })

export type SegmentationBooleanInput = z.infer<
  typeof SegmentationBooleanInputSchema
>

export const SegmentationBooleanOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  operation: BooleanOperationKindSchema,
  outputMode: BooleanOutputModeSchema,
  segmentation: ArtifactRefSchema,
  approvedHead: ArtifactRefSchema.nullable(),
  draft: DraftRecordSchema.nullable(),
  left: SegmentationOperandSummarySchema,
  right: SegmentationOperandSummarySchema,
  operandOrder: z.tuple([z.literal("left"), z.literal("right")]),
  sources: z.array(ArtifactRefSchema).min(1),
  outputSegment: SegmentationSegmentRecordSchema,
  leftVoxelCount: z.number().int().nonnegative(),
  rightVoxelCount: z.number().int().nonnegative(),
  resultVoxelCount: z.number().int().nonnegative(),
  resultVolumeMm3: z.number().finite().nonnegative(),
  resultVolumeMl: z.number().finite().nonnegative(),
  resultBboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  resultLogicalMaskSha256: Sha256HexSchema,
  isEmpty: z.boolean(),
  grid: RegularGridSchema,
  algorithmId: z.literal(SEGMENTATION_BOOLEAN_ALGORITHM_ID),
  algorithmVersion: z.literal(SEGMENTATION_BOOLEAN_ALGORITHM_VERSION),
  displayStateIgnored: z.literal(true),
  computedAt: z.iso.datetime(),
})

export type SegmentationBooleanOutput = z.infer<
  typeof SegmentationBooleanOutputSchema
>

// --- Public Operation Input/Output: segmentation.components ---

export const ConnectedComponentRecordSchema = z.looseObject({
  componentId: SafeIdSchema,
  rank: z.number().int().min(1),
  voxelCount: z.number().int().min(1),
  volumeMm3: z.number().finite().positive(),
  volumeMl: z.number().finite().positive(),
  bboxIjk: MaskBboxXYZHalfOpenSchema,
  centroidIjk: Vec3Schema,
  centroidLPS: Vec3Schema,
  anchorVoxelIjk: VoxelIndexXYZSchema,
  anchorLPS: Vec3Schema,
  touchesBoundary: z.boolean(),
  componentMaskSha256: Sha256HexSchema,
})

export type ConnectedComponentRecord = z.infer<
  typeof ConnectedComponentRecordSchema
>

export const ComponentsMeasurementPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("measurement"),
  measurementKind: z.literal("segmentation.components"),
  sourceSegmentation: ArtifactRefSchema,
  sourceSegmentationContentSha256: Sha256HexSchema,
  sourceSegmentId: SafeIdSchema,
  sourceSegmentNumber: z.number().int().min(1),
  sourceSegmentLabel: SafePublicStringSchema,
  sourceLogicalMaskSha256: Sha256HexSchema,
  grid: RegularGridSchema,
  connectivity: ConnectivityRuleSchema,
  connectivityDescription: z.string().min(1),
  minVoxels: z.number().int().min(1),
  algorithmId: z.literal(SEGMENTATION_COMPONENTS_ALGORITHM_ID),
  algorithmVersion: z.literal(SEGMENTATION_COMPONENTS_ALGORITHM_VERSION),
  affineDeterminant: z.number().finite(),
  voxelVolumeMm3: z.number().finite().positive(),
  totalSourceVoxels: z.number().int().nonnegative(),
  totalSourceVolumeMm3: z.number().finite().nonnegative(),
  totalSourceVolumeMl: z.number().finite().nonnegative(),
  totalComponentCount: z.number().int().nonnegative(),
  filteredComponentCount: z.number().int().nonnegative(),
  excludedComponentCount: z.number().int().nonnegative(),
  components: z.array(ConnectedComponentRecordSchema),
  computedAt: z.iso.datetime(),
})

export type ComponentsMeasurementPayload = z.infer<
  typeof ComponentsMeasurementPayloadSchema
>

export const SegmentationComponentsInputSchema = z
  .looseObject({
    schemaVersion: z
      .literal(SCHEMA_VERSION)
      .optional()
      .default(SCHEMA_VERSION)
      .describe("Contract schema version (1)."),
    segmentation: ArtifactRefSchema.describe(
      "Pinned segmentation artifact reference ({ id, revision }).",
    ),
    segmentId: SafeIdSchema.describe(
      "Target segmentId to analyze for connected components.",
    ),
    connectivity: ConnectivityRuleSchema.optional()
      .default("6-face")
      .describe(
        '3D voxel adjacency rule: "6-face" (default), "18-edge", or "26-corner".',
      ),
    minVoxels: z
      .number()
      .int()
      .min(1)
      .optional()
      .default(1)
      .describe(
        "Minimum component voxel count to include in the returned component table (default: 1).",
      ),
    name: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe(
        "Optional human-readable display name for the derived measurement artifact.",
      ),
    measurementArtifactId: SafeIdSchema.optional().describe(
      "Optional explicit artifact ID for the derived measurement artifact.",
    ),
    createDraftFromComponentRank: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "Optional 1-based component rank to promote into an editable segmentation draft.",
      ),
    draftId: SafeIdSchema.optional().describe(
      "Optional draftId: either an existing open draft (with expectedHead) to append the component segment into, or an explicit ID for the newly created component draft.",
    ),
    expectedHead: ArtifactRefSchema.optional().describe(
      "Optional head revision validation: matches existing draft.head when appending into an open draft, or matches source segmentation when creating a new component draft.",
    ),
    componentArtifactId: SafeIdSchema.optional().describe(
      "Optional explicit artifact ID for the newly extracted component segmentation.",
    ),
    componentSegmentLabel: SafePublicStringSchema.optional().describe(
      "Optional label for the extracted component segment.",
    ),
    componentSegmentId: SafeIdSchema.optional().describe(
      "Optional stable segmentId for the extracted component segment.",
    ),
    displayState: z
      .array(DisplayLayerStateSchema)
      .max(256)
      .optional()
      .describe(
        "Optional viewer layer visibility/opacity snapshot; strictly ignored by component labeling.",
      ),
  })
  .superRefine((input, ctx) => {
    if (input.createDraftFromComponentRank === undefined) {
      if (input.draftId !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["draftId"],
          message:
            "draftId requires createDraftFromComponentRank to be specified.",
        })
      }
      if (input.expectedHead !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["expectedHead"],
          message:
            "expectedHead requires createDraftFromComponentRank to be specified.",
        })
      }
      if (input.componentArtifactId !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["componentArtifactId"],
          message:
            "componentArtifactId requires createDraftFromComponentRank to be specified.",
        })
      }
      if (input.componentSegmentLabel !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["componentSegmentLabel"],
          message:
            "componentSegmentLabel requires createDraftFromComponentRank to be specified.",
        })
      }
      if (input.componentSegmentId !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["componentSegmentId"],
          message:
            "componentSegmentId requires createDraftFromComponentRank to be specified.",
        })
      }
    }
  })

export type SegmentationComponentsInput = z.infer<
  typeof SegmentationComponentsInputSchema
>

export const SegmentationComponentsOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  measurement: ArtifactRefSchema,
  measurementAsset: AssetRefSchema,
  sourceSegmentation: ArtifactRefSchema,
  sourceSegmentationContentSha256: Sha256HexSchema,
  sourceSegmentId: SafeIdSchema,
  sourceSegmentNumber: z.number().int().min(1),
  sourceSegmentLabel: SafePublicStringSchema,
  sourceLogicalMaskSha256: Sha256HexSchema,
  grid: RegularGridSchema,
  connectivity: ConnectivityRuleSchema,
  connectivityDescription: z.string().min(1),
  minVoxels: z.number().int().min(1),
  algorithmId: z.literal(SEGMENTATION_COMPONENTS_ALGORITHM_ID),
  algorithmVersion: z.literal(SEGMENTATION_COMPONENTS_ALGORITHM_VERSION),
  affineDeterminant: z.number().finite(),
  voxelVolumeMm3: z.number().finite().positive(),
  totalSourceVoxels: z.number().int().nonnegative(),
  totalSourceVolumeMm3: z.number().finite().nonnegative(),
  totalSourceVolumeMl: z.number().finite().nonnegative(),
  totalComponentCount: z.number().int().nonnegative(),
  filteredComponentCount: z.number().int().nonnegative(),
  excludedComponentCount: z.number().int().nonnegative(),
  components: z.array(ConnectedComponentRecordSchema),
  extractedComponentRank: z.number().int().min(1).nullable(),
  extractedComponentId: SafeIdSchema.nullable(),
  componentSegmentation: ArtifactRefSchema.nullable(),
  draft: DraftRecordSchema.nullable(),
  displayStateIgnored: z.literal(true),
  computedAt: z.iso.datetime(),
})

export type SegmentationComponentsOutput = z.infer<
  typeof SegmentationComponentsOutputSchema
>

// --- Python Worker Protocol Contracts: segmentation.boolean & segmentation.components ---

export const WorkerBooleanSegmentInputSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  segmentationType: z.string().min(1),
  checkpointAssetId: SafeIdSchema.nullable(),
  checkpointPayloadPath: z.string().min(1).nullable(),
  checkpointManifest: MaskCheckpointManifestSchema,
  sourceLogicalMaskSha256: Sha256HexSchema,
})
export type WorkerBooleanSegmentInput = z.infer<
  typeof WorkerBooleanSegmentInputSchema
>

export const WorkerBooleanExistingSegmentInputSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  voxelCount: z.number().int().nonnegative(),
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  checkpointPayloadPath: z.string().min(1).nullable(),
  checkpointManifest: MaskCheckpointManifestSchema,
})
export type WorkerBooleanExistingSegmentInput = z.infer<
  typeof WorkerBooleanExistingSegmentInputSchema
>

export const WorkerStagedSegmentResultSchema = z.looseObject({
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
  checkpointManifest: MaskCheckpointManifestSchema,
  stagedCheckpointFileName: SafeRelativePathSchema.nullable(),
  stagedCheckpointSha256: Sha256HexSchema.nullable(),
  stagedCheckpointByteLength: z.number().int().nonnegative(),
})
export type WorkerStagedSegmentResult = z.infer<
  typeof WorkerStagedSegmentResultSchema
>

export const WorkerSegmentationBooleanPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  operation: BooleanOperationKindSchema,
  leftGrid: RegularGridSchema,
  rightGrid: RegularGridSchema,
  leftSegment: WorkerBooleanSegmentInputSchema,
  rightSegment: WorkerBooleanSegmentInputSchema,
  outputSegmentId: SafeIdSchema,
  outputSegmentNumber: z.number().int().min(1),
  outputSegmentLabel: SafePublicStringSchema,
  existingDraftSegments: z
    .array(WorkerBooleanExistingSegmentInputSchema)
    .optional(),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: WorkerResourceLimitsSchema.optional(),
})
export type WorkerSegmentationBooleanPayload = z.infer<
  typeof WorkerSegmentationBooleanPayloadSchema
>

export const WorkerSegmentationBooleanDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  operation: BooleanOperationKindSchema,
  algorithmId: z.literal(SEGMENTATION_BOOLEAN_ALGORITHM_ID),
  algorithmVersion: z.literal(SEGMENTATION_BOOLEAN_ALGORITHM_VERSION),
  affineDeterminant: z.number().finite(),
  voxelVolumeMm3: z.number().finite().positive(),
  leftVoxelCount: z.number().int().nonnegative(),
  rightVoxelCount: z.number().int().nonnegative(),
  resultSegment: WorkerStagedSegmentResultSchema,
  newSegmentOverlaps: z.array(SegmentationOverlapEntrySchema),
  computedAt: z.iso.datetime(),
})
export type WorkerSegmentationBooleanData = z.infer<
  typeof WorkerSegmentationBooleanDataSchema
>

export const WorkerSegmentationBooleanRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("segmentation.boolean"),
  payload: WorkerSegmentationBooleanPayloadSchema,
})
export type WorkerSegmentationBooleanRequest = z.infer<
  typeof WorkerSegmentationBooleanRequestSchema
>

export const WorkerSegmentationBooleanResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("segmentation.boolean"),
  result: WorkerSegmentationBooleanDataSchema,
})
export type WorkerSegmentationBooleanResponse = z.infer<
  typeof WorkerSegmentationBooleanResponseSchema
>

export const WorkerSegmentationComponentsPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  sourceSegmentation: ArtifactRefSchema,
  grid: RegularGridSchema,
  segment: WorkerBooleanSegmentInputSchema,
  connectivity: ConnectivityRuleSchema,
  minVoxels: z.number().int().min(1),
  extractComponentRank: z.number().int().min(1).optional(),
  extractSegmentId: SafeIdSchema.optional(),
  extractSegmentNumber: z.number().int().min(1).optional(),
  extractSegmentLabel: SafePublicStringSchema.optional(),
  existingDraftSegments: z
    .array(WorkerBooleanExistingSegmentInputSchema)
    .optional(),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: WorkerResourceLimitsSchema.optional(),
})
export type WorkerSegmentationComponentsPayload = z.infer<
  typeof WorkerSegmentationComponentsPayloadSchema
>

export const WorkerSegmentationComponentsDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  algorithmId: z.literal(SEGMENTATION_COMPONENTS_ALGORITHM_ID),
  algorithmVersion: z.literal(SEGMENTATION_COMPONENTS_ALGORITHM_VERSION),
  connectivity: ConnectivityRuleSchema,
  connectivityDescription: z.string().min(1),
  minVoxels: z.number().int().min(1),
  affineDeterminant: z.number().finite(),
  voxelVolumeMm3: z.number().finite().positive(),
  totalSourceVoxels: z.number().int().nonnegative(),
  totalSourceVolumeMm3: z.number().finite().nonnegative(),
  totalSourceVolumeMl: z.number().finite().nonnegative(),
  totalComponentCount: z.number().int().nonnegative(),
  filteredComponentCount: z.number().int().nonnegative(),
  excludedComponentCount: z.number().int().nonnegative(),
  components: z.array(ConnectedComponentRecordSchema),
  extractedComponentRank: z.number().int().min(1).nullable(),
  extractedComponentId: SafeIdSchema.nullable(),
  extractedSegment: WorkerStagedSegmentResultSchema.nullable(),
  extractedSegmentOverlaps: z.array(SegmentationOverlapEntrySchema),
  stagedReportFileName: SafeRelativePathSchema,
  stagedReportSha256: Sha256HexSchema,
  stagedReportByteLength: z.number().int().positive(),
  computedAt: z.iso.datetime(),
})
export type WorkerSegmentationComponentsData = z.infer<
  typeof WorkerSegmentationComponentsDataSchema
>

export const WorkerSegmentationComponentsRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("segmentation.components"),
  payload: WorkerSegmentationComponentsPayloadSchema,
})
export type WorkerSegmentationComponentsRequest = z.infer<
  typeof WorkerSegmentationComponentsRequestSchema
>

export const WorkerSegmentationComponentsResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("segmentation.components"),
  result: WorkerSegmentationComponentsDataSchema,
})
export type WorkerSegmentationComponentsResponse = z.infer<
  typeof WorkerSegmentationComponentsResponseSchema
>
