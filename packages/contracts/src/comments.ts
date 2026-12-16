import { z } from "zod"
import {
  AnnotationPlaneSchema,
  RoiPolygonConstraintSchema,
  Vec2Schema,
} from "./annotation.js"
import { Sha256HexSchema } from "./dicom-decode.js"
import {
  MaskBboxXYZHalfOpenSchema,
  SafePublicStringSchema,
} from "./mask-checkpoint.js"
import {
  ObservationPlaneSchema,
  ObservationSamplingScaleSchema,
  ObservationSourceKindSchema,
  ObservationTransformsAppliedSchema,
} from "./obs.js"
import { ArtifactRefSchema, SCHEMA_VERSION, Vec3Schema } from "./spatial.js"
import {
  OperationReceiptSchema,
  SafeIdSchema,
  SafePublicTextSchema,
} from "./store.js"

// --- Geometric Validation Constants (MS-36 / CMT-01.a, Plan §10.3, D09) ---

export const COMMENT_COPLANARITY_TOLERANCE_MM = 1e-3 as const
export const COMMENT_NORMAL_UNIT_TOLERANCE = 1e-3 as const
export const COMMENT_MIN_POLYGON_AREA_MM2 = 1e-6 as const
export const COMMENT_MAX_POLYGON_VERTICES = 4096 as const
export const COMMENT_PIXEL_LPS_PARITY_TOLERANCE_MM = 1e-2 as const
export const COMMENT_MATCHED_VOXELS_PREVIEW_LIMIT = 64 as const

// --- Enums ---

export const CommentIntentSchema = z.enum(["note", "ask", "edit"])
export type CommentIntent = z.infer<typeof CommentIntentSchema>

export const CommentDispatchIntentSchema = z.enum(["ask", "edit"])
export type CommentDispatchIntent = z.infer<typeof CommentDispatchIntentSchema>

export const CommentStatusSchema = z.enum(["open", "resolved"])
export type CommentStatus = z.infer<typeof CommentStatusSchema>

export const CommentGrantStatusSchema = z.enum([
  "active",
  "revoked",
  "completed",
])
export type CommentGrantStatus = z.infer<typeof CommentGrantStatusSchema>

export const CommentDeliveryStatusSchema = z.enum([
  "pending",
  "claimed",
  "replied",
  "cancelled",
])
export type CommentDeliveryStatus = z.infer<typeof CommentDeliveryStatusSchema>

export const CommentDeliveryReassignOutcomeSchema = z.enum([
  "reassigned",
  "already_claimed",
  "already_replied",
])
export type CommentDeliveryReassignOutcome = z.infer<
  typeof CommentDeliveryReassignOutcomeSchema
>

export const CommentEvidenceRefSchema = z.discriminatedUnion("kind", [
  z.looseObject({
    kind: z.literal("observation"),
    observationId: SafeIdSchema,
    imageAssetId: SafeIdSchema.optional(),
    label: SafePublicStringSchema.optional(),
  }),
  z.looseObject({
    kind: z.literal("artifact"),
    artifact: ArtifactRefSchema,
    label: SafePublicStringSchema.optional(),
  }),
  z.looseObject({
    kind: z.literal("measurement"),
    artifact: ArtifactRefSchema,
    label: SafePublicStringSchema.optional(),
  }),
  z.looseObject({
    kind: z.literal("asset"),
    assetId: SafeIdSchema,
    label: SafePublicStringSchema.optional(),
  }),
])
export type CommentEvidenceRef = z.infer<typeof CommentEvidenceRefSchema>

export const VoxelIndex3DSchema = z.tuple([
  z.number().int(),
  z.number().int(),
  z.number().int(),
])
export type VoxelIndex3D = z.infer<typeof VoxelIndex3DSchema>

export const PhysicalBoundsLPSSchema = z
  .looseObject({
    minLPS: Vec3Schema,
    maxLPS: Vec3Schema,
  })
  .superRefine((bounds, ctx) => {
    for (let i = 0; i < 3; i += 1) {
      if (bounds.maxLPS[i] < bounds.minLPS[i]) {
        ctx.addIssue({
          code: "custom",
          message: `roiBoundsLPS.maxLPS[${i}] must be >= minLPS[${i}].`,
        })
      }
    }
  })
export type PhysicalBoundsLPS = z.infer<typeof PhysicalBoundsLPSSchema>

// --- Observation Provenance Reference (Pixel -> LPS Transform Provenance) ---

