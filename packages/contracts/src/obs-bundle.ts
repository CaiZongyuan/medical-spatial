import { z } from "zod"
import { Sha256HexSchema } from "./dicom-decode.js"
import {
  MaskBboxXYZHalfOpenSchema,
  SafePublicStringSchema,
} from "./mask-checkpoint.js"
import {
  DEFAULT_MAX_MONTAGE_TILES,
  ObservationCrop2DSchema,
  ObservationPlaneSchema,
  ObservationRotateDegSchema,
  ObservationRunAccountingSchema,
  PositiveIntSizePairSchema,
  PositiveSizePairSchema,
  RgbColorSchema,
} from "./obs.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  SCHEMA_VERSION,
  Vec3Schema,
} from "./spatial.js"
import { SafeIdSchema } from "./store.js"

// --- Read-Only Composite Observation Bundle Kinds (Plan §10.5, MS-41 / OBS-02.b) ---

export const OBSERVATION_BUNDLE_READ_ONLY_KINDS = [
  "image.overview",
  "image.montage",
  "image.crop",
  "image.slice",
  "image.sample",
  "segmentation.overlay",
  "segmentation.inspect",
  "spatial.volume",
  "history.diff",
] as const

export const ObservationBundleItemKindSchema = z.enum(
  OBSERVATION_BUNDLE_READ_ONLY_KINDS,
)
export type ObservationBundleItemKind = z.infer<
  typeof ObservationBundleItemKindSchema
>

export const ObservationBundleModeSchema = z.enum([
  "observation",
  "verification",
])
export type ObservationBundleMode = z.infer<typeof ObservationBundleModeSchema>

export const ObservationBundleStatusSchema = z.enum(["ok", "partial", "failed"])
export type ObservationBundleStatus = z.infer<
  typeof ObservationBundleStatusSchema
>

export const ObservationBundleItemStatusSchema = z.enum([
  "ok",
  "failed",
  "skipped_budget",
  "unauthorized",
])
export type ObservationBundleItemStatus = z.infer<
  typeof ObservationBundleItemStatusSchema
>

export const ObservationBundleBudgetSchema = z.looseObject({
  maxFrames: z.number().int().min(1).optional(),
  maxPixels: z.number().int().min(1).optional(),
  maxBytes: z.number().int().min(1).optional(),
  maxElapsedMs: z.number().int().min(1).optional(),
})
export type ObservationBundleBudget = z.infer<
  typeof ObservationBundleBudgetSchema
>

// --- Verification Evidence Pillars (Plan §10.5 #3, MS-41 AC3) ---

export const VERIFICATION_PILLAR_NAMES = [
  "changeScope",
  "spatialMapping",
  "integrity",
  "boundaryCheck",
] as const

export const VerificationPillarNameSchema = z.enum(VERIFICATION_PILLAR_NAMES)
export type VerificationPillarName = z.infer<
  typeof VerificationPillarNameSchema
>

export const VerificationPillarStatusSchema = z.enum([
  "ok",
  "failed",
  "missing",
])
export type VerificationPillarStatus = z.infer<
  typeof VerificationPillarStatusSchema
>

export const VerificationSegmentChangeSummarySchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  unchanged: z.boolean(),
  addedVoxels: z.number().int().nonnegative(),
  removedVoxels: z.number().int().nonnegative(),
  netDeltaVoxels: z.number().int(),
  volumeDeltaMm3: z.number().finite(),
  changedSlices: z.array(z.number().int().nonnegative()),
  changedBboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
})
export type VerificationSegmentChangeSummary = z.infer<
  typeof VerificationSegmentChangeSummarySchema
>

export const VerificationChangeScopePillarSchema = z.looseObject({
  status: VerificationPillarStatusSchema,
  affectedSliceRange: z
    .tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])
    .nullable()
    .optional(),
  changedSlices: z.array(z.number().int().nonnegative()).optional(),
  addedVoxels: z.number().int().nonnegative().optional(),
  removedVoxels: z.number().int().nonnegative().optional(),
  unchangedVoxels: z.number().int().nonnegative().optional(),
  netDeltaVoxels: z.number().int().optional(),
  volumeDeltaMm3: z.number().finite().optional(),
  volumeDeltaMl: z.number().finite().optional(),
  perSegmentDiffs: z.array(VerificationSegmentChangeSummarySchema).optional(),
  errorMessage: SafePublicStringSchema.optional(),
})
export type VerificationChangeScopePillar = z.infer<
  typeof VerificationChangeScopePillarSchema
