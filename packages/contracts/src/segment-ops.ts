import { z } from "zod"
import {
  AnnotationPlaneSchema,
  PatchEncodingSchema,
  RoiPolygonConstraintSchema,
  WorkerAnnotationOtherSegmentInputSchema,
  WorkerAnnotationTargetSegmentInputSchema,
} from "./annotation.js"
import {
  SafeRelativePathSchema,
  Sha256HexSchema,
} from "./dicom-decode.js"
import {
  DicomCodedEntrySchema,
  SegmentationOverlapEntrySchema,
} from "./io-seg.js"
import {
  MaskBboxXYZHalfOpenSchema,
  MaskCheckpointManifestSchema,
  SafePublicStringSchema,
} from "./mask-checkpoint.js"
import { ObservationWriteGroundingSchema } from "./obs.js"
import { VerificationEvidenceBundleSchema } from "./obs-bundle.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  Vec3Schema,
} from "./spatial.js"
import { SafeIdSchema } from "./store.js"

// --- Partition Policy, Display Layer State & Per-Object Diagnostics ---

export const MAX_INLINE_PATCH_BASE64_LENGTH = 11_184_812 as const

export const PartitionModeSchema = z.enum([
  "allow-overlap",
  "mutually-exclusive",
])
export type PartitionMode = z.infer<typeof PartitionModeSchema>

export const PartitionPolicySchema = z
  .looseObject({
    mode: PartitionModeSchema.default("allow-overlap").describe(
      "Overlap policy: 'allow-overlap' (default, e.g. Liver + Tumor + Vessels) or 'mutually-exclusive' (pairwise disjoint partition group).",
    ),
    mutexSegmentIds: z
      .array(SafeIdSchema)
      .optional()
      .describe(
        "Explicit segmentIds that must stay pairwise disjoint with the target segment when mode is 'mutually-exclusive'.",
      ),
    partitionGroup: SafePublicStringSchema.optional().describe(
      "Optional named mutually-exclusive partition group (e.g. 'couinaud-subsegments') resolved from segment metadata.",
    ),
  })
  .superRefine((policy, ctx) => {
    if (policy.mode === "mutually-exclusive") {
      const hasIds =
        policy.mutexSegmentIds !== undefined &&
        policy.mutexSegmentIds.length > 0
      const hasGroup =
        policy.partitionGroup !== undefined &&
        policy.partitionGroup.trim().length > 0
      if (!hasIds && !hasGroup) {
        ctx.addIssue({
          code: "custom",
          path: ["mutexSegmentIds"],
          message:
            'When partitionPolicy.mode is "mutually-exclusive", provide at least one segment in "mutexSegmentIds" or specify "partitionGroup".',
        })
      }
    }
  })

export type PartitionPolicy = z.infer<typeof PartitionPolicySchema>

export const DisplayLayerStateSchema = z.looseObject({
  hiddenSegmentIds: z
    .array(SafeIdSchema)
    .optional()
    .describe(
      "UI/display-only hidden segment IDs; visibility NEVER alters formal medical edits or overlap semantics.",
    ),
  visibleSegmentIds: z
    .array(SafeIdSchema)
    .optional()
    .describe("Optional UI/display-only visible segment IDs."),
  intensitySourceRef: ArtifactRefSchema.optional().describe(
    "Optional display intensity volume reference; changing intensity source never alters the segmentation RegularGrid.",
  ),
  windowWidth: z.number().finite().positive().optional(),
  windowLevel: z.number().finite().optional(),
})

export type DisplayLayerState = z.infer<typeof DisplayLayerStateSchema>

export const ObjectFailureDiagnosticSchema = z.looseObject({
  segmentId: SafeIdSchema,
  code: z.string().min(1),
  reason: z.string().min(1),
  message: SafePublicStringSchema,
  details: z.record(z.string(), z.unknown()).optional(),
})

export type ObjectFailureDiagnostic = z.infer<
  typeof ObjectFailureDiagnosticSchema
>

// --- Contour Actions & Multi-Object Patch Entry ---

export const ContourActionSchema = z.enum([
  "fill",
  "erase",
  "scissors-keep-inside",
  "scissors-cut-inside",
])
export type ContourAction = z.infer<typeof ContourActionSchema>