export const CommentObservationRefSchema = z.looseObject({
  observationId: SafeIdSchema.optional(),
  imageAssetId: SafeIdSchema.optional(),
  plane: ObservationPlaneSchema,
  sliceIndex: z.number().int(),
  widthPx: z.number().int().min(1),
  heightPx: z.number().int().min(1),
  pixelConvention: z
    .literal("zero-based pixel center")
    .default("zero-based pixel center"),
  originLPS: Vec3Schema,
  stepULPS: Vec3Schema,
  stepVLPS: Vec3Schema,
  frameId: z.string().min(1),
  transformsApplied: ObservationTransformsAppliedSchema.optional(),
  sourceViewportRevision: z.number().int().nonnegative().optional(),
  windowWidth: z.number().finite().positive().optional(),
  windowLevel: z.number().finite().optional(),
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
})
export type CommentObservationRef = z.infer<typeof CommentObservationRefSchema>

// --- Spatial Anchor Input (Point or Coplanar Slice Polygon, LPS or Pixel-Center) ---

export const SpatialPointAnchorInputSchema = z
  .looseObject({
    kind: z.literal("point"),
    pointLPS: Vec3Schema.optional().describe(
      "Physical anchor point in patient LPS mm.",
    ),
    pointPixel: Vec2Schema.optional().describe(
      "Zero-based pixel center [u, v] on the bound observation; back-projected via pixelToWorldLPS.",
    ),
  })
  .superRefine((val, ctx) => {
    if (val.pointLPS === undefined && val.pointPixel === undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'Point anchor requires "pointLPS" or "pointPixel".',
      })
    }
  })

export const SpatialSliceRoiAnchorInputSchema = z
  .looseObject({
    kind: z.literal("sliceROI"),
    planeOriginLPS: Vec3Schema.optional().describe(
      "Explicit reference point on the slice plane in patient LPS mm (defaults to polygonLPS[0] or observation.originLPS).",
    ),
    normalLPS: Vec3Schema.optional().describe(
      "Unit plane normal vector in patient LPS coordinates (required when polygonLPS is given without observation).",
    ),
    polygonLPS: z
      .array(Vec3Schema)
      .max(COMMENT_MAX_POLYGON_VERTICES)
      .optional()
      .describe(
        "Ordered coplanar closed polygon vertices in patient LPS mm (minimum 3 non-collinear vertices).",
      ),
    polygonPixel: z
      .array(Vec2Schema)
      .max(COMMENT_MAX_POLYGON_VERTICES)
      .optional()
      .describe(
        "Ordered 2D zero-based pixel-center polygon vertices [u, v] on the bound observation.",
      ),
  })
  .superRefine((val, ctx) => {
    const hasLps = val.polygonLPS !== undefined
    const hasPx = val.polygonPixel !== undefined
    if (!hasLps && !hasPx) {
      ctx.addIssue({
        code: "custom",
        message: 'sliceROI anchor requires "polygonLPS" or "polygonPixel".',
      })
    }
  })

export const SpatialAnchorInputSchema = z.discriminatedUnion("kind", [
  SpatialPointAnchorInputSchema,
  SpatialSliceRoiAnchorInputSchema,
])
export type SpatialAnchorInput = z.infer<typeof SpatialAnchorInputSchema>

// --- Canonical Persisted Spatial Anchor ---

export const SpatialPointAnchorSchema = z.looseObject({
  kind: z.literal("point"),
  pointLPS: Vec3Schema,
  voxelIjk: VoxelIndex3DSchema,
  continuousVoxelIjk: Vec3Schema,
  matchedVoxelCount: z.literal(1),
  voxelSetSha256: Sha256HexSchema,
})
export type SpatialPointAnchor = z.infer<typeof SpatialPointAnchorSchema>

export const SpatialSliceRoiAnchorSchema = z.looseObject({
  kind: z.literal("sliceROI"),
  planeOriginLPS: Vec3Schema,
  normalLPS: Vec3Schema,
  polygonLPS: z.array(Vec3Schema).min(3).max(COMMENT_MAX_POLYGON_VERTICES),
  areaMm2: z.number().finite().positive(),
  perimeterMm: z.number().finite().positive(),
  plane: ObservationPlaneSchema.optional(),
  sliceIndex: z.number().int().nonnegative().optional(),
  bboxIjk: MaskBboxXYZHalfOpenSchema,
  matchedVoxelCount: z.number().int().nonnegative(),
  matchedVoxelsPreview: z.array(VoxelIndex3DSchema),
  voxelSetSha256: Sha256HexSchema,
})
export type SpatialSliceRoiAnchor = z.infer<typeof SpatialSliceRoiAnchorSchema>

export const SpatialAnchorSchema = z.discriminatedUnion("kind", [
  SpatialPointAnchorSchema,
  SpatialSliceRoiAnchorSchema,
])
export type SpatialAnchor = z.infer<typeof SpatialAnchorSchema>