>

export const VerificationSpatialMappingPillarSchema = z.looseObject({
  status: VerificationPillarStatusSchema,
  frameId: z.string().min(1).optional(),
  regularGridMatch: z.boolean().optional(),
  maxAffineDiffMm: z.number().finite().nonnegative().optional(),
  plane: ObservationPlaneSchema.optional(),
  sliceIndex: z.number().int().optional(),
  originLPS: Vec3Schema.optional(),
  stepULPS: Vec3Schema.optional(),
  stepVLPS: Vec3Schema.optional(),
  widthPx: z.number().int().min(1).optional(),
  heightPx: z.number().int().min(1).optional(),
  windowWidth: z.number().finite().positive().optional(),
  windowLevel: z.number().finite().optional(),
  image: AssetRefSchema.optional(),
  errorMessage: SafePublicStringSchema.optional(),
})
export type VerificationSpatialMappingPillar = z.infer<
  typeof VerificationSpatialMappingPillarSchema
>

export const VerificationSegmentDigestSchema = z.looseObject({
  segmentId: SafeIdSchema,
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
  voxelCount: z.number().int().nonnegative(),
})
export type VerificationSegmentDigest = z.infer<
  typeof VerificationSegmentDigestSchema
>

export const VerificationIntegrityPillarSchema = z.looseObject({
  status: VerificationPillarStatusSchema,
  candidateContentHash: Sha256HexSchema.optional(),
  candidateLogicalDigestSha256: Sha256HexSchema.optional(),
  segmentDigests: z.array(VerificationSegmentDigestSchema).optional(),
  assetsVerified: z.boolean().optional(),
  baselineAncestryVerified: z.boolean().optional(),
  issues: z.array(SafePublicStringSchema).optional(),
  errorMessage: SafePublicStringSchema.optional(),
})
export type VerificationIntegrityPillar = z.infer<
  typeof VerificationIntegrityPillarSchema
>

export const VerificationBoundaryCheckPillarSchema = z.looseObject({
  status: VerificationPillarStatusSchema,
  outOfRoiVoxelCount: z.number().int().nonnegative().optional(),
  outOfGridBoundsCount: z.number().int().nonnegative().optional(),
  unauthorizedSegmentCount: z.number().int().nonnegative().optional(),
  roiIjk: MaskBboxXYZHalfOpenSchema.nullable().optional(),
  checkedSegmentIds: z.array(SafeIdSchema).optional(),
  issues: z.array(SafePublicStringSchema).optional(),
  errorMessage: SafePublicStringSchema.optional(),
})
export type VerificationBoundaryCheckPillar = z.infer<
  typeof VerificationBoundaryCheckPillarSchema
>

export const VerificationEvidenceBundleSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  verificationId: SafeIdSchema,
  bundleId: SafeIdSchema.optional(),
  draftId: SafeIdSchema.optional(),
  volume: ArtifactRefSchema.optional(),
  baseline: ArtifactRefSchema,
  baselineContentHash: Sha256HexSchema.optional(),
  candidate: ArtifactRefSchema,
  candidateContentHash: Sha256HexSchema,
  candidateDigestSha256: Sha256HexSchema,
  status: z.enum(["complete", "incomplete", "failed"]),
  generatedAt: z.iso.datetime(),
  pillars: z.looseObject({
    changeScope: VerificationChangeScopePillarSchema.optional(),
    spatialMapping: VerificationSpatialMappingPillarSchema.optional(),
    integrity: VerificationIntegrityPillarSchema.optional(),
    boundaryCheck: VerificationBoundaryCheckPillarSchema.optional(),
  }),
  missingPillars: z.array(VerificationPillarNameSchema),
  failedPillars: z.array(VerificationPillarNameSchema),
})
export type VerificationEvidenceBundle = z.infer<
  typeof VerificationEvidenceBundleSchema
>

// --- Sub-Item Input Schemas for observation.bundle ---

