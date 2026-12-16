import { z } from "zod"
import {
  SafeRelativePathSchema,
  Sha256HexSchema,
} from "./dicom-decode.js"
import {
  DicomCodedEntrySchema,
  SegmentationFrameReferenceSchema,
  SegmentationOverlapEntrySchema,
} from "./io-seg.js"
import {
  MaskBboxXYZHalfOpenSchema,
  MaskCheckpointManifestSchema,
  SafePublicStringSchema,
} from "./mask-checkpoint.js"
import {
  ObservationSamplingScaleSchema,
  ObservationSourceKindSchema,
} from "./obs.js"
import { VerificationEvidenceBundleSchema } from "./obs-bundle.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  Vec3Schema,
} from "./spatial.js"
import {
  OperationReceiptSchema,
  RevisionRecordSchema,
  SafeIdSchema,
} from "./store.js"

export const MAX_STROKE_RADIUS_MM = 200 as const

export const DraftStatusSchema = z.enum(["open", "submitted", "closed"])
export type DraftStatus = z.infer<typeof DraftStatusSchema>

export const AnnotationPlaneSchema = z.enum(["axial", "coronal", "sagittal"])
export type AnnotationPlane = z.infer<typeof AnnotationPlaneSchema>

export const StrokeOperationSchema = z.enum(["paint", "erase"])
export type StrokeOperation = z.infer<typeof StrokeOperationSchema>

export const PatchEncodingSchema = z.enum(["rle-xor", "bitmap-xor"])
export type PatchEncoding = z.infer<typeof PatchEncodingSchema>

export const Vec2Schema = z.tuple([z.number().finite(), z.number().finite()])
export type Vec2 = z.infer<typeof Vec2Schema>

export const RoiPolygonConstraintSchema = z.looseObject({
  plane: AnnotationPlaneSchema,
  sliceRange: z
    .tuple([z.number().int().nonnegative(), z.number().int().min(1)])
    .superRefine(([start, end], ctx) => {
      if (end <= start) {
        ctx.addIssue({
          code: "custom",
          message: "sliceRange must satisfy start < end.",
        })
      }
    }),
  planeOriginLPS: Vec3Schema,
  normalLPS: Vec3Schema,
  polygonLPS: z.array(Vec3Schema).min(3).max(4096),
})
export type RoiPolygonConstraint = z.infer<typeof RoiPolygonConstraintSchema>

// --- Draft Record ---

export const DraftRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  draftId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  artifactId: SafeIdSchema,
  base: ArtifactRefSchema,
  baseApproved: ArtifactRefSchema.nullable(),
  head: ArtifactRefSchema,
  authorId: SafeIdSchema,
  status: DraftStatusSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  adoptedFromReviewId: SafeIdSchema.optional(),
  adoptedFromCandidate: ArtifactRefSchema.optional(),
  adoptedSegmentIds: z.array(SafeIdSchema).optional(),
  adoptionNote: SafePublicStringSchema.optional(),
  commentGrantId: SafeIdSchema.optional(),
  commentId: SafeIdSchema.optional(),
})

export type DraftRecord = z.infer<typeof DraftRecordSchema>

// --- Observation Mapping & Optional Client Patch ---

export const StrokeObservationMappingSchema = z.looseObject({
  observationId: SafeIdSchema.optional(),
  viewportRevision: z.number().int().nonnegative().optional(),
  expectedViewportRevision: z.number().int().nonnegative().optional(),
  sourceRevision: z
    .union([z.number().int().min(1), ArtifactRefSchema])
    .optional(),
  plane: AnnotationPlaneSchema.optional(),
  sliceIndex: z.number().int().nonnegative().optional(),
  frameId: z.string().min(1),
  originLPS: Vec3Schema,
  stepULPS: Vec3Schema,
  stepVLPS: Vec3Schema,
  widthPx: z.number().int().min(1).optional(),
  heightPx: z.number().int().min(1).optional(),
  pixelConvention: z.literal("zero-based pixel center").optional(),
  sourceKind: ObservationSourceKindSchema.optional(),
  samplingScale: ObservationSamplingScaleSchema.optional(),
  hasDepthBuffer: z.boolean().optional(),
  hasPickRayHit: z.boolean().optional(),
  hasDepthOrPickRay: z.boolean().optional(),
  pickRayHitLPS: Vec3Schema.nullable().optional(),
  missingFrame: z.boolean().optional(),
  missingFrameFlag: z.boolean().optional(),
  suitableForPreciseWrite: z.boolean().optional(),
  isNativeResolution: z.boolean().optional(),
  downsampleFactor: z.number().finite().positive().optional(),
  providerDownsampleScale: z.number().finite().positive().optional(),
  providerDownsampleRatio: z.number().finite().positive().optional(),
  scaleFactor: z.number().finite().positive().optional(),
})