// --- Polygon ROI Constraint (Enforced Per-Voxel in Worker for Edit Grants) ---

export const CommentRoiPolygonConstraintSchema = RoiPolygonConstraintSchema
export type CommentRoiPolygonConstraint = z.infer<
  typeof CommentRoiPolygonConstraintSchema
>

export const CommentEditRoiInputSchema = z
  .looseObject({
    roiIjk: MaskBboxXYZHalfOpenSchema.optional().describe(
      "Explicit half-open 3D voxel bounding box [x0, x1, y0, y1, z0, z1] within volume bounds.",
    ),
    roiBoundsLPS: PhysicalBoundsLPSSchema.optional().describe(
      "Physical LPS bounding box { minLPS, maxLPS } mapped to exact half-open voxel bounds.",
    ),
    roiSlicePolygon: z
      .looseObject({
        plane: AnnotationPlaneSchema,
        sliceIndex: z.number().int().nonnegative(),
        sliceRange: z
          .tuple([z.number().int().nonnegative(), z.number().int().min(1)])
          .optional(),
        planeOriginLPS: Vec3Schema.optional(),
        normalLPS: Vec3Schema,
        polygonLPS: z.array(Vec3Schema).max(COMMENT_MAX_POLYGON_VERTICES),
      })
      .optional()
      .describe(
        "Explicit coplanar slice polygon ROI enforced per-voxel alongside its enclosing roiIjk.",
      ),
    useAnchorRoi: z
      .boolean()
      .optional()
      .describe(
        "Derive edit ROI directly from the comment's sliceROI polygon anchor (or point anchor + roiMarginMm).",
      ),
    roiMarginMm: z
      .number()
      .finite()
      .positive()
      .max(250)
      .optional()
      .describe(
        "Physical margin in mm around a point anchor (or expanding anchor bbox) when deriving edit ROI.",
      ),
  })
  .superRefine((roi, ctx) => {
    const hasExplicit =
      roi.roiIjk !== undefined ||
      roi.roiBoundsLPS !== undefined ||
      roi.roiSlicePolygon !== undefined ||
      roi.useAnchorRoi === true ||
      roi.roiMarginMm !== undefined
    if (!hasExplicit) {
      ctx.addIssue({
        code: "custom",
        message:
          'Edit ROI must specify at least one of "roiIjk", "roiBoundsLPS", "roiSlicePolygon", "useAnchorRoi", or "roiMarginMm".',
      })
    }
  })
export type CommentEditRoiInput = z.infer<typeof CommentEditRoiInputSchema>

// --- Persisted Comment, Grant, Reply & Side-Effect Records ---

export const CommentSideEffectSummarySchema = z.looseObject({
  dispatchCount: z.number().int().nonnegative(),
  activeGrantCount: z.number().int().nonnegative(),
  modelCallCount: z.number().int().nonnegative(),
  maskWriteCount: z.number().int().nonnegative(),
  replyCount: z.number().int().nonnegative(),
})
export type CommentSideEffectSummary = z.infer<
  typeof CommentSideEffectSummarySchema
>

export const CommentGrantRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  grantId: SafeIdSchema,
  deliveryId: SafeIdSchema,
  commentId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  intent: CommentDispatchIntentSchema,
  status: CommentGrantStatusSchema,
  deliveryStatus: CommentDeliveryStatusSchema,
  targetSessionId: SafeIdSchema.nullable(),
  claimedBySessionId: SafeIdSchema.nullable().default(null),
  claimedByActorId: SafeIdSchema.nullable().default(null),
  claimedAt: z.iso.datetime().nullable().default(null),
  claimOperationId: SafeIdSchema.nullable().default(null),
  repliedAt: z.iso.datetime().nullable().default(null),
  replyId: SafeIdSchema.nullable().default(null),
  linkedReviewId: SafeIdSchema.nullable().default(null),
  linkedEvidenceRefs: z.array(CommentEvidenceRefSchema).default([]),
  reassignedCount: z.number().int().nonnegative().default(0),
  reassignedAt: z.iso.datetime().nullable().default(null),
  reassignedBy: SafeIdSchema.nullable().default(null),
  previousSessionIds: z.array(SafeIdSchema).default([]),
  cancelledAt: z.iso.datetime().nullable().default(null),
  cancelledBy: SafeIdSchema.nullable().default(null),
  cancelReason: SafePublicStringSchema.nullable().default(null),
  grantedBy: SafeIdSchema,
  target: ArtifactRefSchema.nullable(),
  baseApprovedAtGrant: ArtifactRefSchema.nullable(),
  allowedSegments: z.array(SafeIdSchema),
  roiIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  roiBoundsLPS: PhysicalBoundsLPSSchema.nullable(),
  roiPolygon: CommentRoiPolygonConstraintSchema.nullable(),
  allowedOperations: z.array(z.string().min(1)),
  allowMaskWrite: z.boolean(),
  allowDraftCreate: z.boolean(),
  allowSubmitReview: z.boolean(),
  allowReviewVerdict: z.literal(false),
  note: SafePublicStringSchema.optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})