const BundleItemBaseSchema = z.looseObject({
  itemId: SafeIdSchema.describe(
    "Unique stable item identifier within the bundle.",
  ),
  stepId: SafeIdSchema.optional().describe(
    "Optional explicit stepId associated with this sub-item.",
  ),
})

export const BundleImageOverviewItemSchema = BundleItemBaseSchema.extend({
  kind: z.literal("image.overview"),
  volume: ArtifactRefSchema.optional(),
  segmentation: ArtifactRefSchema.optional(),
  segmentIds: z.array(SafeIdSchema).min(1).optional(),
  segmentColors: z.record(SafeIdSchema, RgbColorSchema).optional(),
  opacity: z.number().finite().min(0).max(1).default(0.45),
  plane: ObservationPlaneSchema.default("axial"),
  representativeSliceIndex: z.number().int().optional(),
  downsampleFactor: z.number().int().min(1).max(16).optional(),
  sliceStride: z.number().int().min(1).optional(),
  windowWidth: z.number().finite().positive().optional(),
  windowLevel: z.number().finite().optional(),
  rotateDeg: ObservationRotateDegSchema.default(0),
  flipHorizontal: z.boolean().default(false),
  flipVertical: z.boolean().default(false),
  flipX: z.boolean().optional(),
  flipY: z.boolean().optional(),
  providerDownsampleScale: z.number().finite().positive().max(1).default(1),
})

export const BundleImageMontageItemSchema = BundleItemBaseSchema.extend({
  kind: z.literal("image.montage"),
  volume: ArtifactRefSchema.optional(),
  segmentation: ArtifactRefSchema.optional(),
  segmentIds: z.array(SafeIdSchema).min(1).optional(),
  segmentColors: z.record(SafeIdSchema, RgbColorSchema).optional(),
  opacity: z.number().finite().min(0).max(1).default(0.45),
  plane: ObservationPlaneSchema.default("axial"),
  sliceIndices: z
    .array(z.number().int())
    .min(1)
    .max(DEFAULT_MAX_MONTAGE_TILES)
    .optional(),
  startSlice: z.number().int().optional(),
  count: z.number().int().min(1).max(DEFAULT_MAX_MONTAGE_TILES).optional(),
  stride: z.number().int().min(1).default(1),
  columns: z.number().int().min(1).max(16).optional(),
  rows: z.number().int().min(1).max(16).optional(),
  gutterPx: z.number().int().min(0).max(32).default(0),
  crop: ObservationCrop2DSchema.optional(),
  centerLPS: Vec3Schema.optional(),
  sizePx: PositiveIntSizePairSchema.optional(),
  extentMm: PositiveSizePairSchema.optional(),
  windowWidth: z.number().finite().positive().optional(),
  windowLevel: z.number().finite().optional(),
  rotateDeg: ObservationRotateDegSchema.default(0),
  flipHorizontal: z.boolean().default(false),
  flipVertical: z.boolean().default(false),
  flipX: z.boolean().optional(),
  flipY: z.boolean().optional(),
  zoom: z.number().finite().positive().optional(),
  scaleFactor: z.number().finite().positive().default(1),
  downsampleFactor: z.number().int().min(1).max(16).default(1),
  providerDownsampleScale: z.number().finite().positive().max(1).default(1),
  allowMissingFrames: z.boolean().default(true),
})

export const BundleImageCropItemSchema = BundleItemBaseSchema.extend({
  kind: z.literal("image.crop"),
  volume: ArtifactRefSchema.optional(),
  plane: ObservationPlaneSchema.default("axial"),
  sliceIndex: z.number().int().optional(),
  crop: ObservationCrop2DSchema.optional(),
  centerLPS: Vec3Schema.optional(),
  anchorLPS: Vec3Schema.optional(),
  commentId: SafeIdSchema.optional(),
  sizePx: PositiveIntSizePairSchema.optional(),
  extentMm: PositiveSizePairSchema.optional(),
  includeOrthogonalPlanes: z.boolean().default(false),
  orthogonalPlanes: z.array(ObservationPlaneSchema).min(1).max(3).optional(),
  windowWidth: z.number().finite().positive().optional(),
  windowLevel: z.number().finite().optional(),
  rotateDeg: ObservationRotateDegSchema.default(0),
  flipHorizontal: z.boolean().default(false),
  flipVertical: z.boolean().default(false),
  flipX: z.boolean().optional(),
  flipY: z.boolean().optional(),
  zoom: z.number().finite().positive().optional(),
  scaleFactor: z.number().finite().positive().default(1),
  downsampleFactor: z.number().int().min(1).max(16).default(1),
  providerDownsampleScale: z.number().finite().positive().max(1).default(1),
  allowMissingFrame: z.boolean().default(false),
})