export type StrokeObservationMapping = z.infer<
  typeof StrokeObservationMappingSchema
>

export const ClientPatchInputSchema = z.looseObject({
  segmentId: SafeIdSchema.optional(),
  bboxIjk: MaskBboxXYZHalfOpenSchema.optional(),
  encoding: PatchEncodingSchema.optional(),
  dataBase64: z.string().min(1).optional(),
  expectedBeforeDigestSha256: Sha256HexSchema.optional(),
  changedVoxelCount: z.number().int().nonnegative().optional(),
})

export type ClientPatchInput = z.infer<typeof ClientPatchInputSchema>

// --- Segmentation Patch Record (Plan §7.2) ---

export const SegmentationPatchRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  commandId: SafeIdSchema,
  draftId: SafeIdSchema,
  segmentId: SafeIdSchema,
  operation: StrokeOperationSchema,
  plane: AnnotationPlaneSchema,
  sliceIndex: z.number().int().nonnegative(),
  radiusMm: z.number().finite().positive(),
  unit: z.literal("mm"),
  sourceRevision: ArtifactRefSchema,
  resultingRevision: ArtifactRefSchema,
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  beforeDigestSha256: Sha256HexSchema,
  afterDigestSha256: Sha256HexSchema,
  beforeObjectDigestSha256: Sha256HexSchema,
  afterObjectDigestSha256: Sha256HexSchema,
  changedSlices: z.array(z.number().int().nonnegative()),
  recomputedSlices: z.array(z.number().int().nonnegative()),
  encoding: PatchEncodingSchema,
  patchByteLength: z.number().int().nonnegative(),
  rleXorByteLength: z.number().int().nonnegative(),
  bitmapXorByteLength: z.number().int().nonnegative(),
  patchAssetRef: AssetRefSchema.nullable(),
  addedVoxels: z.number().int().nonnegative(),
  removedVoxels: z.number().int().nonnegative(),
  netDeltaVoxels: z.number().int(),
  voxelCountBefore: z.number().int().nonnegative(),
  voxelCountAfter: z.number().int().nonnegative(),
  noChange: z.boolean(),
  authoritativeAppliedOnce: z.boolean(),
  clientPatchSuperseded: z.boolean(),
  inputDigestSha256: Sha256HexSchema,
  roiIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  actorId: SafeIdSchema,
  createdAt: z.iso.datetime(),
})

export type SegmentationPatchRecord = z.infer<
  typeof SegmentationPatchRecordSchema
>

// --- Operation Contracts: draft.create ---

export const DraftCreateInputSchema = z.looseObject({
  base: ArtifactRefSchema.describe(
    "Pinned reference segmentation revision ({ id, revision }) to open the draft from.",
  ),
  draftId: SafeIdSchema.optional().describe(
    "Optional explicit draft identifier.",
  ),
  adoptedFromReviewId: SafeIdSchema.optional().describe(
    "Optional reviewId provenance when opening a new draft to partially adopt changes from a prior review.",
  ),
  adoptedSegmentIds: z
    .array(SafeIdSchema)
    .min(1)
    .optional()
    .describe(
      "Optional segment identifiers intended for selective adoption from adoptedFromReviewId.",
    ),
  adoptionNote: SafePublicStringSchema.optional().describe(
    "Optional human-readable note explaining partial adoption provenance.",
  ),
  commentGrantId: SafeIdSchema.optional().describe(
    "Optional active spatial comment edit grant identifier scoping this draft.",
  ),
})