export type CommentGrantRecord = z.infer<typeof CommentGrantRecordSchema>

export const CommentDeliveryRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  deliveryId: SafeIdSchema,
  grantId: SafeIdSchema,
  commentId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  intent: CommentDispatchIntentSchema,
  grantStatus: CommentGrantStatusSchema,
  deliveryStatus: CommentDeliveryStatusSchema,
  targetSessionId: SafeIdSchema.nullable(),
  claimedBySessionId: SafeIdSchema.nullable(),
  claimedByActorId: SafeIdSchema.nullable(),
  claimedAt: z.iso.datetime().nullable(),
  claimOperationId: SafeIdSchema.nullable(),
  repliedAt: z.iso.datetime().nullable(),
  replyId: SafeIdSchema.nullable(),
  linkedCandidate: ArtifactRefSchema.nullable(),
  linkedReviewId: SafeIdSchema.nullable(),
  linkedEvidenceRefs: z.array(CommentEvidenceRefSchema),
  noChangeConclusion: z.boolean(),
  reassignedCount: z.number().int().nonnegative(),
  reassignedAt: z.iso.datetime().nullable(),
  reassignedBy: SafeIdSchema.nullable(),
  previousSessionIds: z.array(SafeIdSchema),
  cancelledAt: z.iso.datetime().nullable(),
  cancelledBy: SafeIdSchema.nullable(),
  cancelReason: SafePublicStringSchema.nullable(),
  dispatchedBy: SafeIdSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})
export type CommentDeliveryRecord = z.infer<typeof CommentDeliveryRecordSchema>

export const CommentDeliveryProgressSchema = z.looseObject({
  deliveryStatus: CommentDeliveryStatusSchema,
  claimedBySessionId: SafeIdSchema.nullable(),
  claimedByActorId: SafeIdSchema.nullable(),
  claimedAt: z.iso.datetime().nullable(),
  claimOperationId: SafeIdSchema.nullable(),
  replyId: SafeIdSchema.nullable(),
  repliedAt: z.iso.datetime().nullable(),
  linkedCandidate: ArtifactRefSchema.nullable(),
  linkedReviewId: SafeIdSchema.nullable(),
  linkedEvidenceRefs: z.array(CommentEvidenceRefSchema),
  noChangeConclusion: z.boolean(),
})
export type CommentDeliveryProgress = z.infer<
  typeof CommentDeliveryProgressSchema
>

export const CommentReplyRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  replyId: SafeIdSchema,
  commentId: SafeIdSchema,
  grantId: SafeIdSchema.nullable(),
  deliveryId: SafeIdSchema.nullable().default(null),
  sessionId: SafeIdSchema.nullable().default(null),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  authorId: SafeIdSchema,
  message: SafePublicTextSchema,
  observationIds: z.array(SafeIdSchema),
  evidenceRefs: z.array(CommentEvidenceRefSchema).default([]),
  candidate: ArtifactRefSchema.nullable(),
  reviewId: SafeIdSchema.nullable(),
  noChangeNeeded: z.boolean(),
  createdAt: z.iso.datetime(),
})
export type CommentReplyRecord = z.infer<typeof CommentReplyRecordSchema>

export const SpatialCommentRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  commentId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  volume: ArtifactRefSchema,
  target: ArtifactRefSchema.nullable(),
  segmentId: SafeIdSchema.nullable(),
  segmentIds: z.array(SafeIdSchema),
  frameId: z.string().min(1),
  anchor: SpatialAnchorSchema,
  observation: CommentObservationRefSchema.nullable(),
  message: SafePublicTextSchema,
  authorId: SafeIdSchema,
  intent: CommentIntentSchema,
  status: CommentStatusSchema,
  resolvedBy: SafeIdSchema.nullable(),
  resolvedAt: z.iso.datetime().nullable(),
  resolutionNote: SafePublicStringSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})
export type SpatialCommentRecord = z.infer<typeof SpatialCommentRecordSchema>

export const CommentTargetBaselineStatusSchema = z.looseObject({
  pinnedTarget: ArtifactRefSchema.nullable(),
  currentApprovedHead: ArtifactRefSchema.nullable(),
  latestTargetRevision: ArtifactRefSchema.nullable(),
  isTargetStale: z.boolean(),
  isBehindLatest: z.boolean(),
  staleReason: z
    .enum([
      "CURRENT",
      "APPROVED_HEAD_ADVANCED",
      "TARGET_NOT_APPROVED_HEAD",
      "NO_TARGET_SEGMENTATION",
    ])
    .describe("Live comparison between pinned comment target and current approvedHead."),
})
export type CommentTargetBaselineStatus = z.infer<
  typeof CommentTargetBaselineStatusSchema