export const BundleImageSliceItemSchema = BundleItemBaseSchema.extend({
  kind: z.literal("image.slice"),
  volume: ArtifactRefSchema.optional(),
  plane: ObservationPlaneSchema.default("axial"),
  sliceIndex: z.number().int(),
  windowWidth: z.number().finite().positive().optional(),
  windowLevel: z.number().finite().optional(),
  rotateDeg: ObservationRotateDegSchema.default(0),
  flipHorizontal: z.boolean().default(false),
  flipVertical: z.boolean().default(false),
  flipX: z.boolean().optional(),
  flipY: z.boolean().optional(),
  zoom: z.number().finite().positive().optional(),
  scaleFactor: z.number().finite().positive().default(1),
  downsampleFactor: z.number().int().min(1).max(16).default(1),
  providerDownsampleScale: z.number().finite().positive().max(1).default(1),
  allowMissingFrame: z.boolean().default(false),
})

export const BundleImageSampleItemSchema = BundleItemBaseSchema.extend({
  kind: z.literal("image.sample"),
  volume: ArtifactRefSchema.optional(),
  pointsLPS: z.array(Vec3Schema).min(1).optional(),
  voxelsIjk: z
    .array(
      z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
    )
    .min(1)
    .optional(),
  roiIjk: MaskBboxXYZHalfOpenSchema.optional(),
})

export const BundleSegmentationOverlayItemSchema = BundleItemBaseSchema.extend({
  kind: z.literal("segmentation.overlay"),
  volume: ArtifactRefSchema.optional(),
  segmentation: ArtifactRefSchema.optional(),
  plane: ObservationPlaneSchema.default("axial"),
  sliceIndex: z.number().int().optional(),
  crop: ObservationCrop2DSchema.optional(),
  centerLPS: Vec3Schema.optional(),
  sizePx: PositiveIntSizePairSchema.optional(),
  extentMm: PositiveSizePairSchema.optional(),
  segmentIds: z.array(SafeIdSchema).min(1).optional(),
  segmentColors: z.record(SafeIdSchema, RgbColorSchema).optional(),
  opacity: z.number().finite().min(0).max(1).default(0.45),
  windowWidth: z.number().finite().positive().optional(),
  windowLevel: z.number().finite().optional(),
  rotateDeg: ObservationRotateDegSchema.default(0),
  flipHorizontal: z.boolean().default(false),
  flipVertical: z.boolean().default(false),
  flipX: z.boolean().optional(),
  flipY: z.boolean().optional(),
  zoom: z.number().finite().positive().optional(),
  scaleFactor: z.number().finite().positive().default(1),
  downsampleFactor: z.number().int().min(1).max(16).default(1),
  providerDownsampleScale: z.number().finite().positive().max(1).default(1),
  allowMissingFrame: z.boolean().default(false),
})

export const BundleSegmentationInspectItemSchema = BundleItemBaseSchema.extend({
  kind: z.literal("segmentation.inspect"),
  segmentation: ArtifactRefSchema.optional(),
  segmentIds: z.array(SafeIdSchema).min(1).optional(),
})

export const BundleSpatialVolumeItemSchema = BundleItemBaseSchema.extend({
  kind: z.literal("spatial.volume"),
  segmentation: ArtifactRefSchema.optional(),
  segmentIds: z.array(SafeIdSchema).min(1).optional(),
})

export const BundleHistoryDiffItemSchema = BundleItemBaseSchema.extend({
  kind: z.literal("history.diff"),
  from: ArtifactRefSchema.optional(),
  to: ArtifactRefSchema.optional(),
  segmentIds: z.array(SafeIdSchema).min(1).optional(),
  includePerSliceDiffs: z.boolean().default(true),
})