export const SegmentPatchRoleSchema = z.enum([
  "primary",
  "mutex-linked",
  "patch-target",
  "inverse-target",
])
export type SegmentPatchRole = z.infer<typeof SegmentPatchRoleSchema>

export const SegmentPatchEntrySchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  commandId: SafeIdSchema,
  draftId: SafeIdSchema,
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  role: SegmentPatchRoleSchema,
  operation: z.string().min(1),
  plane: AnnotationPlaneSchema.optional(),
  sliceIndex: z.number().int().nonnegative().optional(),
  sourceRevision: ArtifactRefSchema,
  resultingRevision: ArtifactRefSchema,
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  beforeDigestSha256: Sha256HexSchema,
  afterDigestSha256: Sha256HexSchema,
  beforeRegionDigestSha256: Sha256HexSchema.nullable(),
  afterRegionDigestSha256: Sha256HexSchema.nullable(),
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
  roiIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  actorId: SafeIdSchema,
  createdAt: z.iso.datetime(),
})

export type SegmentPatchEntry = z.infer<typeof SegmentPatchEntrySchema>

// --- Vector Contour Annotation Artifact Payload (kind: "annotation") ---

export const VectorContourAnnotationPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("annotation"),
  annotationType: z.literal("closed-contour"),
  draftId: SafeIdSchema,
  commandId: SafeIdSchema,
  targetVolume: ArtifactRefSchema,
  targetSegmentation: ArtifactRefSchema,
  resultingSegmentation: ArtifactRefSchema.nullable(),
  segmentId: SafeIdSchema,
  action: ContourActionSchema,
  plane: AnnotationPlaneSchema,
  sliceIndex: z.number().int().nonnegative(),
  polygonLPS: z.array(Vec3Schema).min(3).max(4096),
  normalLPS: Vec3Schema,
  areaMm2: z.number().finite().positive(),
  perimeterMm: z.number().finite().positive(),
  partitionPolicy: PartitionPolicySchema,
  displayState: DisplayLayerStateSchema.nullable(),
  regularGrid: RegularGridSchema,
  actorId: SafeIdSchema,
  createdAt: z.iso.datetime(),
})

export type VectorContourAnnotationPayload = z.infer<
  typeof VectorContourAnnotationPayloadSchema
>

// --- Operation Contracts: annotation.applyContour ---

export const ApplyContourInputSchema = z.looseObject({
  commandId: SafeIdSchema.optional().describe(
    "Optional client command identifier (auto-generated if omitted).",
  ),
  draftId: SafeIdSchema.describe("Target open draft identifier."),
  expectedHead: ArtifactRefSchema.describe(
    "Expected current draft head ({ id, revision }); mismatch returns REVISION_CONFLICT.",
  ),
  segmentId: SafeIdSchema.describe(
    "Target primary segment identifier within the pinned segmentation.",
  ),
  action: ContourActionSchema.describe(
    "Closed contour action: 'fill', 'erase', 'scissors-keep-inside', or 'scissors-cut-inside'.",
  ),
  plane: AnnotationPlaneSchema.describe(
    "Orthogonal slice plane: 'axial', 'coronal', or 'sagittal'.",
  ),
  sliceIndex: z
    .number()
    .int()
    .nonnegative()
    .describe("Zero-based slice index along the plane normal axis."),
  polygonLPS: z
    .array(Vec3Schema)
    .max(4096)
    .describe(
      "Ordered closed polygon vertices in patient LPS mm on the specified slice (minimum 3 non-collinear vertices).",
    ),
  normalLPS: Vec3Schema.describe(
    "Unit plane normal vector in patient LPS coordinates, validated against the target slice plane normal.",
  ),
  expectedGrid: RegularGridSchema.optional().describe(
    "Optional expected RegularGrid checked against the target segmentation grid.",
  ),
  expectedFrameId: z
    .string()
    .min(1)
    .optional()
    .describe("Optional expected spatial frameId."),
  expectedGridDigestSha256: Sha256HexSchema.optional().describe(
    "Optional expected canonical RegularGrid SHA-256 digest.",
  ),
  roiIjk: MaskBboxXYZHalfOpenSchema.optional().describe(
    "Optional authorized edit ROI [x0,x1,y0,y1,z0,z1]; any affected voxel outside rejects atomically.",
  ),
  allowedSegmentIds: z
    .array(SafeIdSchema)
    .min(1)
    .optional()
    .describe("Optional authorized segment allow-list verified before mutation."),
  commentGrantId: SafeIdSchema.optional().describe(
    "Optional active spatial comment grant identifier; enforces intent, allowedSegments, per-voxel ROI, and baseline staleness.",
  ),
  partitionPolicy: PartitionPolicySchema.optional().describe(
    "Overlap vs mutually-exclusive partition policy (defaults to allow-overlap).",
  ),
  displayState: DisplayLayerStateSchema.optional().describe(
    "Display-only layer visibility/source metadata; never alters formal medical edits or RegularGrid.",
  ),
  preserveVectorAnnotation: z
    .boolean()
    .optional()
    .default(true)
    .describe(
      "Persist the original closed vector contour as an immutable kind='annotation' artifact linked in source_edges (default true).",
    ),
  annotationName: SafePublicStringSchema.optional().describe(
    "Optional human-readable name for the recorded vector contour annotation artifact.",
  ),
  observation: ObservationWriteGroundingSchema.optional().describe(
    "Optional observation grounding metadata verified for write eligibility.",
  ),
})