>

// --- Operation 1: comment.create (Strictly 'note': zero dispatch, zero model calls, zero mask writes) ---

export const CommentCreateInputSchema = z.looseObject({
  commentId: SafeIdSchema.optional().describe(
    "Optional explicit comment identifier.",
  ),
  volume: ArtifactRefSchema.describe(
    "Pinned target volume artifact reference ({ id, revision }).",
  ),
  target: ArtifactRefSchema.optional().describe(
    "Optional pinned target segmentation artifact reference ({ id, revision }) on the same grid.",
  ),
  segmentId: SafeIdSchema.optional().describe(
    "Optional primary target segment identifier within the pinned segmentation.",
  ),
  segmentIds: z
    .array(SafeIdSchema)
    .min(1)
    .optional()
    .describe(
      "Optional list of target segment identifiers within the pinned segmentation.",
    ),
  frameId: z
    .string()
    .min(1)
    .describe(
      "Patient spatial frameId matching the pinned volume and observation.",
    ),
  anchor: SpatialAnchorInputSchema.describe(
    "Physical LPS point or coplanar slice polygon anchor (or pixel-center anchor with observation provenance).",
  ),
  observation: CommentObservationRefSchema.optional().describe(
    "Source slice/crop observation provenance carrying pixel-to-LPS transform metadata.",
  ),
  message: SafePublicTextSchema.refine((v) => v.trim().length > 0, {
    message: "Comment message must be a non-empty string.",
  }).describe("Human-readable spatial comment text (never expands authorization)."),
})
export type CommentCreateInput = z.infer<typeof CommentCreateInputSchema>

export const CommentCreateOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  comment: SpatialCommentRecordSchema,
  grant: z.null(),
  baselineStatus: CommentTargetBaselineStatusSchema,
  sideEffects: CommentSideEffectSummarySchema,
})
export type CommentCreateOutput = z.infer<typeof CommentCreateOutputSchema>

// --- Operation 2: comment.send (Explicit 'ask' or 'edit' scoped authorization grant) ---

export const CommentSendInputSchema = z
  .looseObject({
    commentId: SafeIdSchema.describe("Existing spatial comment identifier."),
    intent: CommentDispatchIntentSchema.describe(
      "Explicit dispatch intent: 'ask' (read/observe + reply only; mask writes strictly forbidden) or 'edit' (pinned allowedSegments + physical ROI).",
    ),
    grantId: SafeIdSchema.optional().describe(
      "Optional explicit authorization grant identifier.",
    ),
    deliveryId: SafeIdSchema.optional().describe(
      "Optional stable delivery identifier for downstream session claim/reassignment.",
    ),
    targetSessionId: SafeIdSchema.nullable()
      .optional()
      .describe(
        "Optional target recipient session identifier (omit or null to leave pending/unassigned until claimed or reassigned).",
      ),
    allowedSegments: z
      .array(SafeIdSchema)
      .min(1)
      .optional()
      .describe(
        "Required non-empty list of authorized segmentIds when intent='edit' (strictly intersected with caller permissions).",
      ),
    roi: CommentEditRoiInputSchema.optional().describe(
      "Required explicit physical ROI specification when intent='edit' (enforced per modified voxel).",
    ),
    editBase: ArtifactRefSchema.optional().describe(
      "Optional explicit target segmentation revision when re-basing an edit request onto the current approvedHead.",
    ),
    expectedApprovedHead: ArtifactRefSchema.nullable()
      .optional()
      .describe(
        "Optional explicit baseline confirmation matching live approvedHead when targeting a stale comment.",
      ),
    note: SafePublicStringSchema.optional().describe(
      "Optional dispatch note recorded alongside the authorization grant.",
    ),
  })
  .superRefine((input, ctx) => {
    if (input.intent === "ask") {
      if (input.allowedSegments !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["allowedSegments"],
          message:
            'Intent "ask" does not allow specifying writable "allowedSegments"; use intent "edit" for bounded mask writes.',
        })
      }
      if (input.roi !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["roi"],
          message:
            'Intent "ask" does not allow specifying writable "roi"; use intent "edit" for bounded mask writes.',
        })
      }
    } else if (input.intent === "edit") {
      if (!input.allowedSegments || input.allowedSegments.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["allowedSegments"],
          message:
            'Intent "edit" requires a non-empty "allowedSegments" list.',
        })
      }
      if (!input.roi) {
        ctx.addIssue({
          code: "custom",
          path: ["roi"],
          message: 'Intent "edit" requires an explicit physical "roi".',
        })
      }
    }
  })