export const ObservationBundleItemInputSchema = z.discriminatedUnion("kind", [
  BundleImageOverviewItemSchema,
  BundleImageMontageItemSchema,
  BundleImageCropItemSchema,
  BundleImageSliceItemSchema,
  BundleImageSampleItemSchema,
  BundleSegmentationOverlayItemSchema,
  BundleSegmentationInspectItemSchema,
  BundleSpatialVolumeItemSchema,
  BundleHistoryDiffItemSchema,
])
export type ObservationBundleItemInput = z.infer<
  typeof ObservationBundleItemInputSchema
>
export type ObservationBundleItemRequest = z.input<
  typeof ObservationBundleItemInputSchema
>

export const ObservationBundleInputSchema = z
  .looseObject({
    volume: ArtifactRefSchema.describe(
      "Shared pinned volume revision ({ id, revision }) locked for every sub-item.",
    ),
    segmentation: ArtifactRefSchema.optional().describe(
      "Optional shared pinned segmentation revision ({ id, revision }) locked for every sub-item.",
    ),
    baselineSegmentation: ArtifactRefSchema.optional().describe(
      "Optional shared pinned baseline segmentation revision for history.diff or verification mode.",
    ),
    draftId: SafeIdSchema.optional().describe(
      "Optional draft identifier when building verification evidence for a candidate draft.",
    ),
    frameId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Optional expected spatial frameId validated against the pinned volume/segmentation before execution.",
      ),
    anchorLPS: Vec3Schema.optional().describe(
      "Optional shared 3D anchor in patient LPS mm inherited by anchor-aware items.",
    ),
    commentId: SafeIdSchema.optional().describe(
      "Optional spatial comment ID resolved once up front to shared anchorLPS and authorized segment scope.",
    ),
    roiIjk: MaskBboxXYZHalfOpenSchema.optional().describe(
      "Optional authorized edit ROI [x0,x1,y0,y1,z0,z1] checked by verification boundaryCheck.",
    ),
    mode: ObservationBundleModeSchema.default("observation").describe(
      'Execution mode: "observation" (default) or "verification" (generates 4-pillar verificationEvidence).',
    ),
    verificationPillars: z
      .array(VerificationPillarNameSchema)
      .min(1)
      .max(4)
      .optional()
      .describe(
        "Optional subset of verification pillars to evaluate in verification mode (defaults to all 4).",
      ),
    windowWidth: z.number().finite().positive().optional(),
    windowLevel: z.number().finite().optional(),
    bundleBudget: ObservationBundleBudgetSchema.optional().describe(
      "Optional composite budget caps (maxFrames, maxPixels, maxBytes, maxElapsedMs).",
    ),
    fillInForBundleId: SafeIdSchema.optional().describe(
      "Optional previous partial bundleId to merge filled-in verification or observation items against.",
    ),
    runId: SafeIdSchema.optional().describe(
      "Optional active Research Run ID for per-run observation ledger & budget accounting.",
    ),
    parentStepId: SafeIdSchema.nullable().optional(),
    stepId: SafeIdSchema.optional(),
    items: z
      .array(ObservationBundleItemInputSchema)
      .max(64)
      .optional()
      .describe(
        "Ordered read-only observation/stat/diff items to execute on the shared pinned snapshot.",
      ),
  })
  .superRefine((input, ctx) => {
    if (input.mode === "observation") {
      if (!input.items || input.items.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["items"],
          message:
            'Field "items" must contain at least 1 read-only observation item when mode="observation".',
        })
      }
    }
    if (input.mode === "verification") {
      if (!input.segmentation) {
        ctx.addIssue({
          code: "custom",
          path: ["segmentation"],
          message:
            'Field "segmentation" (candidate revision) is required when mode="verification".',
        })
      }
      if (!input.baselineSegmentation && !input.draftId) {
        ctx.addIssue({
          code: "custom",
          path: ["baselineSegmentation"],
          message:
            'Specify "baselineSegmentation" or "draftId" when mode="verification".',
        })
      }
    }
    if (input.items) {
      const seen = new Set<string>()
      for (let i = 0; i < input.items.length; i += 1) {
        const item = input.items[i]
        if (seen.has(item.itemId)) {
          ctx.addIssue({
            code: "custom",
            path: ["items", i, "itemId"],
            message: `Duplicate itemId "${item.itemId}" in observation.bundle items.`,
          })
        }
        seen.add(item.itemId)
      }
    }
  })