export type ApplyContourInput = z.infer<typeof ApplyContourInputSchema>

export const ApplyContourOutputSchema = z.looseObject({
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
  action: ContourActionSchema,
  plane: AnnotationPlaneSchema,
  sliceIndex: z.number().int().nonnegative(),
  areaMm2: z.number().finite().positive(),
  perimeterMm: z.number().finite().positive(),
  partitionPolicy: PartitionPolicySchema,
  displayState: DisplayLayerStateSchema.nullable(),
  vectorAnnotationRef: ArtifactRefSchema.nullable(),
  vectorAnnotationAssetRef: AssetRefSchema.nullable(),
  affectedSegmentIds: z.array(SafeIdSchema),
  segmentPatches: z.array(SegmentPatchEntrySchema),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
  sources: z.array(ArtifactRefSchema),
  recomputedSlices: z.array(z.number().int().nonnegative()),
  regularGrid: RegularGridSchema,
  verificationEvidence: VerificationEvidenceBundleSchema.optional(),
})

export type ApplyContourOutput = z.infer<typeof ApplyContourOutputSchema>

// --- Operation Contracts: segmentation.applyPatch ---

export const LocalBinaryPatchSpecSchema = z
  .looseObject({
    segmentId: SafeIdSchema.describe("Target segment identifier."),
    bboxIjk: MaskBboxXYZHalfOpenSchema.describe(
      "Global half-open voxel bounding box [x0,x1,y0,y1,z0,z1] of the local patch.",
    ),
    expectedBeforeDigestSha256: Sha256HexSchema.optional().describe(
      "Expected SHA-256 digest of the packed-lsb region bits inside bboxIjk (or full segment logicalMaskSha256) prior to applying XOR.",
    ),
    expectedBeforeBitsBase64: z
      .string()
      .min(1)
      .max(MAX_INLINE_PATCH_BASE64_LENGTH)
      .optional()
      .describe(
        "Optional explicit row-padded LSB-first bit-packed pre-value region bitmap verified bit-for-bit before applying XOR.",
      ),
    patchEncoding: PatchEncodingSchema.describe(
      "XOR patch payload encoding: 'rle-xor' or 'bitmap-xor'.",
    ),
    payloadBase64: z
      .string()
      .min(1)
      .max(MAX_INLINE_PATCH_BASE64_LENGTH)
      .optional()
      .describe("Base64-encoded MXP1 XOR patch payload (or raw packed bits for bitmap-xor)."),
    xorBitsBase64: z
      .string()
      .min(1)
      .max(MAX_INLINE_PATCH_BASE64_LENGTH)
      .optional()
      .describe("Alias for payloadBase64 carrying XOR patch bits."),
    patchAssetId: SafeIdSchema.optional().describe(
      "Optional immutable CAS assetId of a previously persisted XOR patch to apply (forward or inverse).",
    ),
  })
  .superRefine((item, ctx) => {
    if (
      item.expectedBeforeDigestSha256 === undefined &&
      item.expectedBeforeBitsBase64 === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["expectedBeforeDigestSha256"],
        message:
          'Local binary patch must specify "expectedBeforeDigestSha256" or "expectedBeforeBitsBase64" for pre-value verification.',
      })
    }
    const payloadSources =
      (item.payloadBase64 !== undefined ? 1 : 0) +
      (item.xorBitsBase64 !== undefined ? 1 : 0) +
      (item.patchAssetId !== undefined ? 1 : 0)
    if (payloadSources !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["payloadBase64"],
        message:
          'Local binary patch must specify exactly one of "payloadBase64", "xorBitsBase64", or "patchAssetId".',
      })
    }
  })