export type CommentSendInput = z.infer<typeof CommentSendInputSchema>

export const CommentSendOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  comment: SpatialCommentRecordSchema,
  grant: CommentGrantRecordSchema,
  delivery: CommentDeliveryRecordSchema,
  baselineStatus: CommentTargetBaselineStatusSchema,
  sideEffects: CommentSideEffectSummarySchema,
})
export type CommentSendOutput = z.infer<typeof CommentSendOutputSchema>

// --- Operation 3: comment.inspect ---

export const CommentInspectInputSchema = z.looseObject({
  commentId: SafeIdSchema.describe("Identifier of the spatial comment to inspect."),
  includeReplies: z.boolean().optional().default(true),
  includeGrants: z.boolean().optional().default(true),
})
export type CommentInspectInput = z.infer<typeof CommentInspectInputSchema>

export const CommentInspectOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  comment: SpatialCommentRecordSchema,
  baselineStatus: CommentTargetBaselineStatusSchema,
  grants: z.array(CommentGrantRecordSchema),
  replies: z.array(CommentReplyRecordSchema),
  sideEffects: CommentSideEffectSummarySchema,
})
export type CommentInspectOutput = z.infer<typeof CommentInspectOutputSchema>

// --- Operation 4: comment.list ---

export const CommentListInputSchema = z.looseObject({
  volumeId: SafeIdSchema.optional().describe(
    "Optional filter by pinned volume artifactId.",
  ),
  targetId: SafeIdSchema.optional().describe(
    "Optional filter by pinned target segmentation artifactId.",
  ),
  segmentId: SafeIdSchema.optional().describe(
    "Optional filter by bound segmentId.",
  ),
  intent: CommentIntentSchema.optional().describe(
    "Optional filter by comment intent ('note', 'ask', or 'edit').",
  ),
  status: CommentStatusSchema.optional().describe(
    "Optional filter by comment status ('open' or 'resolved').",
  ),
})
export type CommentListInput = z.infer<typeof CommentListInputSchema>

export const CommentListItemSchema = z.looseObject({
  comment: SpatialCommentRecordSchema,
  baselineStatus: CommentTargetBaselineStatusSchema,
  sideEffects: CommentSideEffectSummarySchema,
})
export type CommentListItem = z.infer<typeof CommentListItemSchema>

export const CommentListOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  totalCount: z.number().int().nonnegative(),
  items: z.array(CommentListItemSchema),
})
export type CommentListOutput = z.infer<typeof CommentListOutputSchema>

// --- Operation 5: comment.relocate (Back-projection & View Re-location Verification) ---

export const CommentRelocateInputSchema = z.looseObject({
  commentId: SafeIdSchema.describe(
    "Identifier of the spatial comment to re-locate on its pinned volume/segmentation.",
  ),
  observation: CommentObservationRefSchema.optional().describe(
    "Optional target observation view (e.g. flipped, rotated, zoomed, or cropped) onto which the physical anchor is projected.",
  ),
})
export type CommentRelocateInput = z.infer<typeof CommentRelocateInputSchema>

export const CommentRelocateViewProjectionSchema = z.looseObject({
  observationId: SafeIdSchema.nullable(),
  plane: ObservationPlaneSchema,
  sliceIndex: z.number().int(),
  widthPx: z.number().int().min(1),
  heightPx: z.number().int().min(1),
  pointPixel: Vec2Schema.optional(),
  polygonPixel: z.array(Vec2Schema).optional(),
  allVerticesInBounds: z.boolean(),
  maxPlaneDistanceMm: z.number().finite().nonnegative(),
  roundTripMaxErrorMm: z.number().finite().nonnegative(),
})
export type CommentRelocateViewProjection = z.infer<
  typeof CommentRelocateViewProjectionSchema
>

export const CommentRelocateOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  commentId: SafeIdSchema,
  volume: ArtifactRefSchema,
  target: ArtifactRefSchema.nullable(),
  segmentIds: z.array(SafeIdSchema),
  frameId: z.string().min(1),
  anchor: SpatialAnchorSchema,
  recomputedVoxelSetSha256: Sha256HexSchema,
  voxelParityVerified: z.boolean(),
  baselineStatus: CommentTargetBaselineStatusSchema,
  viewProjection: CommentRelocateViewProjectionSchema.nullable(),
})
export type CommentRelocateOutput = z.infer<typeof CommentRelocateOutputSchema>

// --- Operation 6: comment.reply ---