export type DraftCreateInput = z.infer<typeof DraftCreateInputSchema>

export const DraftCreateOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  draft: DraftRecordSchema,
  base: ArtifactRefSchema,
  baseApproved: ArtifactRefSchema.nullable(),
  head: ArtifactRefSchema,
  authorId: SafeIdSchema,
})

export type DraftCreateOutput = z.infer<typeof DraftCreateOutputSchema>

// --- Operation Contracts: draft.inspect ---

export const DraftInspectInputSchema = z.looseObject({
  draftId: SafeIdSchema.describe("Identifier of the draft to inspect."),
})

export type DraftInspectInput = z.infer<typeof DraftInspectInputSchema>

export const DraftSegmentSummarySchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  voxelCount: z.number().int().nonnegative(),
  volumeMm3: z.number().finite().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
})

export type DraftSegmentSummary = z.infer<typeof DraftSegmentSummarySchema>

export const DraftInspectOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  draft: DraftRecordSchema,
  approvedHead: ArtifactRefSchema.nullable(),
  headRevision: RevisionRecordSchema,
  sources: z.array(ArtifactRefSchema),
  segmentSummary: z.array(DraftSegmentSummarySchema),
  edits: z.array(SegmentationPatchRecordSchema),
  receipts: z.array(OperationReceiptSchema),
  totals: z.looseObject({
    editCount: z.number().int().nonnegative(),
    addedVoxels: z.number().int().nonnegative(),
    removedVoxels: z.number().int().nonnegative(),
    netDeltaVoxels: z.number().int(),
  }),
})

export type DraftInspectOutput = z.infer<typeof DraftInspectOutputSchema>

// --- Operation Contracts: draft.list ---

export const DraftListInputSchema = z.looseObject({
  artifactId: SafeIdSchema.optional().describe(
    "Optional filter by target segmentation artifactId.",
  ),
  status: DraftStatusSchema.optional().describe(
    "Optional filter by draft status ('open', 'submitted', or 'closed').",
  ),
})

export type DraftListInput = z.infer<typeof DraftListInputSchema>

export const DraftListOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  totalCount: z.number().int().nonnegative(),
  items: z.array(DraftRecordSchema),
})

export type DraftListOutput = z.infer<typeof DraftListOutputSchema>

// --- Operation Contracts: annotation.applyStroke ---