export type LocalBinaryPatchSpec = z.infer<typeof LocalBinaryPatchSpecSchema>

export const ApplyPatchInputSchema = z
  .looseObject({
    commandId: SafeIdSchema.optional().describe(
      "Optional client command identifier (auto-generated if omitted).",
    ),
    draftId: SafeIdSchema.describe("Target open draft identifier."),
    expectedHead: ArtifactRefSchema.describe(
      "Expected current draft head ({ id, revision }); mismatch returns REVISION_CONFLICT.",
    ),
    segmentId: SafeIdSchema.optional().describe(
      "Target segment identifier for single-segment local binary patch mode.",
    ),
    bboxIjk: MaskBboxXYZHalfOpenSchema.optional().describe(
      "Global half-open bbox [x0,x1,y0,y1,z0,z1] for single-segment local binary patch mode.",
    ),
    expectedBeforeDigestSha256: Sha256HexSchema.optional().describe(
      "Expected pre-value SHA-256 digest (packed-lsb region digest inside bboxIjk or full logicalMaskSha256).",
    ),
    expectedBeforeBitsBase64: z
      .string()
      .min(1)
      .max(MAX_INLINE_PATCH_BASE64_LENGTH)
      .optional()
      .describe(
        "Optional explicit row-padded LSB-first packed pre-value bitmap verified before applying XOR.",
      ),
    patchEncoding: PatchEncodingSchema.optional().describe(
      "XOR patch payload encoding: 'rle-xor' or 'bitmap-xor'.",
    ),
    payloadBase64: z
      .string()
      .min(1)
      .max(MAX_INLINE_PATCH_BASE64_LENGTH)
      .optional()
      .describe("Base64-encoded XOR patch payload."),
    xorBitsBase64: z
      .string()
      .min(1)
      .max(MAX_INLINE_PATCH_BASE64_LENGTH)
      .optional()
      .describe("Alias for payloadBase64 carrying XOR patch payload."),
    patchAssetId: SafeIdSchema.optional().describe(
      "Optional immutable CAS assetId of a stored XOR patch.",
    ),
    segmentPatches: z
      .array(LocalBinaryPatchSpecSchema)
      .min(1)
      .optional()
      .describe(
        "Multi-object atomic local binary patches applied together in one revision with per-object pre-value verification.",
      ),
    inverseOfPatchRevision: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "Optional prior segmentation revision number whose stored per-object XOR patches are verified and inverted atomically in ONE revision.",
      ),
    expectedGrid: RegularGridSchema.optional(),
    expectedFrameId: z.string().min(1).optional(),
    expectedGridDigestSha256: Sha256HexSchema.optional(),
    roiIjk: MaskBboxXYZHalfOpenSchema.optional().describe(
      "Optional authorized edit ROI [x0,x1,y0,y1,z0,z1]; any patch extending outside rejects atomically.",
    ),
    allowedSegmentIds: z
      .array(SafeIdSchema)
      .min(1)
      .optional()
      .describe("Optional authorized segment allow-list verified before mutation."),
    commentGrantId: SafeIdSchema.optional().describe(
      "Optional active spatial comment grant identifier; enforces intent, allowedSegments, per-voxel ROI, and baseline staleness.",
    ),
    partitionPolicy: PartitionPolicySchema.optional().describe(
      "Optional overlap vs mutually-exclusive partition policy.",
    ),
    displayState: DisplayLayerStateSchema.optional().describe(
      "Optional display-only visibility/source metadata; never alters formal medical edits.",
    ),
    observation: ObservationWriteGroundingSchema.optional().describe(
      "Optional observation grounding metadata verified for write eligibility (rejects missing frames, downsampled/overview images, and ungrounded 3D screenshots).",
    ),
  })
  .superRefine((input, ctx) => {
    const hasInverse = input.inverseOfPatchRevision !== undefined
    const hasBatch =
      input.segmentPatches !== undefined && input.segmentPatches.length > 0
    const hasSingle = input.segmentId !== undefined

    const modeCount = (hasInverse ? 1 : 0) + (hasBatch ? 1 : 0) + (hasSingle ? 1 : 0)
    if (modeCount !== 1) {
      ctx.addIssue({
        code: "custom",
        message:
          'Specify exactly one patch mode: single-segment ("segmentId" + "bboxIjk" + patch payload), multi-segment ("segmentPatches"), or "inverseOfPatchRevision".',
      })
      return
    }

    if (hasSingle) {
      if (!input.bboxIjk) {
        ctx.addIssue({
          code: "custom",
          path: ["bboxIjk"],
          message: 'Single-segment patch requires "bboxIjk".',
        })
      }
      if (!input.patchEncoding) {
        ctx.addIssue({
          code: "custom",
          path: ["patchEncoding"],
          message: 'Single-segment patch requires "patchEncoding".',
        })
      }
      if (
        input.expectedBeforeDigestSha256 === undefined &&
        input.expectedBeforeBitsBase64 === undefined
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["expectedBeforeDigestSha256"],
          message:
            'Single-segment patch requires "expectedBeforeDigestSha256" or "expectedBeforeBitsBase64".',
        })
      }
      const payloadSources =
        (input.payloadBase64 !== undefined ? 1 : 0) +
        (input.xorBitsBase64 !== undefined ? 1 : 0) +
        (input.patchAssetId !== undefined ? 1 : 0)
      if (payloadSources !== 1) {
        ctx.addIssue({
          code: "custom",
          path: ["payloadBase64"],
          message:
            'Single-segment patch requires exactly one of "payloadBase64", "xorBitsBase64", or "patchAssetId".',
        })
      }
    }
  })