export type ObservationBundleInput = z.infer<
  typeof ObservationBundleInputSchema
>

// --- Composite Bundle Output Contracts ---

export const ObservationBundlePinnedSnapshotSchema = z.looseObject({
  volume: ArtifactRefSchema,
  volumeContentSha256: Sha256HexSchema,
  segmentation: ArtifactRefSchema.optional(),
  segmentationContentSha256: Sha256HexSchema.optional(),
  baselineSegmentation: ArtifactRefSchema.optional(),
  baselineSegmentationContentSha256: Sha256HexSchema.optional(),
  frameId: z.string().min(1),
  draftId: SafeIdSchema.optional(),
  anchorLPS: Vec3Schema.optional(),
  commentId: SafeIdSchema.optional(),
})
export type ObservationBundlePinnedSnapshot = z.infer<
  typeof ObservationBundlePinnedSnapshotSchema
>

export const ObservationBundleItemErrorSchema = z.looseObject({
  code: z.string().min(1),
  message: SafePublicStringSchema,
  retryable: z.boolean(),
  reason: SafePublicStringSchema.optional(),
  details: z.record(z.string(), z.unknown()).optional(),
})
export type ObservationBundleItemError = z.infer<
  typeof ObservationBundleItemErrorSchema
>

export const ObservationBundleItemResultSchema = z.looseObject({
  index: z.number().int().nonnegative(),
  itemId: SafeIdSchema,
  stepId: SafeIdSchema,
  operationId: ObservationBundleItemKindSchema,
  operationVersion: z.string().min(1),
  status: ObservationBundleItemStatusSchema,
  elapsedMs: z.number().int().nonnegative(),
  framesDelivered: z.number().int().nonnegative(),
  pixelsRequested: z.number().int().nonnegative(),
  pixelsDelivered: z.number().int().nonnegative(),
  bytesDelivered: z.number().int().nonnegative(),
  deduplicated: z.boolean(),
  deduplicatedFromItemId: SafeIdSchema.nullable(),
  inputDigestSha256: Sha256HexSchema,
  assetRefs: z.array(AssetRefSchema),
  result: z.record(z.string(), z.unknown()).optional(),
  error: ObservationBundleItemErrorSchema.optional(),
})
export type ObservationBundleItemResult = z.infer<
  typeof ObservationBundleItemResultSchema
>

export const ObservationBundleMissingItemSchema = z.looseObject({
  index: z.number().int().nonnegative(),
  itemId: SafeIdSchema,
  operationId: ObservationBundleItemKindSchema,
  status: z.enum(["failed", "skipped_budget", "unauthorized"]),
  code: z.string().min(1),
  message: SafePublicStringSchema,
  retryable: z.boolean(),
  retryReason: SafePublicStringSchema,
})
export type ObservationBundleMissingItem = z.infer<
  typeof ObservationBundleMissingItemSchema
>

export const ObservationBundleFillInSpecSchema = z.looseObject({
  operationId: z.literal("observation.bundle"),
  fillInForBundleId: SafeIdSchema,
  volume: ArtifactRefSchema,
  segmentation: ArtifactRefSchema.optional(),
  baselineSegmentation: ArtifactRefSchema.optional(),
  draftId: SafeIdSchema.optional(),
  frameId: z.string().min(1),
  anchorLPS: Vec3Schema.optional(),
  commentId: SafeIdSchema.optional(),
  roiIjk: MaskBboxXYZHalfOpenSchema.optional(),
  mode: ObservationBundleModeSchema,
  verificationPillars: z.array(VerificationPillarNameSchema).optional(),
  windowWidth: z.number().finite().positive().optional(),
  windowLevel: z.number().finite().optional(),
  runId: SafeIdSchema.optional(),
  items: z.array(ObservationBundleItemInputSchema),
})
export type ObservationBundleFillInSpec = z.infer<
  typeof ObservationBundleFillInSpecSchema
>