export const EditStrokeInputSchema = z
  .looseObject({
    commandId: SafeIdSchema.optional().describe(
      "Optional client command identifier (auto-generated if omitted).",
    ),
    draftId: SafeIdSchema.describe("Target open draft identifier."),
    expectedHead: ArtifactRefSchema.describe(
      "Expected current draft head ({ id, revision }); mismatch returns REVISION_CONFLICT.",
    ),
    segmentId: SafeIdSchema.describe(
      "Target segment identifier within the pinned segmentation.",
    ),
    operation: StrokeOperationSchema.describe(
      "Stroke operation: 'paint' or 'erase'.",
    ),
    plane: AnnotationPlaneSchema.describe(
      "Orthogonal slice plane: 'axial', 'coronal', or 'sagittal'.",
    ),
    sliceIndex: z
      .number()
      .int()
      .nonnegative()
      .describe("Zero-based slice index along the plane normal axis."),
    pointsLPS: z
      .array(Vec3Schema)
      .min(1)
      .max(4096)
      .optional()
      .describe(
        "Ordered stroke polyline vertices in patient LPS mm on the specified slice.",
      ),
    pointsPixel: z
      .array(Vec2Schema)
      .min(1)
      .max(4096)
      .optional()
      .describe(
        "Ordered 2D zero-based pixel centers [u, v] on the observed slice (requires 'observation').",
      ),
    observation: StrokeObservationMappingSchema.optional().describe(
      "Observation/viewport mapping required for pointsPixel and freshness validation.",
    ),
    radiusMm: z
      .number()
      .finite()
      .positive()
      .describe(
        "Physical brush/erase radius in millimeters (strictly mm, never screen pixels).",
      ),
    unit: z
      .literal("mm")
      .optional()
      .default("mm")
      .describe("Physical unit for radiusMm (must be 'mm')."),
    expectedGrid: RegularGridSchema.optional().describe(
      "Optional expected RegularGrid checked against the target segmentation grid.",
    ),
    expectedFrameId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Optional expected spatial frameId checked against the target segmentation.",
      ),
    expectedGridDigestSha256: Sha256HexSchema.optional().describe(
      "Optional expected canonical RegularGrid SHA-256 digest.",
    ),
    roiIjk: MaskBboxXYZHalfOpenSchema.optional().describe(
      "Optional authorized edit ROI [x0,x1,y0,y1,z0,z1]; any stroke voxel outside is rejected without advancing head.",
    ),
    allowedSegmentIds: z
      .array(SafeIdSchema)
      .min(1)
      .optional()
      .describe(
        "Optional authorized segment allow-list verified before mutation.",
      ),
    commentGrantId: SafeIdSchema.optional().describe(
      "Optional active spatial comment grant identifier; enforces intent, allowedSegments, per-voxel ROI, and baseline staleness.",
    ),
    clientPatch: ClientPatchInputSchema.optional().describe(
      "Optional client preview patch submitted alongside geometry command; Worker rasterization is authoritative and applied strictly once.",
    ),
  })
  .superRefine((value, ctx) => {
    const hasLps = value.pointsLPS !== undefined && value.pointsLPS.length > 0
    const hasPx = value.pointsPixel !== undefined && value.pointsPixel.length > 0
    if (!hasLps && !hasPx) {
      ctx.addIssue({
        code: "custom",
        message:
          'Stroke must specify either "pointsLPS" or "pointsPixel" (with "observation").',
      })
    }
    if (hasPx && !value.observation) {
      ctx.addIssue({
        code: "custom",
        path: ["observation"],
        message:
          'Stroke using "pointsPixel" must provide "observation" mapping (originLPS, stepULPS, stepVLPS, frameId).',
      })
    }
  })

export type EditStrokeInput = z.infer<typeof EditStrokeInputSchema>

export const ApplyStrokeOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  draftId: SafeIdSchema,
  commandId: SafeIdSchema,
  authorId: SafeIdSchema,
  changed: z.boolean(),
  noChange: z.boolean(),
  previousHead: ArtifactRefSchema,
  head: ArtifactRefSchema,
  approvedHead: ArtifactRefSchema.nullable(),
  segmentId: SafeIdSchema,
  addedVoxels: z.number().int().nonnegative(),
  removedVoxels: z.number().int().nonnegative(),
  netDeltaVoxels: z.number().int(),
  voxelCountBefore: z.number().int().nonnegative(),
  voxelCountAfter: z.number().int().nonnegative(),
  patch: SegmentationPatchRecordSchema,
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
  sources: z.array(ArtifactRefSchema),
  recomputedSlices: z.array(z.number().int().nonnegative()),
  verificationEvidence: VerificationEvidenceBundleSchema.optional(),
})

export type ApplyStrokeOutput = z.infer<typeof ApplyStrokeOutputSchema>

// --- Python Worker Protocol Contracts: annotation.applyStroke ---

export const WorkerAnnotationTargetSegmentInputSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  description: SafePublicStringSchema.optional(),
  algorithmType: SafePublicStringSchema.optional(),
  algorithmName: SafePublicStringSchema.optional(),
  segmentedPropertyCategory: DicomCodedEntrySchema.optional(),
  segmentedPropertyType: DicomCodedEntrySchema.optional(),
  voxelCount: z.number().int().nonnegative(),
  sliceDigestsSha256: z.array(Sha256HexSchema),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
  checkpointIndex: MaskCheckpointManifestSchema,
  checkpointPayloadPath: z.string().min(1).nullable(),
  referencedFrameCount: z.number().int().nonnegative(),
  zeroFilledSliceCount: z.number().int().nonnegative(),
  sourceFrameCount: z.number().int().nonnegative(),
  sourceSopReferences: z.array(SegmentationFrameReferenceSchema),
})