export type ApplyPatchInput = z.infer<typeof ApplyPatchInputSchema>

export const ApplyPatchOutputSchema = z.looseObject({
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
  inverseOfPatchRevision: z.number().int().min(1).nullable(),
  partitionPolicy: PartitionPolicySchema,
  displayState: DisplayLayerStateSchema.nullable(),
  affectedSegmentIds: z.array(SafeIdSchema),
  segmentPatches: z.array(SegmentPatchEntrySchema),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
  sources: z.array(ArtifactRefSchema),
  recomputedSlices: z.array(z.number().int().nonnegative()),
  regularGrid: RegularGridSchema,
  verificationEvidence: VerificationEvidenceBundleSchema.optional(),
})

export type ApplyPatchOutput = z.infer<typeof ApplyPatchOutputSchema>

// --- Operation Contracts: segmentation.updateSegmentSemantics ---

export const UpdateSegmentSemanticsInputSchema = z.looseObject({
  commandId: SafeIdSchema.optional(),
  draftId: SafeIdSchema.describe("Target open draft identifier."),
  expectedHead: ArtifactRefSchema.describe(
    "Expected current draft head ({ id, revision }); mismatch returns REVISION_CONFLICT.",
  ),
  segmentId: SafeIdSchema.describe(
    "Target segment identifier to select or update semantics for.",
  ),
  label: SafePublicStringSchema.optional().describe(
    "Updated human-readable segment label.",
  ),
  description: SafePublicStringSchema.nullable()
    .optional()
    .describe("Updated segment description (null clears description)."),
  codedEntry: DicomCodedEntrySchema.optional().describe(
    "Updated DICOM/SNOMED coded entry applied to segmentedPropertyType.",
  ),
  segmentedPropertyCategory: DicomCodedEntrySchema.optional().describe(
    "Optional updated DICOM SegmentedPropertyCategoryCodeSequence entry.",
  ),
  segmentedPropertyType: DicomCodedEntrySchema.optional().describe(
    "Optional updated DICOM SegmentedPropertyTypeCodeSequence entry.",
  ),
  partitionGroup: SafePublicStringSchema.nullable()
    .optional()
    .describe(
      "Optional mutually-exclusive partition group identifier (null clears partitionGroup).",
    ),
  selected: z
    .boolean()
    .optional()
    .describe(
      "Mark this segment as the active selected segment in draft metadata.",
    ),
  displayState: DisplayLayerStateSchema.optional().describe(
    "Display layer metadata (e.g., hiddenSegmentIds, window/level); NEVER alters RegularGrid or masks.",
  ),
  intensitySourceRef: ArtifactRefSchema.optional().describe(
    "Optional updated display/intensity source reference; NEVER alters the segmentation RegularGrid or masks.",
  ),
  expectedGrid: RegularGridSchema.optional(),
  expectedFrameId: z.string().min(1).optional(),
  expectedGridDigestSha256: Sha256HexSchema.optional(),
  allowedSegmentIds: z.array(SafeIdSchema).min(1).optional(),
  commentGrantId: SafeIdSchema.optional().describe(
    "Optional active spatial comment grant identifier enforcing edit scope.",
  ),
})