export const ObservationBundleMetricsSchema = z.looseObject({
  totalItems: z.number().int().nonnegative(),
  succeededItems: z.number().int().nonnegative(),
  failedItems: z.number().int().nonnegative(),
  skippedBudgetItems: z.number().int().nonnegative(),
  unauthorizedItems: z.number().int().nonnegative(),
  deduplicatedItems: z.number().int().nonnegative(),
  workerCallsExecuted: z.number().int().nonnegative(),
  framesRequested: z.number().int().nonnegative(),
  framesDelivered: z.number().int().nonnegative(),
  pixelsRequested: z.number().int().nonnegative(),
  pixelsDelivered: z.number().int().nonnegative(),
  deduplicatedPixelsSaved: z.number().int().nonnegative(),
  bytesDelivered: z.number().int().nonnegative(),
  firstEvidenceElapsedMs: z.number().int().nonnegative().nullable(),
  totalElapsedMs: z.number().int().nonnegative(),
  segmentsBreakdown: z.looseObject({
    observationMs: z.number().int().nonnegative(),
    computeMs: z.number().int().nonnegative(),
    humanWaitMs: z.literal(0),
  }),
})
export type ObservationBundleMetrics = z.infer<
  typeof ObservationBundleMetricsSchema
>

export const ObservationBundleOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  bundleId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  mode: ObservationBundleModeSchema,
  status: ObservationBundleStatusSchema,
  readOnly: z.literal(true),
  pinnedSnapshot: ObservationBundlePinnedSnapshotSchema,
  items: z.array(ObservationBundleItemResultSchema),
  missingItems: z.array(ObservationBundleMissingItemSchema),
  fillInSpec: ObservationBundleFillInSpecSchema.nullable(),
  metrics: ObservationBundleMetricsSchema,
  verificationEvidence: VerificationEvidenceBundleSchema.optional(),
  runAccounting: ObservationRunAccountingSchema.optional(),
  observationViewState: z.looseObject({
    independent: z.literal(true),
    ownerRunId: SafeIdSchema.nullable(),
    userViewportMutated: z.literal(false),
  }),
})
export type ObservationBundleOutput = z.infer<
  typeof ObservationBundleOutputSchema
>

// --- Pure Verification Completeness & Freshness Evaluator ---

export type VerificationGateEvaluation =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly code:
        | "VERIFICATION_EVIDENCE_INCOMPLETE"
        | "VERIFICATION_EVIDENCE_STALE"
      readonly reason: string
      readonly message: string
      readonly missingVerificationItems: VerificationPillarName[]
      readonly failedVerificationItems: VerificationPillarName[]
      readonly actionRequired: "complete_verification" | "rebuild_verification"
    }