export type WorkerAnnotationTargetSegmentInput = z.infer<
  typeof WorkerAnnotationTargetSegmentInputSchema
>

export const WorkerAnnotationOtherSegmentInputSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  voxelCount: z.number().int().nonnegative(),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
  checkpointIndex: MaskCheckpointManifestSchema,
  checkpointPayloadPath: z.string().min(1).nullable(),
})

export type WorkerAnnotationOtherSegmentInput = z.infer<
  typeof WorkerAnnotationOtherSegmentInputSchema
>

export const WorkerAnnotationApplyStrokePayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  regularGrid: RegularGridSchema,
  targetSegment: WorkerAnnotationTargetSegmentInputSchema,
  otherSegments: z.array(WorkerAnnotationOtherSegmentInputSchema),
  existingOverlapSummary: z.array(SegmentationOverlapEntrySchema),
  stroke: z.looseObject({
    commandId: SafeIdSchema,
    operation: StrokeOperationSchema,
    plane: AnnotationPlaneSchema,
    sliceIndex: z.number().int().nonnegative(),
    pointsLPS: z.array(Vec3Schema).min(1).max(4096),
    radiusMm: z.number().finite().positive(),
    roiIjk: MaskBboxXYZHalfOpenSchema.optional(),
    roiPolygon: RoiPolygonConstraintSchema.optional(),
    clientPatchSuperseded: z.boolean(),
  }),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
})

export type WorkerAnnotationApplyStrokePayload = z.infer<
  typeof WorkerAnnotationApplyStrokePayloadSchema
>

export const WorkerAnnotationApplyStrokeDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  changed: z.boolean(),
  noChange: z.boolean(),
  authoritativeAppliedOnce: z.boolean(),
  clientPatchSuperseded: z.boolean(),
  addedVoxels: z.number().int().nonnegative(),
  removedVoxels: z.number().int().nonnegative(),
  netDeltaVoxels: z.number().int(),
  voxelCountBefore: z.number().int().nonnegative(),
  voxelCountAfter: z.number().int().nonnegative(),
  volumeMm3After: z.number().finite().nonnegative(),
  volumeMlAfter: z.number().finite().nonnegative(),
  patchBboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  beforeDigestSha256: Sha256HexSchema,
  afterDigestSha256: Sha256HexSchema,
  beforeObjectDigestSha256: Sha256HexSchema,
  afterObjectDigestSha256: Sha256HexSchema,
  changedSlices: z.array(z.number().int().nonnegative()),
  recomputedSlices: z.array(z.number().int().nonnegative()),
  encoding: PatchEncodingSchema,
  patchByteLength: z.number().int().nonnegative(),
  rleXorByteLength: z.number().int().nonnegative(),
  bitmapXorByteLength: z.number().int().nonnegative(),
  stagedPatchFileName: SafeRelativePathSchema.nullable(),
  patchFileSha256: Sha256HexSchema.nullable(),
  updatedSegment: z.looseObject({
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
  }),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})

export type WorkerAnnotationApplyStrokeData = z.infer<
  typeof WorkerAnnotationApplyStrokeDataSchema
>

export const WorkerAnnotationApplyStrokeRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("annotation.applyStroke"),
  payload: WorkerAnnotationApplyStrokePayloadSchema,
})

export type WorkerAnnotationApplyStrokeRequest = z.infer<
  typeof WorkerAnnotationApplyStrokeRequestSchema
>

export const WorkerAnnotationApplyStrokeResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("annotation.applyStroke"),
  result: WorkerAnnotationApplyStrokeDataSchema,
})

export type WorkerAnnotationApplyStrokeResponse = z.infer<
  typeof WorkerAnnotationApplyStrokeResponseSchema
>