export type UpdateSegmentSemanticsInput = z.infer<
  typeof UpdateSegmentSemanticsInputSchema
>

export const UpdatedSegmentSemanticsSummarySchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  description: SafePublicStringSchema.nullable(),
  segmentedPropertyCategory: DicomCodedEntrySchema.nullable(),
  segmentedPropertyType: DicomCodedEntrySchema.nullable(),
  partitionGroup: SafePublicStringSchema.nullable(),
  voxelCount: z.number().int().nonnegative(),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
})

export type UpdatedSegmentSemanticsSummary = z.infer<
  typeof UpdatedSegmentSemanticsSummarySchema
>

export const UpdateSegmentSemanticsOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  draftId: SafeIdSchema,
  commandId: SafeIdSchema,
  authorId: SafeIdSchema,
  previousHead: ArtifactRefSchema,
  head: ArtifactRefSchema,
  approvedHead: ArtifactRefSchema.nullable(),
  segmentId: SafeIdSchema,
  selected: z.boolean(),
  segment: UpdatedSegmentSemanticsSummarySchema,
  regularGrid: RegularGridSchema,
  regularGridDigestSha256: Sha256HexSchema,
  gridPreserved: z.literal(true),
  maskDigestsPreserved: z.literal(true),
  displayState: DisplayLayerStateSchema.nullable(),
  intensitySourceRef: ArtifactRefSchema.nullable(),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
  sources: z.array(ArtifactRefSchema),
})

export type UpdateSegmentSemanticsOutput = z.infer<
  typeof UpdateSegmentSemanticsOutputSchema
>

// --- Python Worker Protocol Contracts: annotation.applyContour & segmentation.applyPatch ---

export const WorkerSegmentUpdateResultSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  role: SegmentPatchRoleSchema,
  operation: z.string().min(1),
  changed: z.boolean(),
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
  beforeRegionDigestSha256: Sha256HexSchema.nullable(),
  afterRegionDigestSha256: Sha256HexSchema.nullable(),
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
})

export type WorkerSegmentUpdateResult = z.infer<
  typeof WorkerSegmentUpdateResultSchema
>

export const WorkerAnnotationApplyContourPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  regularGrid: RegularGridSchema,
  targetSegment: WorkerAnnotationTargetSegmentInputSchema,
  mutexSegments: z.array(WorkerAnnotationTargetSegmentInputSchema),
  otherSegments: z.array(WorkerAnnotationOtherSegmentInputSchema),
  existingOverlapSummary: z.array(SegmentationOverlapEntrySchema),
  contour: z.looseObject({
    commandId: SafeIdSchema,
    action: ContourActionSchema,
    plane: AnnotationPlaneSchema,
    sliceIndex: z.number().int().nonnegative(),
    polygonLPS: z.array(Vec3Schema).max(4096),
    normalLPS: Vec3Schema,
    roiIjk: MaskBboxXYZHalfOpenSchema.optional(),
    roiPolygon: RoiPolygonConstraintSchema.optional(),
    partitionMode: PartitionModeSchema,
    mutexSegmentIds: z.array(SafeIdSchema),
    authorizedSegmentIds: z.array(SafeIdSchema).optional(),
  }),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
})