export const CommentReplyInputSchema = z.looseObject({
  commentId: SafeIdSchema.describe("Spatial comment identifier to reply to."),
  replyId: SafeIdSchema.optional().describe("Optional explicit reply identifier."),
  commentGrantId: SafeIdSchema.optional().describe(
    "Optional active comment grant identifier authorizing this reply.",
  ),
  deliveryId: SafeIdSchema.optional().describe(
    "Optional stable delivery identifier binding this reply to a specific comment delivery.",
  ),
  sessionId: SafeIdSchema.optional().describe(
    "Optional responder session identifier verified against the delivery's claimed/target session.",
  ),
  message: SafePublicTextSchema.refine((v) => v.trim().length > 0, {
    message: "Reply message must be a non-empty string.",
  }).describe("Reply text (never expands authorization or mutates masks)."),
  observationIds: z
    .array(SafeIdSchema)
    .optional()
    .describe("Optional observationIds cited as visual evidence."),
  evidenceRefs: z
    .array(CommentEvidenceRefSchema)
    .optional()
    .describe(
      "Optional structured evidence references (observations, measurements, artifacts, or assets).",
    ),
  candidate: ArtifactRefSchema.optional().describe(
    "Optional candidate segmentation revision (forbidden under 'ask' grant).",
  ),
  reviewId: SafeIdSchema.optional().describe(
    "Optional review request identifier (forbidden under 'ask' grant).",
  ),
  linkedReviewId: SafeIdSchema.optional().describe(
    "Optional alias for reviewId binding a created review request (forbidden under 'ask' grant).",
  ),
  noChangeNeeded: z
    .boolean()
    .optional()
    .default(false)
    .describe("Indicates the responder concluded no mask modification is required."),
  noChangeConclusion: z
    .boolean()
    .optional()
    .describe(
      "Optional alias for noChangeNeeded recording an explicit no-modification conclusion.",
    ),
})
export type CommentReplyInput = z.infer<typeof CommentReplyInputSchema>

export const CommentReplyOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  commentId: SafeIdSchema,
  reply: CommentReplyRecordSchema,
  delivery: CommentDeliveryRecordSchema.nullable().optional(),
  baselineStatus: CommentTargetBaselineStatusSchema,
  sideEffects: CommentSideEffectSummarySchema,
})
export type CommentReplyOutput = z.infer<typeof CommentReplyOutputSchema>

// --- Operation 7: comment.resolve ---

export const CommentResolveInputSchema = z.looseObject({
  commentId: SafeIdSchema.describe("Spatial comment identifier to resolve or reopen."),
  status: CommentStatusSchema.optional()
    .default("resolved")
    .describe("Target comment status: 'resolved' or 'open'."),
  resolutionNote: SafePublicStringSchema.optional().describe(
    "Optional human-readable resolution note.",
  ),
})
export type CommentResolveInput = z.infer<typeof CommentResolveInputSchema>

export const CommentResolveOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  comment: SpatialCommentRecordSchema,
  baselineStatus: CommentTargetBaselineStatusSchema,
  sideEffects: CommentSideEffectSummarySchema,
})
export type CommentResolveOutput = z.infer<typeof CommentResolveOutputSchema>

// --- Operation 8: comment.claimDelivery (MS-37 / CMT-01.b — Atomic single-claim concurrency) ---

export const CommentClaimDeliveryInputSchema = z.looseObject({
  deliveryId: SafeIdSchema.describe(
    "Stable comment delivery identifier created by comment.send.",
  ),
  sessionId: SafeIdSchema.describe(
    "Session identifier claiming this delivery (verified against targetSessionId when pinned).",
  ),
})
export type CommentClaimDeliveryInput = z.infer<
  typeof CommentClaimDeliveryInputSchema
>

export const CommentClaimDeliveryOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  delivery: CommentDeliveryRecordSchema,
  grant: CommentGrantRecordSchema,
  comment: SpatialCommentRecordSchema,
  baselineStatus: CommentTargetBaselineStatusSchema,
  alreadyClaimedBySelf: z.boolean(),
  claimReceiptOperationId: SafeIdSchema,
})
export type CommentClaimDeliveryOutput = z.infer<
  typeof CommentClaimDeliveryOutputSchema
>

// --- Operation 9: comment.reassignDelivery (MS-37 — Atomic reassignment of pending deliveries) ---