export function evaluateVerificationEvidenceGate(params: {
  readonly evidence: VerificationEvidenceBundle
  readonly expectedCandidate: { readonly id: string; readonly revision: number }
  readonly expectedBaseline: { readonly id: string; readonly revision: number }
  readonly actualCandidateContentHash: string
  readonly actualCandidateLogicalDigestSha256: string
  readonly expectedFrameId: string
  readonly expectedDraftId?: string
}): VerificationGateEvaluation {
  const {
    evidence,
    expectedCandidate,
    expectedBaseline,
    actualCandidateContentHash,
    actualCandidateLogicalDigestSha256,
    expectedFrameId,
    expectedDraftId,
  } = params

  // 0. Cross-draft binding check (B2: prevent cross-draft verificationId/draftId hijack)
  if (
    expectedDraftId !== undefined &&
    evidence.draftId !== undefined &&
    evidence.draftId !== expectedDraftId
  ) {
    return {
      ok: false,
      code: "VERIFICATION_EVIDENCE_STALE",
      reason: "DRAFT_MISMATCH",
      message: `Verification evidence "${evidence.verificationId}" is bound to draft "${evidence.draftId}", not target draft "${expectedDraftId}". Rebuild verification evidence on draft "${expectedDraftId}" before submitting.`,
      missingVerificationItems: [],
      failedVerificationItems: [],
      actionRequired: "rebuild_verification",
    }
  }

  // 1. Version-changed & digest staleness checks (409 VERIFICATION_EVIDENCE_STALE)
  if (
    evidence.candidate.id !== expectedCandidate.id ||
    evidence.candidate.revision !== expectedCandidate.revision
  ) {
    return {
      ok: false,
      code: "VERIFICATION_EVIDENCE_STALE",
      reason: "CANDIDATE_REVISION_CHANGED",
      message: `Verification evidence "${evidence.verificationId}" was computed for candidate ${evidence.candidate.id}@${evidence.candidate.revision}, but current candidate is ${expectedCandidate.id}@${expectedCandidate.revision}. Rebuild verification evidence on the current candidate revision before submitting.`,
      missingVerificationItems: [],
      failedVerificationItems: [],
      actionRequired: "rebuild_verification",
    }
  }

  if (
    evidence.baseline.id !== expectedBaseline.id ||
    evidence.baseline.revision !== expectedBaseline.revision
  ) {
    return {
      ok: false,
      code: "VERIFICATION_EVIDENCE_STALE",
      reason: "BASELINE_REVISION_CHANGED",
      message: `Verification evidence "${evidence.verificationId}" was computed against baseline ${evidence.baseline.id}@${evidence.baseline.revision}, but comparison baseline is ${expectedBaseline.id}@${expectedBaseline.revision}. Rebuild verification evidence before submitting.`,
      missingVerificationItems: [],
      failedVerificationItems: [],
      actionRequired: "rebuild_verification",
    }
  }

  if (
    evidence.candidateContentHash.toLowerCase() !==
      actualCandidateContentHash.toLowerCase() ||
    (evidence.candidateDigestSha256.toLowerCase() !==
      actualCandidateLogicalDigestSha256.toLowerCase() &&
      evidence.candidateDigestSha256.toLowerCase() !==
        actualCandidateContentHash.toLowerCase())
  ) {
    return {
      ok: false,
      code: "VERIFICATION_EVIDENCE_STALE",
      reason: "CANDIDATE_DIGEST_MISMATCH",
      message: `Verification evidence "${evidence.verificationId}" digest does not match candidate ${expectedCandidate.id}@${expectedCandidate.revision}. Rebuild verification evidence on the current revision.`,
      missingVerificationItems: [],
      failedVerificationItems: [],
      actionRequired: "rebuild_verification",
    }
  }

  // 2. Mandatory 4-pillar completeness & pass checks (422 VERIFICATION_EVIDENCE_INCOMPLETE)
  const missing: VerificationPillarName[] = []
  const failed: VerificationPillarName[] = []

  const cs = evidence.pillars.changeScope
  if (!cs || cs.status === "missing") {
    missing.push("changeScope")
  } else if (
    cs.status !== "ok" ||
    cs.addedVoxels === undefined ||
    cs.removedVoxels === undefined
  ) {
    failed.push("changeScope")
  }

  const sm = evidence.pillars.spatialMapping
  if (!sm || sm.status === "missing") {
    missing.push("spatialMapping")
  } else if (
    sm.status !== "ok" ||
    sm.regularGridMatch !== true ||
    sm.frameId !== expectedFrameId
  ) {
    failed.push("spatialMapping")
  }

  const ig = evidence.pillars.integrity
  if (!ig || ig.status === "missing") {
    missing.push("integrity")
  } else if (
    ig.status !== "ok" ||
    ig.assetsVerified !== true ||
    ig.baselineAncestryVerified !== true ||
    (ig.candidateContentHash !== undefined &&
      ig.candidateContentHash.toLowerCase() !==
        actualCandidateContentHash.toLowerCase())
  ) {
    failed.push("integrity")
  }

  const bc = evidence.pillars.boundaryCheck
  if (!bc || bc.status === "missing") {
    missing.push("boundaryCheck")
  } else if (
    bc.status !== "ok" ||
    (bc.outOfRoiVoxelCount ?? 1) !== 0 ||
    (bc.outOfGridBoundsCount ?? 1) !== 0 ||
    (bc.unauthorizedSegmentCount ?? 1) !== 0
  ) {
    failed.push("boundaryCheck")
  }

  if (missing.length > 0 || failed.length > 0) {
    const allIncomplete = [...missing, ...failed]
    return {
      ok: false,
      code: "VERIFICATION_EVIDENCE_INCOMPLETE",
      reason:
        missing.length > 0
          ? "MISSING_VERIFICATION_PILLARS"
          : "FAILED_VERIFICATION_PILLARS",
      message: `Review submission blocked: verification evidence "${evidence.verificationId}" is incomplete or failed for pillar(s): ${allIncomplete.join(", ")}. Complete verification before submitting.`,
      missingVerificationItems: missing,
      failedVerificationItems: failed,
      actionRequired: "complete_verification",
    }
  }

  return { ok: true }
}