export type WorkerAnnotationApplyContourPayload = z.infer<
  typeof WorkerAnnotationApplyContourPayloadSchema
>

export const WorkerAnnotationApplyContourDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  changed: z.boolean(),
  noChange: z.boolean(),
  areaMm2: z.number().finite().positive(),
  perimeterMm: z.number().finite().positive(),
  affectedSegmentIds: z.array(SafeIdSchema),
  segmentUpdates: z.array(WorkerSegmentUpdateResultSchema),
  recomputedSlices: z.array(z.number().int().nonnegative()),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})

export type WorkerAnnotationApplyContourData = z.infer<
  typeof WorkerAnnotationApplyContourDataSchema
>

export const WorkerAnnotationApplyContourRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("annotation.applyContour"),
  payload: WorkerAnnotationApplyContourPayloadSchema,
})

export type WorkerAnnotationApplyContourRequest = z.infer<
  typeof WorkerAnnotationApplyContourRequestSchema
>

export const WorkerAnnotationApplyContourResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("annotation.applyContour"),
  result: WorkerAnnotationApplyContourDataSchema,
})

export type WorkerAnnotationApplyContourResponse = z.infer<
  typeof WorkerAnnotationApplyContourResponseSchema
>

export const WorkerPatchItemInputSchema = z.looseObject({
  segmentId: SafeIdSchema,
  bboxIjk: MaskBboxXYZHalfOpenSchema,
  expectedBeforeDigestSha256: Sha256HexSchema.optional(),
  expectedBeforeBitsBase64: z.string().min(1).optional(),
  patchEncoding: PatchEncodingSchema,
  payloadBase64: z.string().min(1).optional(),
  patchPayloadPath: z.string().min(1).optional(),
  role: SegmentPatchRoleSchema.optional(),
  operationLabel: z.string().min(1).optional(),
})

export type WorkerPatchItemInput = z.infer<typeof WorkerPatchItemInputSchema>

export const WorkerSegmentationApplyPatchPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  regularGrid: RegularGridSchema,
  targetSegments: z.array(WorkerAnnotationTargetSegmentInputSchema).min(1),
  mutexSegments: z.array(WorkerAnnotationTargetSegmentInputSchema),
  otherSegments: z.array(WorkerAnnotationOtherSegmentInputSchema),
  existingOverlapSummary: z.array(SegmentationOverlapEntrySchema),
  patchRequest: z.looseObject({
    commandId: SafeIdSchema,
    patches: z.array(WorkerPatchItemInputSchema).min(1),
    roiIjk: MaskBboxXYZHalfOpenSchema.optional(),
    roiPolygon: RoiPolygonConstraintSchema.optional(),
    partitionMode: PartitionModeSchema,
    mutexSegmentIds: z.array(SafeIdSchema),
    authorizedSegmentIds: z.array(SafeIdSchema).optional(),
    isInverse: z.boolean().optional(),
  }),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
})

export type WorkerSegmentationApplyPatchPayload = z.infer<
  typeof WorkerSegmentationApplyPatchPayloadSchema
>

export const WorkerSegmentationApplyPatchDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  changed: z.boolean(),
  noChange: z.boolean(),
  affectedSegmentIds: z.array(SafeIdSchema),
  segmentUpdates: z.array(WorkerSegmentUpdateResultSchema),
  recomputedSlices: z.array(z.number().int().nonnegative()),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
})

export type WorkerSegmentationApplyPatchData = z.infer<
  typeof WorkerSegmentationApplyPatchDataSchema
>

export const WorkerSegmentationApplyPatchRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("segmentation.applyPatch"),
  payload: WorkerSegmentationApplyPatchPayloadSchema,
})

export type WorkerSegmentationApplyPatchRequest = z.infer<
  typeof WorkerSegmentationApplyPatchRequestSchema
>

export const WorkerSegmentationApplyPatchResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("segmentation.applyPatch"),
  result: WorkerSegmentationApplyPatchDataSchema,
})

export type WorkerSegmentationApplyPatchResponse = z.infer<
  typeof WorkerSegmentationApplyPatchResponseSchema
>