export const CommentReassignDeliveryInputSchema = z.looseObject({
  deliveryId: SafeIdSchema.describe(
    "Stable comment delivery identifier to reassign.",
  ),
  targetSessionId: SafeIdSchema.nullable().describe(
    "New target recipient session identifier (or null to release back to unassigned pending state).",
  ),
  expectedTargetSessionId: SafeIdSchema.nullable()
    .optional()
    .describe(
      "Optional CAS expectation for the previous targetSessionId before reassignment.",
    ),
  reason: SafePublicStringSchema.optional().describe(
    "Optional human-readable reason for reassigning the delivery (e.g. previous session disconnected).",
  ),
})
export type CommentReassignDeliveryInput = z.infer<
  typeof CommentReassignDeliveryInputSchema
>

export const CommentReassignDeliveryOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  reassigned: z.boolean(),
  outcome: CommentDeliveryReassignOutcomeSchema,
  previousTargetSessionId: SafeIdSchema.nullable(),
  delivery: CommentDeliveryRecordSchema,
  existingProgress: CommentDeliveryProgressSchema.nullable(),
  grant: CommentGrantRecordSchema,
  comment: SpatialCommentRecordSchema,
  baselineStatus: CommentTargetBaselineStatusSchema,
})
export type CommentReassignDeliveryOutput = z.infer<
  typeof CommentReassignDeliveryOutputSchema
>

// --- Operation 10: comment.inspectDelivery (MS-37 — Inspect delivery receipt & lifecycle) ---

export const CommentInspectDeliveryInputSchema = z.looseObject({
  deliveryId: SafeIdSchema.describe("Stable comment delivery identifier."),
  includeComment: z.boolean().optional().default(true),
  includeReplies: z.boolean().optional().default(true),
})
export type CommentInspectDeliveryInput = z.infer<
  typeof CommentInspectDeliveryInputSchema
>

export const CommentInspectDeliveryOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  delivery: CommentDeliveryRecordSchema,
  grant: CommentGrantRecordSchema,
  comment: SpatialCommentRecordSchema.nullable(),
  replies: z.array(CommentReplyRecordSchema),
  baselineStatus: CommentTargetBaselineStatusSchema,
  claimReceipt: OperationReceiptSchema.nullable(),
})
export type CommentInspectDeliveryOutput = z.infer<
  typeof CommentInspectDeliveryOutputSchema
>

// --- Operation 11: comment.listDeliveries (MS-37 — List & filter deliveries in project) ---

export const CommentListDeliveriesInputSchema = z.looseObject({
  commentId: SafeIdSchema.optional().describe(
    "Optional filter by spatial comment identifier.",
  ),
  deliveryStatus: CommentDeliveryStatusSchema.optional().describe(
    "Optional filter by delivery lifecycle status ('pending', 'claimed', 'replied', or 'cancelled').",
  ),
  targetSessionId: SafeIdSchema.optional().describe(
    "Optional filter by assigned target session identifier.",
  ),
  claimedBySessionId: SafeIdSchema.optional().describe(
    "Optional filter by claiming session identifier.",
  ),
  unassignedOnly: z
    .boolean()
    .optional()
    .describe(
      "When true, return only deliveries with no assigned targetSessionId (null).",
    ),
  intent: CommentDispatchIntentSchema.optional().describe(
    "Optional filter by dispatch intent ('ask' or 'edit').",
  ),
})
export type CommentListDeliveriesInput = z.infer<
  typeof CommentListDeliveriesInputSchema
>

export const CommentDeliveryListItemSchema = z.looseObject({
  delivery: CommentDeliveryRecordSchema,
  grant: CommentGrantRecordSchema,
  baselineStatus: CommentTargetBaselineStatusSchema,
})
export type CommentDeliveryListItem = z.infer<
  typeof CommentDeliveryListItemSchema
>

export const CommentListDeliveriesOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  totalCount: z.number().int().nonnegative(),
  items: z.array(CommentDeliveryListItemSchema),
})
export type CommentListDeliveriesOutput = z.infer<
  typeof CommentListDeliveriesOutputSchema
>

// --- Operation 12: comment.cancelDelivery (MS-37 — Cancel pending/claimed delivery & revoke grant) ---

export const CommentCancelDeliveryInputSchema = z.looseObject({
  deliveryId: SafeIdSchema.describe(
    "Stable comment delivery identifier to cancel.",
  ),
  reason: SafePublicStringSchema.optional().describe(
    "Optional human-readable cancellation reason.",
  ),
})
export type CommentCancelDeliveryInput = z.infer<
  typeof CommentCancelDeliveryInputSchema
>

export const CommentCancelDeliveryOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  previousDeliveryStatus: CommentDeliveryStatusSchema,
  delivery: CommentDeliveryRecordSchema,
  grant: CommentGrantRecordSchema,
  comment: SpatialCommentRecordSchema,
  baselineStatus: CommentTargetBaselineStatusSchema,
})
export type CommentCancelDeliveryOutput = z.infer<
  typeof CommentCancelDeliveryOutputSchema
>
