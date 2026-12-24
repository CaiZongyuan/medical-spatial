import { z } from "zod"
import { Sha256HexSchema } from "./dicom-decode.js"
import { NiftiDisplayWindowSchema } from "./io-nifti.js"
import { MaskBboxXYZHalfOpenSchema, MaskCheckpointManifestSchema } from "./mask-checkpoint.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  Vec3Schema,
  type Vec3,
} from "./spatial.js"
import { SafeIdSchema } from "./store.js"

// --- Headless Observation Budget Defaults (enforced pre-allocation -> LIMIT_EXCEEDED) ---

export const DEFAULT_MAX_OBSERVATION_PIXELS = 4_194_304 as const // 2048 x 2048
export const DEFAULT_MAX_OBSERVATION_SCALE_FACTOR = 8 as const
export const DEFAULT_MAX_SAMPLE_POINTS = 4_096 as const
export const DEFAULT_MAX_SAMPLE_ROI_VOXELS = 2_000_000 as const
export const DEFAULT_MAX_MONTAGE_TILES = 64 as const
export const DEFAULT_OVERVIEW_MAX_EDGE_PX = 256 as const

export const ObservationSamplingScaleSchema = z.enum([
  "overview",
  "montage",
  "slice",
  "crop",
  "overlay",
  "snapshot",
])
export type ObservationSamplingScale = z.infer<
  typeof ObservationSamplingScaleSchema
>

export const ObservationSourceKindSchema = z.enum([
  "2d-slice",
  "2d-crop",
  "2d-montage-tile",
  "2d-overlay",
  "2d-overview",
  "3d-screenshot",
])
export type ObservationSourceKind = z.infer<typeof ObservationSourceKindSchema>

// --- Shared Observation Primitives ---

export const ObservationPlaneSchema = z.enum(["axial", "coronal", "sagittal"])
export type ObservationPlane = z.infer<typeof ObservationPlaneSchema>

export const ObservationRotateDegSchema = z.union([
  z.literal(0),
  z.literal(90),
  z.literal(180),
  z.literal(270),
])
export type ObservationRotateDeg = z.infer<typeof ObservationRotateDegSchema>

export const VoxelAxisRangeSchema = z
  .tuple([z.number().int(), z.number().int()])
  .superRefine(([start, end], ctx) => {
    if (end < start) {
      ctx.addIssue({
        code: "custom",
        message: "Voxel axis range must satisfy start <= end.",
      })
    }
  })
export type VoxelAxisRange = z.infer<typeof VoxelAxisRangeSchema>

export const VoxelBounds3DSchema = z.looseObject({
  xRange: VoxelAxisRangeSchema,
  yRange: VoxelAxisRangeSchema,
  zRange: VoxelAxisRangeSchema,
})
export type VoxelBounds3D = z.infer<typeof VoxelBounds3DSchema>

export const ObservationCrop2DSchema = z
  .looseObject({
    uRange: z.tuple([z.number().int(), z.number().int()]),
    vRange: z.tuple([z.number().int(), z.number().int()]),
  })
  .superRefine((crop, ctx) => {
    if (crop.uRange[1] <= crop.uRange[0]) {
      ctx.addIssue({
        code: "custom",
        message: "crop.uRange must satisfy u0 < u1.",
      })
    }
    if (crop.vRange[1] <= crop.vRange[0]) {
      ctx.addIssue({
        code: "custom",
        message: "crop.vRange must satisfy v0 < v1.",
      })
    }
  })
export type ObservationCrop2D = z.infer<typeof ObservationCrop2DSchema>

export const ObservationTransformsAppliedSchema = z.looseObject({
  rotateDeg: ObservationRotateDegSchema,
  flipHorizontal: z.boolean(),
  flipVertical: z.boolean(),
  scaleFactor: z.number().finite().positive(),
  flipX: z.boolean().optional(),
  flipY: z.boolean().optional(),
  zoom: z.number().finite().positive().optional(),
  downsampleFactor: z.number().finite().positive().optional(),
  cropOriginPx: z.tuple([z.number().int(), z.number().int()]).optional(),
  providerDownsampleScale: z.number().finite().positive().max(1).optional(),
})
export type ObservationTransformsApplied = z.infer<
  typeof ObservationTransformsAppliedSchema
>

export const ObservationViewStateSchema = z.looseObject({
  independent: z.literal(true),
  ownerRunId: SafeIdSchema.nullable().default(null),
  plane: ObservationPlaneSchema,
  sliceIndex: z.number().int(),
  coveredSliceIndices: z.array(z.number().int()).optional(),
  windowWidth: z.number().finite().positive(),
  windowLevel: z.number().finite(),
  zoom: z.number().finite().positive(),
  rotateDeg: ObservationRotateDegSchema,
  flipHorizontal: z.boolean(),
  flipVertical: z.boolean(),
  cropOriginPx: z.tuple([z.number().int(), z.number().int()]).optional(),
  providerDownsampleScale: z.number().finite().positive().max(1).default(1),
  userViewportMutated: z.literal(false),
})
export type ObservationViewState = z.infer<typeof ObservationViewStateSchema>

export const ObservationBudgetCountersSchema = z.looseObject({
  observations: z.number().int().nonnegative(),
  frames: z.number().int().nonnegative(),
  pixels: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  elapsedMs: z.number().int().nonnegative(),
})
export type ObservationBudgetCounters = z.infer<
  typeof ObservationBudgetCountersSchema
>

export const ObservationBudgetRemainingSchema = z.looseObject({
  observations: z.number().int().nonnegative(),
  frames: z.number().int().nonnegative().nullable(),
  pixels: z.number().int().nonnegative().nullable(),
  bytes: z.number().int().nonnegative().nullable(),
  elapsedMs: z.number().int().nonnegative().nullable(),
})
export type ObservationBudgetRemaining = z.infer<
  typeof ObservationBudgetRemainingSchema
>

export const ObservationRunAccountingSchema = z.looseObject({
  runId: SafeIdSchema,
  seq: z.number().int().min(1),
  stepId: SafeIdSchema,
  delta: ObservationBudgetCountersSchema,
  cumulative: ObservationBudgetCountersSchema,
  remaining: ObservationBudgetRemainingSchema,
})
export type ObservationRunAccounting = z.infer<
  typeof ObservationRunAccountingSchema
>

export const ObservationNarrowingOptionSchema = z.looseObject({
  kind: z.enum([
    "reduce_tile_count",
    "increase_stride",
    "increase_downsample",
    "narrow_roi_crop",
    "omit_orthogonal_planes",
  ]),
  description: z.string().min(1),
  suggestedCount: z.number().int().min(1).optional(),
  suggestedColumns: z.number().int().min(1).optional(),
  suggestedRows: z.number().int().min(1).optional(),
  suggestedStride: z.number().int().min(1).optional(),
  suggestedDownsampleFactor: z.number().int().min(2).optional(),
  suggestedSizePx: z.tuple([z.number().int().min(1), z.number().int().min(1)]).optional(),
  suggestedMaxTilePixels: z.number().int().min(1).optional(),
  includeOrthogonalPlanes: z.literal(false).optional(),
  preservesPreciseWriteEligibility: z.boolean().optional(),
})
export type ObservationNarrowingOption = z.infer<
  typeof ObservationNarrowingOptionSchema
>

export const ObservationUncoveredRangeSchema = z.looseObject({
  plane: ObservationPlaneSchema,
  uncoveredSliceIndices: z.array(z.number().int()),
  coveredSliceIndices: z.array(z.number().int()),
  uncoveredVoxelBounds: VoxelBounds3DSchema.nullable(),
  uncoveredPlanes: z.array(ObservationPlaneSchema).optional(),
  reason: z.literal("BUDGET_EXCEEDED"),
})
export type ObservationUncoveredRange = z.infer<
  typeof ObservationUncoveredRangeSchema
>

export const ObservationBudgetExceededDetailsSchema = z.looseObject({
  reason: z.literal("OBSERVATION_BUDGET_EXCEEDED"),
  runId: SafeIdSchema,
  exceededBudgetField: z.enum([
    "maxSteps",
    "maxObservations",
    "maxObservationFrames",
    "maxObservationPixels",
    "maxObservationBytes",
    "maxObservationElapsedMs",
    "maxDurationMs",
  ]),
  currentUsage: ObservationBudgetCountersSchema,
  requestedDelta: ObservationBudgetCountersSchema,
  limits: z.looseObject({
    maxObservations: z.number().int().min(1),
    maxFrames: z.number().int().min(1).nullable(),
    maxPixels: z.number().int().min(1).nullable(),
    maxBytes: z.number().int().min(1).nullable(),
    maxElapsedMs: z.number().int().min(1).nullable(),
  }),
  remainingBudget: ObservationBudgetRemainingSchema,
  narrowingOptions: z.array(ObservationNarrowingOptionSchema).min(1),
  uncoveredRange: ObservationUncoveredRangeSchema,
})
export type ObservationBudgetExceededDetails = z.infer<
  typeof ObservationBudgetExceededDetailsSchema
>

export const ObservationActualDimensionsSchema = z.looseObject({
  widthPx: z.number().int().min(1),
  heightPx: z.number().int().min(1),
})
export type ObservationActualDimensions = z.infer<
  typeof ObservationActualDimensionsSchema
>

export const ObservationResolvedAnchorSchema = z.looseObject({
  kind: z.enum(["anchorLPS", "commentId", "centerLPS", "crop"]),
  commentId: SafeIdSchema.optional(),
  anchorLPS: Vec3Schema.optional(),
})
export type ObservationResolvedAnchor = z.infer<
  typeof ObservationResolvedAnchorSchema
>

export const ObservationRedactionSchema = z.looseObject({
  applied: z.boolean(),
  policyVersion: z.string().min(1),
})
export type ObservationRedaction = z.infer<typeof ObservationRedactionSchema>

export const RgbColorSchema = z.tuple([
  z.number().int().min(0).max(255),
  z.number().int().min(0).max(255),
  z.number().int().min(0).max(255),
])
export type RgbColor = z.infer<typeof RgbColorSchema>

// --- Core SliceObservation Contract (plan.md §10.1) ---

export const SliceObservationBaseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  observationId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  volume: ArtifactRefSchema,
  segmentation: ArtifactRefSchema.optional(),
  image: AssetRefSchema,
  mediaType: z.literal("image/png"),
  widthPx: z.number().int().min(1),
  heightPx: z.number().int().min(1),
  renderedWidthPx: z.number().int().min(1).optional(),
  renderedHeightPx: z.number().int().min(1).optional(),
  deliveredWidthPx: z.number().int().min(1).optional(),
  deliveredHeightPx: z.number().int().min(1).optional(),
  actualOutputDimensions: ObservationActualDimensionsSchema.optional(),
  providerDownsampleRatio: z.number().finite().positive().max(1).optional(),
  providerDownsampleScale: z.number().finite().positive().max(1).optional(),
  downsampleFactor: z.number().finite().positive().optional(),
  samplingScale: ObservationSamplingScaleSchema.optional(),
  isNativeResolution: z.boolean().optional(),
  suitableForPreciseWrite: z.boolean().optional(),
  pixelConvention: z.literal("zero-based pixel center"),
  originLPS: Vec3Schema,
  stepULPS: Vec3Schema,
  stepVLPS: Vec3Schema,
  plane: ObservationPlaneSchema,
  sliceIndex: z.number().int(),
  actualVoxelBounds: VoxelBounds3DSchema,
  requestedVoxelBounds: VoxelBounds3DSchema,
  cropBoundsPx: ObservationCrop2DSchema.optional(),
  cropBoundsIjk: MaskBboxXYZHalfOpenSchema.optional(),
  clipped: z.boolean(),
  missingFrameFlag: z.boolean(),
  transformsApplied: ObservationTransformsAppliedSchema,
  windowWidth: z.number().finite().positive(),
  windowLevel: z.number().finite(),
  modality: z.string().min(1).max(32).nullable().optional(),
  intensityUnit: z.string().min(1).nullable().optional(),
  windowSource: z.string().min(1).optional(),
  frameId: z.string().min(1),
  sourceViewportRevision: z.number().int().nonnegative().optional(),
  observationViewState: ObservationViewStateSchema.optional(),
  directAnchorUsed: z.boolean().optional(),
  resolvedAnchor: ObservationResolvedAnchorSchema.optional(),
  runAccounting: ObservationRunAccountingSchema.optional(),
  redaction: ObservationRedactionSchema,
})

export const SliceObservationSchema = SliceObservationBaseSchema.extend({
  orthogonalViews: z.array(SliceObservationBaseSchema).optional(),
})

export type SliceObservation = z.infer<typeof SliceObservationSchema>

// --- Pure Pixel-Center Back-Projection Helpers ---

export interface SliceObservationPlaneMapping {
  readonly widthPx: number
  readonly heightPx: number
  readonly originLPS: Vec3
  readonly stepULPS: Vec3
  readonly stepVLPS: Vec3
}

export interface WorldToPixelProjection {
  readonly u: number
  readonly v: number
  readonly inBounds: boolean
  readonly planeDistanceMm: number
  readonly projectedLPS: Vec3
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) || value === 0 ? 0 : value
}

/**
 * Exact zero-based pixel-center forward projection:
 *   worldLPS = originLPS + u * stepULPS + v * stepVLPS
 */
export function pixelToWorldLPS(
  obs: Pick<SliceObservationPlaneMapping, "originLPS" | "stepULPS" | "stepVLPS">,
  u: number,
  v: number,
): Vec3 {
  if (!Number.isFinite(u) || !Number.isFinite(v)) {
    throw new Error("Pixel coordinates (u, v) must be finite numbers.")
  }
  return [
    normalizeZero(obs.originLPS[0] + u * obs.stepULPS[0] + v * obs.stepVLPS[0]),
    normalizeZero(obs.originLPS[1] + u * obs.stepULPS[1] + v * obs.stepVLPS[1]),
    normalizeZero(obs.originLPS[2] + u * obs.stepULPS[2] + v * obs.stepVLPS[2]),
  ]
}

/**
 * Exact inverse projection of a 3D patient LPS point onto an observation plane
 * spanned by (stepULPS, stepVLPS), using the 2x2 Gram normal equations so both
 * orthogonal and oblique/sheared planes solve accurately.
 */
export function worldLPSToPixel(
  obs: SliceObservationPlaneMapping,
  worldLPS: Vec3,
): WorldToPixelProjection {
  const dx = worldLPS[0] - obs.originLPS[0]
  const dy = worldLPS[1] - obs.originLPS[1]
  const dz = worldLPS[2] - obs.originLPS[2]

  const ux = obs.stepULPS[0]
  const uy = obs.stepULPS[1]
  const uz = obs.stepULPS[2]

  const vx = obs.stepVLPS[0]
  const vy = obs.stepVLPS[1]
  const vz = obs.stepVLPS[2]

  const a = ux * ux + uy * uy + uz * uz
  const b = ux * vx + uy * vy + uz * vz
  const c = vx * vx + vy * vy + vz * vz
  const det = a * c - b * b

  if (!Number.isFinite(det) || Math.abs(det) <= 1e-18) {
    throw new Error("Observation plane step vectors (stepULPS, stepVLPS) are degenerate.")
  }

  const du = dx * ux + dy * uy + dz * uz
  const dv = dx * vx + dy * vy + dz * vz

  const u = normalizeZero((c * du - b * dv) / det)
  const v = normalizeZero((a * dv - b * du) / det)
  const projectedLPS = pixelToWorldLPS(obs, u, v)

  const rx = worldLPS[0] - projectedLPS[0]
  const ry = worldLPS[1] - projectedLPS[1]
  const rz = worldLPS[2] - projectedLPS[2]
  const planeDistanceMm = normalizeZero(Math.sqrt(rx * rx + ry * ry + rz * rz))

  const inBounds =
    u >= -0.5 &&
    u <= obs.widthPx - 0.5 &&
    v >= -0.5 &&
    v <= obs.heightPx - 0.5

  return {
    u,
    v,
    inBounds,
    planeDistanceMm,
    projectedLPS,
  }
}

/**
 * Alias of `pixelToWorldLPS` matching MS-40 multi-scale mapping verifier naming.
 */
export const pixelToLps = pixelToWorldLPS

export interface ProviderDownsampledMapping extends SliceObservationPlaneMapping {
  readonly renderedWidthPx: number
  readonly renderedHeightPx: number
  readonly deliveredWidthPx: number
  readonly deliveredHeightPx: number
  readonly providerDownsampleRatioU: number
  readonly providerDownsampleRatioV: number
  readonly providerDownsampleScale: number
  readonly isDownsampled: boolean
  readonly suitableForPreciseWrite: boolean
}

/**
 * Exact subpixel-center affine adjustment when a model adapter or provider
 * resizes a rendered observation from (widthPx, heightPx) to (deliveredWidthPx, deliveredHeightPx).
 */
export function applyProviderDownsampleMapping(
  obs: SliceObservationPlaneMapping,
  deliveredWidthPx: number,
  deliveredHeightPx: number,
): ProviderDownsampledMapping {
  if (
    !Number.isInteger(deliveredWidthPx) ||
    deliveredWidthPx < 1 ||
    !Number.isInteger(deliveredHeightPx) ||
    deliveredHeightPx < 1
  ) {
    throw new Error(
      "deliveredWidthPx and deliveredHeightPx must be positive integers.",
    )
  }
  const sU = deliveredWidthPx / obs.widthPx
  const sV = deliveredHeightPx / obs.heightPx
  const offsetU = 0.5 / sU - 0.5
  const offsetV = 0.5 / sV - 0.5

  const originLPS: Vec3 = [
    normalizeZero(
      obs.originLPS[0] + offsetU * obs.stepULPS[0] + offsetV * obs.stepVLPS[0],
    ),
    normalizeZero(
      obs.originLPS[1] + offsetU * obs.stepULPS[1] + offsetV * obs.stepVLPS[1],
    ),
    normalizeZero(
      obs.originLPS[2] + offsetU * obs.stepULPS[2] + offsetV * obs.stepVLPS[2],
    ),
  ]
  const stepULPS: Vec3 = [
    normalizeZero(obs.stepULPS[0] / sU),
    normalizeZero(obs.stepULPS[1] / sU),
    normalizeZero(obs.stepULPS[2] / sU),
  ]
  const stepVLPS: Vec3 = [
    normalizeZero(obs.stepVLPS[0] / sV),
    normalizeZero(obs.stepVLPS[1] / sV),
    normalizeZero(obs.stepVLPS[2] / sV),
  ]

  const isDownsampled = sU < 1 - 1e-9 || sV < 1 - 1e-9
  return {
    widthPx: deliveredWidthPx,
    heightPx: deliveredHeightPx,
    renderedWidthPx: obs.widthPx,
    renderedHeightPx: obs.heightPx,
    deliveredWidthPx,
    deliveredHeightPx,
    providerDownsampleRatioU: normalizeZero(sU),
    providerDownsampleRatioV: normalizeZero(sV),
    providerDownsampleScale: normalizeZero(Math.min(sU, sV)),
    originLPS,
    stepULPS,
    stepVLPS,
    isDownsampled,
    suitableForPreciseWrite: !isDownsampled,
  }
}

export interface MontageTileMappingLike {
  readonly tileIndex: number
  readonly row: number
  readonly col: number
  readonly pixelRect: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
  readonly plane: ObservationPlane
  readonly sliceIndex: number
  readonly missingFrame: boolean
  readonly originLPS: Vec3
  readonly stepULPS: Vec3
  readonly stepVLPS: Vec3
  readonly suitableForPreciseWrite?: boolean
}

export type MontagePixelToLpsResult =
  | {
      readonly ok: true
      readonly tileIndex: number
      readonly row: number
      readonly col: number
      readonly plane: ObservationPlane
      readonly sliceIndex: number
      readonly localU: number
      readonly localV: number
      readonly worldLPS: Vec3
      readonly suitableForPreciseWrite: boolean
    }
  | {
      readonly ok: false
      readonly reason: "MISSING_FRAME" | "OUT_OF_TILE_BOUNDS"
      readonly message: string
      readonly tileIndex?: number
      readonly sliceIndex?: number
    }

/**
 * Maps a composite montage pixel center (u, v) back to patient LPS mm via the
 * containing tile's pixelRect and per-tile affine mapping. Fails closed on
 * gutter/out-of-bounds pixels and missing-frame tiles.
 */
export function montagePixelToLps(
  montage: { readonly tiles: readonly MontageTileMappingLike[] },
  u: number,
  v: number,
): MontagePixelToLpsResult {
  if (!Number.isFinite(u) || !Number.isFinite(v)) {
    return {
      ok: false,
      reason: "OUT_OF_TILE_BOUNDS",
      message: "Montage pixel coordinates (u, v) must be finite numbers.",
    }
  }
  for (const tile of montage.tiles) {
    const localU = u - tile.pixelRect.x
    const localV = v - tile.pixelRect.y
    if (
      localU >= -0.5 &&
      localU <= tile.pixelRect.width - 0.5 &&
      localV >= -0.5 &&
      localV <= tile.pixelRect.height - 0.5
    ) {
      if (tile.missingFrame) {
        return {
          ok: false,
          reason: "MISSING_FRAME",
          message: `Montage tile ${tile.tileIndex} (sliceIndex=${tile.sliceIndex}) is flagged missingFrame=true and cannot be projected to patient LPS.`,
          tileIndex: tile.tileIndex,
          sliceIndex: tile.sliceIndex,
        }
      }
      return {
        ok: true,
        tileIndex: tile.tileIndex,
        row: tile.row,
        col: tile.col,
        plane: tile.plane,
        sliceIndex: tile.sliceIndex,
        localU: normalizeZero(localU),
        localV: normalizeZero(localV),
        worldLPS: pixelToWorldLPS(tile, localU, localV),
        suitableForPreciseWrite: tile.suitableForPreciseWrite ?? false,
      }
    }
  }
  return {
    ok: false,
    reason: "OUT_OF_TILE_BOUNDS",
    message: `Composite montage pixel (${u}, ${v}) falls in a gutter or outside all tile pixelRects.`,
  }
}

// --- 3D Screenshot Guard & Write-Eligibility Guard (MS-40 AC2) ---

export const Screenshot3DPointPromotionInputSchema = z.looseObject({
  sourceKind: z.enum(["3d-screenshot", "2d-slice", "2d-crop", "2d-montage-tile", "2d-overlay"]),
  screenPointPx: z.tuple([z.number().finite(), z.number().finite()]),
  hasDepthBuffer: z.boolean().optional(),
  depthMm: z.number().finite().positive().nullable().optional(),
  hasPickRayHit: z.boolean().optional(),
  pickRayHitLPS: Vec3Schema.nullable().optional(),
  hitGeometryId: SafeIdSchema.nullable().optional(),
  hasDepthOrPickRay: z.boolean().optional(),
})
export type Screenshot3DPointPromotionInput = z.infer<
  typeof Screenshot3DPointPromotionInputSchema
>

export type Screenshot3DPointPromotionResult =
  | {
      readonly ok: true
      readonly worldLPS: Vec3
      readonly groundingMethod: "pick_ray_hit" | "depth_buffer"
    }
  | {
      readonly ok: false
      readonly code: "SPATIAL_MISMATCH" | "INVALID_ARGUMENT"
      readonly reason: "UNGROUNDED_3D_SCREENSHOT"
      readonly message: string
      readonly details: Record<string, unknown>
    }

/**
 * Enforces D09 / plan.md §10.1: a 3D screenshot 2D screen point MUST NEVER be
 * guessed or promoted into a 3D patient LPS point unless grounded by a depth
 * buffer or picking ray hit with verified hit coordinates.
 */
export function validate3DScreenshotPointPromotion(
  input: Screenshot3DPointPromotionInput,
): Screenshot3DPointPromotionResult {
  const hasPick =
    input.hasPickRayHit === true &&
    Array.isArray(input.pickRayHitLPS) &&
    input.pickRayHitLPS.length === 3 &&
    input.pickRayHitLPS.every((n) => Number.isFinite(n))
  const hasDepth =
    input.hasDepthBuffer === true &&
    typeof input.depthMm === "number" &&
    Number.isFinite(input.depthMm) &&
    input.depthMm > 0 &&
    Array.isArray(input.pickRayHitLPS) &&
    input.pickRayHitLPS.length === 3 &&
    input.pickRayHitLPS.every((n) => Number.isFinite(n))

  const explicitFlagFalse = input.hasDepthOrPickRay === false

  if (input.sourceKind === "3d-screenshot") {
    if (explicitFlagFalse || (!hasPick && !hasDepth)) {
      return {
        ok: false,
        code: "SPATIAL_MISMATCH",
        reason: "UNGROUNDED_3D_SCREENSHOT",
        message:
          "3D screenshot pixel cannot be promoted to a 3D patient LPS point without a valid depth buffer sample or picking ray hit geometry.",
        details: {
          reason: "UNGROUNDED_3D_SCREENSHOT",
          sourceKind: input.sourceKind,
          hasDepthBuffer: input.hasDepthBuffer ?? false,
          hasPickRayHit: input.hasPickRayHit ?? false,
          hasDepthOrPickRay: false,
        },
      }
    }
    return {
      ok: true,
      worldLPS: [
        normalizeZero(input.pickRayHitLPS![0]),
        normalizeZero(input.pickRayHitLPS![1]),
        normalizeZero(input.pickRayHitLPS![2]),
      ],
      groundingMethod: hasPick ? "pick_ray_hit" : "depth_buffer",
    }
  }

  if (hasPick) {
    return {
      ok: true,
      worldLPS: [
        normalizeZero(input.pickRayHitLPS![0]),
        normalizeZero(input.pickRayHitLPS![1]),
        normalizeZero(input.pickRayHitLPS![2]),
      ],
      groundingMethod: "pick_ray_hit",
    }
  }

  return {
    ok: false,
    code: "INVALID_ARGUMENT",
    reason: "UNGROUNDED_3D_SCREENSHOT",
    message:
      "Point promotion requires either a 2D slice affine mapping (pixelToWorldLPS) or a grounded pick ray hit.",
    details: {
      reason: "UNGROUNDED_3D_SCREENSHOT",
      sourceKind: input.sourceKind,
    },
  }
}

export const ObservationWriteGroundingSchema = z.looseObject({
  observationId: SafeIdSchema.optional(),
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
  transformsApplied: ObservationTransformsAppliedSchema.optional(),
})
export type ObservationWriteGrounding = z.infer<
  typeof ObservationWriteGroundingSchema
>

export type ObservationWriteEligibilityResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly code: "SPATIAL_MISMATCH"
      readonly reason:
        | "UNGROUNDED_3D_SCREENSHOT"
        | "MISSING_FRAME_OBSERVATION"
        | "OVERVIEW_NOT_WRITABLE"
        | "DOWNSAMPLED_OBSERVATION"
        | "OBSERVATION_NOT_WRITABLE"
      readonly message: string
      readonly details: Record<string, unknown>
    }

/**
 * Enforces MS-40 AC2 write-eligibility invariants:
 * - 3D screenshots without depth or pick ray hit are rejected (`UNGROUNDED_3D_SCREENSHOT`).
 * - Missing-frame observations are rejected (`MISSING_FRAME_OBSERVATION`).
 * - Overview observations are rejected (`OVERVIEW_NOT_WRITABLE`).
 * - Downsampled or provider-downsampled observations (`suitableForPreciseWrite === false`
 *   or `isNativeResolution === false` or scale < 1 or downsampleFactor > 1) are rejected
 *   (`DOWNSAMPLED_OBSERVATION` / `OBSERVATION_NOT_WRITABLE`).
 */
export function checkObservationWriteEligibility(
  obs: ObservationWriteGrounding,
): ObservationWriteEligibilityResult {
  if (obs.sourceKind === "3d-screenshot") {
    const hasPick =
      obs.hasPickRayHit === true &&
      Array.isArray(obs.pickRayHitLPS) &&
      obs.pickRayHitLPS.length === 3
    const hasDepth =
      obs.hasDepthBuffer === true &&
      Array.isArray(obs.pickRayHitLPS) &&
      obs.pickRayHitLPS.length === 3
    if (obs.hasDepthOrPickRay === false || (!hasPick && !hasDepth)) {
      return {
        ok: false,
        code: "SPATIAL_MISMATCH",
        reason: "UNGROUNDED_3D_SCREENSHOT",
        message:
          "3D screenshot without depth buffer or picking ray hit cannot be used as precise 3D edit grounding.",
        details: {
          reason: "UNGROUNDED_3D_SCREENSHOT",
          ...(obs.observationId ? { observationId: obs.observationId } : {}),
          sourceKind: obs.sourceKind,
          hasDepthBuffer: obs.hasDepthBuffer ?? false,
          hasPickRayHit: obs.hasPickRayHit ?? false,
        },
      }
    }
  }

  if (obs.missingFrame === true || obs.missingFrameFlag === true) {
    return {
      ok: false,
      code: "SPATIAL_MISMATCH",
      reason: "MISSING_FRAME_OBSERVATION",
      message:
        "Observations with missingFrame=true cannot be used as grounding for precise edits.",
      details: {
        reason: "MISSING_FRAME_OBSERVATION",
        ...(obs.observationId ? { observationId: obs.observationId } : {}),
      },
    }
  }

  if (obs.samplingScale === "overview" || obs.sourceKind === "2d-overview") {
    return {
      ok: false,
      code: "SPATIAL_MISMATCH",
      reason: "OVERVIEW_NOT_WRITABLE",
      message:
        "Overview observations are for coarse region selection only and cannot be used for precise edits. Request a native-resolution image.crop first.",
      details: {
        reason: "OVERVIEW_NOT_WRITABLE",
        ...(obs.observationId ? { observationId: obs.observationId } : {}),
        samplingScale: obs.samplingScale ?? "overview",
      },
    }
  }

  const effectiveDownsample =
    obs.downsampleFactor ?? obs.transformsApplied?.downsampleFactor ?? 1
  const effectiveProviderScale =
    obs.providerDownsampleScale ??
    obs.providerDownsampleRatio ??
    obs.transformsApplied?.providerDownsampleScale ??
    1
  const effectiveScale =
    obs.scaleFactor ?? obs.transformsApplied?.scaleFactor ?? 1

  const isNativeUpsampledZoom =
    effectiveDownsample <= 1 + 1e-9 &&
    effectiveProviderScale >= 1 - 1e-9 &&
    effectiveScale > 1 + 1e-9 &&
    obs.suitableForPreciseWrite === true

  if (
    effectiveDownsample > 1 + 1e-9 ||
    effectiveProviderScale < 1 - 1e-9 ||
    effectiveScale < 1 - 1e-9 ||
    (obs.isNativeResolution === false && !isNativeUpsampledZoom)
  ) {
    return {
      ok: false,
      code: "SPATIAL_MISMATCH",
      reason: "DOWNSAMPLED_OBSERVATION",
      message:
        "Downsampled or provider-resized observations cannot be used for precise writes. Re-observe the ROI at native resolution.",
      details: {
        reason: "DOWNSAMPLED_OBSERVATION",
        ...(obs.observationId ? { observationId: obs.observationId } : {}),
        downsampleFactor: effectiveDownsample,
        providerDownsampleScale: effectiveProviderScale,
        scaleFactor: effectiveScale,
        ...(obs.isNativeResolution !== undefined
          ? { isNativeResolution: obs.isNativeResolution }
          : {}),
      },
    }
  }

  if (obs.suitableForPreciseWrite === false) {
    return {
      ok: false,
      code: "SPATIAL_MISMATCH",
      reason: "OBSERVATION_NOT_WRITABLE",
      message:
        "Observation is marked suitableForPreciseWrite=false and cannot be used as precise edit grounding.",
      details: {
        reason: "OBSERVATION_NOT_WRITABLE",
        ...(obs.observationId ? { observationId: obs.observationId } : {}),
      },
    }
  }

  return { ok: true }
}

// --- Operation 1: image.slice ---

export const ImageSliceInputSchema = z.looseObject({
  volume: ArtifactRefSchema.describe(
    "Pinned volume artifact reference ({ id, revision }).",
  ),
  plane: ObservationPlaneSchema.default("axial").describe(
    "Orthogonal slice plane: axial (fixed z), coronal (fixed y), or sagittal (fixed x).",
  ),
  sliceIndex: z
    .number()
    .int()
    .describe("Zero-based slice index along the plane normal axis."),
  windowWidth: z
    .number()
    .finite()
    .positive()
    .optional()
    .describe("Optional display window width (defaults to 400 for HU volumes, auto range otherwise)."),
  windowLevel: z
    .number()
    .finite()
    .optional()
    .describe("Optional display window level (defaults to 40 for HU volumes, auto midpoint otherwise)."),
  rotateDeg: ObservationRotateDegSchema.default(0).describe(
    "Clockwise display rotation in degrees (0, 90, 180, or 270).",
  ),
  flipHorizontal: z
    .boolean()
    .default(false)
    .describe("Whether to flip the rendered slice horizontally."),
  flipVertical: z
    .boolean()
    .default(false)
    .describe("Whether to flip the rendered slice vertically."),
  flipX: z.boolean().optional().describe("Alias for flipHorizontal."),
  flipY: z.boolean().optional().describe("Alias for flipVertical."),
  zoom: z.number().finite().positive().optional().describe("Alias for scaleFactor."),
  scaleFactor: z
    .number()
    .finite()
    .positive()
    .default(1)
    .describe("Positive output scale factor applied with exact pixel-center affine adjustment."),
  downsampleFactor: z
    .number()
    .int()
    .min(1)
    .max(16)
    .default(1)
    .describe("Optional integer downsample factor (>= 1); > 1 marks suitableForPreciseWrite=false."),
  providerDownsampleScale: z
    .number()
    .finite()
    .positive()
    .max(1)
    .default(1)
    .describe("Optional simulated model-adapter/provider downsampling scale in (0, 1]."),
  allowMissingFrame: z
    .boolean()
    .default(false)
    .describe(
      "When true, an out-of-range sliceIndex returns a blank PNG with missingFrameFlag=true instead of INVALID_ARGUMENT.",
    ),
  runId: SafeIdSchema.optional().describe(
    "Optional active Research Run ID for per-run observation budget accounting and ledger recording.",
  ),
  parentStepId: SafeIdSchema.nullable().optional(),
  stepId: SafeIdSchema.optional(),
})

export type ImageSliceInput = z.infer<typeof ImageSliceInputSchema>
export const ImageSliceOutputSchema = SliceObservationSchema
export type ImageSliceOutput = SliceObservation

// --- Operation 2: image.crop ---

export const PositiveSizePairSchema = z.tuple([
  z.number().finite().positive(),
  z.number().finite().positive(),
])

export const PositiveIntSizePairSchema = z.tuple([
  z.number().int().min(1),
  z.number().int().min(1),
])

export const ImageCropInputSchema = z
  .looseObject({
    volume: ArtifactRefSchema.describe(
      "Pinned volume artifact reference ({ id, revision }).",
    ),
    plane: ObservationPlaneSchema.default("axial").describe(
      "Orthogonal slice plane: axial, coronal, or sagittal.",
    ),
    sliceIndex: z
      .number()
      .int()
      .optional()
      .describe(
        "Zero-based slice index along the plane normal axis (optional when centerLPS is provided).",
      ),
    crop: ObservationCrop2DSchema.optional().describe(
      "Explicit half-open native-plane crop bounds { uRange: [u0, u1], vRange: [v0, v1] } (clamped at volume edges).",
    ),
    centerLPS: Vec3Schema.optional().describe(
      "Alternative crop center in patient LPS mm (requires sizePx or extentMm).",
    ),
    anchorLPS: Vec3Schema.optional().describe(
      "Direct spatial anchor in patient LPS mm to request native-resolution local ROI without requiring an overview first.",
    ),
    commentId: SafeIdSchema.optional().describe(
      "Direct spatial comment ID whose canonical anchor resolves directly to a native-resolution local ROI crop.",
    ),
    sizePx: PositiveIntSizePairSchema.optional().describe(
      "Native-plane ROI size [widthPx, heightPx] around centerLPS/anchorLPS/commentId.",
    ),
    extentMm: PositiveSizePairSchema.optional().describe(
      "Physical ROI extent [widthMm, heightMm] around centerLPS/anchorLPS/commentId.",
    ),
    includeOrthogonalPlanes: z
      .boolean()
      .default(false)
      .describe(
        "When true (with centerLPS, anchorLPS, or commentId), also renders companion native-resolution orthogonal planes around the same 3D anchor.",
      ),
    orthogonalPlanes: z
      .array(ObservationPlaneSchema)
      .min(1)
      .max(3)
      .optional()
      .describe(
        "Optional explicit list of orthogonal companion planes to render alongside the primary crop.",
      ),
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
    runId: SafeIdSchema.optional().describe(
      "Optional active Research Run ID for per-run observation budget accounting and ledger recording.",
    ),
    parentStepId: SafeIdSchema.nullable().optional(),
    stepId: SafeIdSchema.optional(),
  })
  .superRefine((input, ctx) => {
    const hasCrop = input.crop !== undefined
    const hasCenter = input.centerLPS !== undefined
    const hasAnchor = input.anchorLPS !== undefined
    const hasComment = input.commentId !== undefined
    const targetCount =
      (hasCrop ? 1 : 0) +
      (hasCenter ? 1 : 0) +
      (hasAnchor ? 1 : 0) +
      (hasComment ? 1 : 0)

    if (targetCount !== 1) {
      ctx.addIssue({
        code: "custom",
        message:
          'Specify exactly one target: "crop", "centerLPS", "anchorLPS", or "commentId".',
      })
      return
    }
    if (hasCrop && input.sliceIndex === undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'Field "sliceIndex" is required when using "crop".',
      })
    }
    if (hasCenter) {
      const hasSize = input.sizePx !== undefined
      const hasExtent = input.extentMm !== undefined
      if (hasSize === hasExtent) {
        ctx.addIssue({
          code: "custom",
          message:
            'When specifying "centerLPS", provide exactly one of "sizePx" or "extentMm".',
        })
      }
    }
    if ((hasAnchor || hasComment) && input.sizePx !== undefined && input.extentMm !== undefined) {
      ctx.addIssue({
        code: "custom",
        message:
          'Specify at most one of "sizePx" or "extentMm" when using "anchorLPS" or "commentId".',
      })
    }
  })

export type ImageCropInput = z.infer<typeof ImageCropInputSchema>
export const ImageCropOutputSchema = SliceObservationSchema
export type ImageCropOutput = SliceObservation

// --- Operation 3: image.sample ---

export const ImageSampleInputSchema = z
  .looseObject({
    volume: ArtifactRefSchema.describe(
      "Pinned volume artifact reference ({ id, revision }).",
    ),
    pointsLPS: z
      .array(Vec3Schema)
      .min(1)
      .optional()
      .describe("Patient LPS mm coordinates to sample calibrated raw values at."),
    voxelsIjk: z
      .array(z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]))
      .min(1)
      .optional()
      .describe("Zero-based voxel indices [x, y, z] to sample calibrated raw values at."),
    roiIjk: MaskBboxXYZHalfOpenSchema.optional().describe(
      "Bounded half-open 3D voxel ROI [x0, x1, y0, y1, z0, z1] to compute calibrated intensity statistics.",
    ),
    runId: SafeIdSchema.optional().describe(
      "Optional active Research Run ID for per-run observation budget accounting and ledger recording.",
    ),
    parentStepId: SafeIdSchema.nullable().optional(),
    stepId: SafeIdSchema.optional(),
  })
  .superRefine((input, ctx) => {
    if (
      input.pointsLPS === undefined &&
      input.voxelsIjk === undefined &&
      input.roiIjk === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          'Specify at least one sampling target: "pointsLPS", "voxelsIjk", or "roiIjk".',
      })
    }
  })

export type ImageSampleInput = z.infer<typeof ImageSampleInputSchema>

export const ImageSamplePointResultSchema = z.looseObject({
  queryKind: z.enum(["lps", "voxel"]),
  worldLPS: Vec3Schema,
  voxelIjk: z.tuple([z.number().int(), z.number().int(), z.number().int()]),
  continuousVoxelIjk: Vec3Schema,
  inBounds: z.boolean(),
  rawValue: z.number().finite().nullable(),
  calibratedValue: z.number().finite().nullable(),
  hu: z.number().finite().nullable().optional(),
  rescaleSlope: z.number().finite().nullable(),
  rescaleIntercept: z.number().finite().nullable(),
  unit: z.string().min(1).nullable(),
  intensityUnit: z.string().min(1).nullable().optional(),
})

export type ImageSamplePointResult = z.infer<typeof ImageSamplePointResultSchema>

export const ImageSampleRoiStatsSchema = z.looseObject({
  roiIjk: MaskBboxXYZHalfOpenSchema,
  actualVoxelBounds: VoxelBounds3DSchema,
  clipped: z.boolean(),
  count: z.number().int().nonnegative(),
  min: z.number().finite().nullable(),
  max: z.number().finite().nullable(),
  mean: z.number().finite().nullable(),
  std: z.number().finite().nullable(),
  unit: z.string().min(1).nullable(),
  intensityUnit: z.string().min(1).nullable().optional(),
})

export type ImageSampleRoiStats = z.infer<typeof ImageSampleRoiStatsSchema>

export const ImageSampleOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  volume: ArtifactRefSchema,
  frameId: z.string().min(1),
  modality: z.string().min(1).max(32).nullable().optional(),
  unit: z.string().min(1).nullable(),
  intensityUnit: z.string().min(1).nullable().optional(),
  displayWindowLevelApplied: z.literal(false),
  samples: z.array(ImageSamplePointResultSchema),
  roiStats: ImageSampleRoiStatsSchema.optional(),
  runAccounting: ObservationRunAccountingSchema.optional(),
})

export type ImageSampleOutput = z.infer<typeof ImageSampleOutputSchema>

// --- Operation 4: segmentation.overlay ---

export const OverlayVisibleSegmentSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: z.string().min(1),
  colorRgb: RgbColorSchema,
  opacity: z.number().finite().min(0).max(1),
  hitPixelCount: z.number().int().nonnegative(),
})

export type OverlayVisibleSegment = z.infer<typeof OverlayVisibleSegmentSchema>

export const SegmentationOverlayInputSchema = z
  .looseObject({
    volume: ArtifactRefSchema.describe(
      "Pinned volume artifact reference ({ id, revision }).",
    ),
    segmentation: ArtifactRefSchema.describe(
      "Pinned segmentation artifact reference ({ id, revision }) on the same spatial grid.",
    ),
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
    runId: SafeIdSchema.optional(),
    parentStepId: SafeIdSchema.nullable().optional(),
    stepId: SafeIdSchema.optional(),
  })
  .superRefine((input, ctx) => {
    if (input.crop !== undefined && input.centerLPS !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'Cannot specify both "crop" and "centerLPS".',
      })
    }
    if (input.centerLPS === undefined && input.sliceIndex === undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'Field "sliceIndex" is required unless "centerLPS" is provided.',
      })
    }
    if (input.centerLPS !== undefined) {
      const hasSize = input.sizePx !== undefined
      const hasExtent = input.extentMm !== undefined
      if (hasSize === hasExtent) {
        ctx.addIssue({
          code: "custom",
          message:
            'When specifying "centerLPS", provide exactly one of "sizePx" or "extentMm".',
        })
      }
    }
  })

export type SegmentationOverlayInput = z.infer<
  typeof SegmentationOverlayInputSchema
>

export const SegmentationOverlayOutputSchema = SliceObservationSchema.extend({
  segmentation: ArtifactRefSchema,
  visibleSegments: z.array(OverlayVisibleSegmentSchema),
  hitCountsOnSlice: z.record(z.string(), z.number().int().nonnegative()),
  overlapPixelCount: z.number().int().nonnegative(),
})

export type SegmentationOverlayOutput = z.infer<
  typeof SegmentationOverlayOutputSchema
>

// --- Operation 5: viewer.snapshot ---

export const ViewerSnapshotInputSchema = z.looseObject({
  viewportId: SafeIdSchema.optional().describe(
    "Optional live browser viewport identifier.",
  ),
  sessionId: SafeIdSchema.optional().describe(
    "Optional live browser UI session identifier.",
  ),
  studyId: SafeIdSchema.optional().describe(
    "Optional study identifier bound to the live view session.",
  ),
  grantId: SafeIdSchema.optional().describe(
    "Optional explicit ViewShareGrant identifier to consume or verify.",
  ),
  expectedViewportRevision: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      "Optional expected viewportRevision to verify exact one-shot snapshot freshness.",
    ),
  forModelInference: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "When true, Core independently verifies modelPixelAccessAuthorized and allowedModelDestinations before returning image pixels.",
    ),
  modelDestination: SafeIdSchema.optional().describe(
    "Optional target model/provider destination identifier checked when forModelInference=true.",
  ),
})

export type ViewerSnapshotInput = z.infer<typeof ViewerSnapshotInputSchema>

export const ViewerSnapshotOutputSchema = SliceObservationSchema.extend({
  viewportId: SafeIdSchema,
  sessionId: SafeIdSchema,
  studyId: SafeIdSchema.optional(),
  sourceViewportRevision: z.number().int().nonnegative(),
  grantId: SafeIdSchema.optional(),
  shareMode: z.enum(["share_once", "follow_bound"]).optional(),
  grantConsumed: z.boolean().optional(),
  modelPixelAccessAuthorized: z.boolean().optional(),
  renderLayerOnly: z.literal(true).optional(),
  excludedUiChrome: z
    .array(
      z.enum([
        "activity_bar",
        "virtual_cursor",
        "hover_tooltips",
        "agent_presence_overlay",
      ]),
    )
    .optional(),
  visibleSegmentIds: z.array(SafeIdSchema).optional(),
  worldCrosshairLPS: Vec3Schema.optional(),
  zoom: z.number().finite().positive().optional(),
  panPx: z.tuple([z.number().finite(), z.number().finite()]).optional(),
  allowEditWrite: z.literal(false).optional(),
})

export type ViewerSnapshotOutput = z.infer<typeof ViewerSnapshotOutputSchema>

// --- Operation 6: image.overview (MS-40 / OBS-02.a Multi-Scale Overview) ---

export const VolumeOrientationMetadataSchema = z.looseObject({
  axisDirectionsLPS: z.tuple([Vec3Schema, Vec3Schema, Vec3Schema]),
  anatomicalOrientationCode: z.string().min(3).max(8),
  oblique: z.boolean(),
})
export type VolumeOrientationMetadata = z.infer<
  typeof VolumeOrientationMetadataSchema
>

export const OverviewSegmentBboxSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: z.string().min(1),
  voxelCount: z.number().int().nonnegative(),
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  physicalMinLPS: Vec3Schema.nullable(),
  physicalMaxLPS: Vec3Schema.nullable(),
  centroidLPS: Vec3Schema.nullable(),
})
export type OverviewSegmentBbox = z.infer<typeof OverviewSegmentBboxSchema>

export const ImageOverviewInputSchema = z.looseObject({
  volume: ArtifactRefSchema.describe(
    "Pinned volume artifact reference ({ id, revision }).",
  ),
  segmentation: ArtifactRefSchema.optional().describe(
    "Optional pinned segmentation artifact reference ({ id, revision }); segment bboxes and overlays are strictly filtered by principal allowedSegments.",
  ),
  segmentIds: z.array(SafeIdSchema).min(1).optional(),
  segmentColors: z.record(SafeIdSchema, RgbColorSchema).optional(),
  opacity: z.number().finite().min(0).max(1).default(0.45),
  plane: ObservationPlaneSchema.default("axial").describe(
    "Primary overview slice plane (axial, coronal, or sagittal).",
  ),
  representativeSliceIndex: z
    .number()
    .int()
    .optional()
    .describe("Optional representative slice index for the overview thumbnail (defaults to volume/segment midpoint)."),
  downsampleFactor: z
    .number()
    .int()
    .min(1)
    .max(16)
    .optional()
    .describe("Optional explicit integer downsample factor (>= 1) for the overview thumbnail."),
  sliceStride: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Optional explicit slice stride (>= 1) reporting coveredSliceIndices."),
  windowWidth: z.number().finite().positive().optional(),
  windowLevel: z.number().finite().optional(),
  rotateDeg: ObservationRotateDegSchema.default(0),
  flipHorizontal: z.boolean().default(false),
  flipVertical: z.boolean().default(false),
  flipX: z.boolean().optional(),
  flipY: z.boolean().optional(),
  providerDownsampleScale: z.number().finite().positive().max(1).default(1),
  runId: SafeIdSchema.optional().describe(
    "Optional active Research Run ID for per-run observation budget accounting and ledger recording.",
  ),
  parentStepId: SafeIdSchema.nullable().optional(),
  stepId: SafeIdSchema.optional(),
})
export type ImageOverviewInput = z.infer<typeof ImageOverviewInputSchema>

export const ImageOverviewOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  observationId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  volume: ArtifactRefSchema,
  segmentation: ArtifactRefSchema.optional(),
  samplingScale: z.literal("overview"),
  suitableForPreciseWrite: z.literal(false),
  isNativeResolution: z.boolean(),
  frameId: z.string().min(1),
  dimensionsXYZ: z.tuple([
    z.number().int().min(1),
    z.number().int().min(1),
    z.number().int().min(1),
  ]),
  spacingMm: Vec3Schema,
  orientation: VolumeOrientationMetadataSchema,
  physicalCoverageMinLPS: Vec3Schema,
  physicalCoverageMaxLPS: Vec3Schema,
  physicalExtentMm: Vec3Schema,
  plane: ObservationPlaneSchema,
  representativeSliceIndex: z.number().int(),
  downsampleFactor: z.number().int().min(1),
  sliceStride: z.number().int().min(1),
  coveredSliceIndices: z.array(z.number().int()),
  totalSlicesAlongPlane: z.number().int().min(1),
  segmentBoundingBoxes: z.array(OverviewSegmentBboxSchema),
  image: AssetRefSchema,
  mediaType: z.literal("image/png"),
  renderedWidthPx: z.number().int().min(1),
  renderedHeightPx: z.number().int().min(1),
  widthPx: z.number().int().min(1),
  heightPx: z.number().int().min(1),
  deliveredWidthPx: z.number().int().min(1),
  deliveredHeightPx: z.number().int().min(1),
  providerDownsampleRatio: z.number().finite().positive().max(1),
  providerDownsampleScale: z.number().finite().positive().max(1),
  pixelConvention: z.literal("zero-based pixel center"),
  originLPS: Vec3Schema,
  stepULPS: Vec3Schema,
  stepVLPS: Vec3Schema,
  transformsApplied: ObservationTransformsAppliedSchema,
  windowWidth: z.number().finite().positive(),
  windowLevel: z.number().finite(),
  observationViewState: ObservationViewStateSchema,
  runAccounting: ObservationRunAccountingSchema.optional(),
  redaction: ObservationRedactionSchema,
})
export type ImageOverviewOutput = z.infer<typeof ImageOverviewOutputSchema>

// --- Operation 7: image.montage (MS-40 / OBS-02.a Multi-Slice Montage) ---

export const MontagePixelRectSchema = z.looseObject({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  width: z.number().int().min(1),
  height: z.number().int().min(1),
})
export type MontagePixelRect = z.infer<typeof MontagePixelRectSchema>

export const MontageTileTransformSchema = z.looseObject({
  flipHorizontal: z.boolean(),
  flipVertical: z.boolean(),
  flipX: z.boolean(),
  flipY: z.boolean(),
  rotateDeg: ObservationRotateDegSchema,
  zoom: z.number().finite().positive(),
  scaleFactor: z.number().finite().positive(),
  downsampleFactor: z.number().finite().positive(),
  cropOriginPx: z.tuple([z.number().int(), z.number().int()]),
  providerDownsampleScale: z.number().finite().positive().max(1),
})
export type MontageTileTransform = z.infer<typeof MontageTileTransformSchema>

export const MontageTileSchema = z.looseObject({
  tileIndex: z.number().int().nonnegative(),
  row: z.number().int().nonnegative(),
  col: z.number().int().nonnegative(),
  pixelRect: MontagePixelRectSchema,
  renderedPixelRect: MontagePixelRectSchema,
  plane: ObservationPlaneSchema,
  sliceIndex: z.number().int(),
  missingFrame: z.boolean(),
  clipped: z.boolean(),
  actualVoxelBounds: VoxelBounds3DSchema,
  requestedVoxelBounds: VoxelBounds3DSchema,
  pixelConvention: z.literal("zero-based pixel center"),
  originLPS: Vec3Schema,
  stepULPS: Vec3Schema,
  stepVLPS: Vec3Schema,
  transformApplied: MontageTileTransformSchema,
  suitableForPreciseWrite: z.boolean(),
  isNativeResolution: z.boolean(),
})
export type MontageTile = z.infer<typeof MontageTileSchema>

export const ImageMontageInputSchema = z
  .looseObject({
    volume: ArtifactRefSchema.describe(
      "Pinned volume artifact reference ({ id, revision }).",
    ),
    segmentation: ArtifactRefSchema.optional().describe(
      "Optional pinned segmentation overlay filtered strictly by principal allowedSegments.",
    ),
    segmentIds: z.array(SafeIdSchema).min(1).optional(),
    segmentColors: z.record(SafeIdSchema, RgbColorSchema).optional(),
    opacity: z.number().finite().min(0).max(1).default(0.45),
    plane: ObservationPlaneSchema.default("axial"),
    sliceIndices: z
      .array(z.number().int())
      .min(1)
      .max(DEFAULT_MAX_MONTAGE_TILES)
      .optional()
      .describe("Explicit ordered list of slice indices to render in the montage."),
    startSlice: z
      .number()
      .int()
      .optional()
      .describe("Starting slice index when specifying startSlice + count (+ optional stride)."),
    count: z
      .number()
      .int()
      .min(1)
      .max(DEFAULT_MAX_MONTAGE_TILES)
      .optional()
      .describe("Number of slices to render starting at startSlice."),
    stride: z
      .number()
      .int()
      .min(1)
      .default(1)
      .describe("Slice step stride when using startSlice + count."),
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
    runId: SafeIdSchema.optional().describe(
      "Optional active Research Run ID for per-run observation budget accounting and ledger recording.",
    ),
    parentStepId: SafeIdSchema.nullable().optional(),
    stepId: SafeIdSchema.optional(),
  })
  .superRefine((input, ctx) => {
    const hasExplicit = input.sliceIndices !== undefined
    const hasRange = input.startSlice !== undefined || input.count !== undefined
    if (hasExplicit === hasRange) {
      ctx.addIssue({
        code: "custom",
        message:
          'Specify either "sliceIndices" OR "startSlice" + "count" (not both).',
      })
      return
    }
    if (hasRange && (input.startSlice === undefined || input.count === undefined)) {
      ctx.addIssue({
        code: "custom",
        message: 'Both "startSlice" and "count" are required when specifying a slice range.',
      })
    }
    if (input.crop !== undefined && input.centerLPS !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'Cannot specify both "crop" and "centerLPS".',
      })
    }
    if (input.centerLPS !== undefined) {
      const hasSize = input.sizePx !== undefined
      const hasExtent = input.extentMm !== undefined
      if (hasSize === hasExtent) {
        ctx.addIssue({
          code: "custom",
          message:
            'When specifying "centerLPS", provide exactly one of "sizePx" or "extentMm".',
        })
      }
    }
    const tileCount = input.sliceIndices?.length ?? input.count ?? 0
    if (
      input.columns !== undefined &&
      input.rows !== undefined &&
      input.columns * input.rows < tileCount
    ) {
      ctx.addIssue({
        code: "custom",
        message: `Montage grid ${input.columns}x${input.rows} cannot hold ${tileCount} tiles.`,
      })
    }
  })
export type ImageMontageInput = z.infer<typeof ImageMontageInputSchema>

export const ImageMontageOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  observationId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  volume: ArtifactRefSchema,
  segmentation: ArtifactRefSchema.optional(),
  samplingScale: z.literal("montage"),
  image: AssetRefSchema,
  mediaType: z.literal("image/png"),
  plane: ObservationPlaneSchema,
  columns: z.number().int().min(1),
  rows: z.number().int().min(1),
  gutterPx: z.number().int().nonnegative(),
  tileCount: z.number().int().min(1),
  validTileCount: z.number().int().nonnegative(),
  missingFrameCount: z.number().int().nonnegative(),
  sliceIndices: z.array(z.number().int()),
  stride: z.number().int().min(1).nullable(),
  renderedWidthPx: z.number().int().min(1),
  renderedHeightPx: z.number().int().min(1),
  widthPx: z.number().int().min(1),
  heightPx: z.number().int().min(1),
  deliveredWidthPx: z.number().int().min(1),
  deliveredHeightPx: z.number().int().min(1),
  providerDownsampleRatio: z.number().finite().positive().max(1),
  providerDownsampleScale: z.number().finite().positive().max(1),
  downsampleFactor: z.number().int().min(1),
  windowWidth: z.number().finite().positive(),
  windowLevel: z.number().finite(),
  frameId: z.string().min(1),
  suitableForPreciseWrite: z.boolean(),
  isNativeResolution: z.boolean(),
  tiles: z.array(MontageTileSchema).min(1),
  visibleSegments: z.array(OverlayVisibleSegmentSchema).optional(),
  observationViewState: ObservationViewStateSchema,
  runAccounting: ObservationRunAccountingSchema.optional(),
  redaction: ObservationRedactionSchema,
})
export type ImageMontageOutput = z.infer<typeof ImageMontageOutputSchema>

// --- Python Worker Observation Protocol Schemas ---

export const WorkerObsVolumeSpecSchema = z.looseObject({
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
  intensityUnit: z.string().min(1).nullable().optional(),
  modality: z.string().min(1).max(32).nullable().optional(),
  displayWindow: NiftiDisplayWindowSchema.optional(),
})

export type WorkerObsVolumeSpec = z.infer<typeof WorkerObsVolumeSpecSchema>

export const WorkerObsSegmentSpecSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: z.string().min(1),
  checkpointManifest: MaskCheckpointManifestSchema,
  checkpointPayloadPath: z.string().min(1).nullable(),
  colorRgb: RgbColorSchema.optional(),
})

export type WorkerObsSegmentSpec = z.infer<typeof WorkerObsSegmentSpecSchema>

export const WorkerObsRenderDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  stagedPngFileName: z.string().min(1),
  pngSha256: Sha256HexSchema,
  pngByteLength: z.number().int().positive(),
  mediaType: z.literal("image/png"),
  widthPx: z.number().int().min(1),
  heightPx: z.number().int().min(1),
  renderedWidthPx: z.number().int().min(1).optional(),
  renderedHeightPx: z.number().int().min(1).optional(),
  deliveredWidthPx: z.number().int().min(1).optional(),
  deliveredHeightPx: z.number().int().min(1).optional(),
  providerDownsampleRatio: z.number().finite().positive().max(1).optional(),
  providerDownsampleScale: z.number().finite().positive().max(1).optional(),
  downsampleFactor: z.number().finite().positive().optional(),
  isNativeResolution: z.boolean().optional(),
  suitableForPreciseWrite: z.boolean().optional(),
  cropBoundsPx: ObservationCrop2DSchema.optional(),
  cropBoundsIjk: MaskBboxXYZHalfOpenSchema.optional(),
  pixelConvention: z.literal("zero-based pixel center"),
  originLPS: Vec3Schema,
  stepULPS: Vec3Schema,
  stepVLPS: Vec3Schema,
  plane: ObservationPlaneSchema,
  sliceIndex: z.number().int(),
  actualVoxelBounds: VoxelBounds3DSchema,
  requestedVoxelBounds: VoxelBounds3DSchema,
  clipped: z.boolean(),
  missingFrameFlag: z.boolean(),
  transformsApplied: ObservationTransformsAppliedSchema,
  windowWidth: z.number().finite().positive(),
  windowLevel: z.number().finite(),
  modality: z.string().min(1).max(32).nullable().optional(),
  intensityUnit: z.string().min(1).nullable().optional(),
  windowSource: z.string().min(1).optional(),
  frameId: z.string().min(1),
})

export type WorkerObsRenderData = z.infer<typeof WorkerObsRenderDataSchema>

export const WorkerImageSlicePayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  volume: WorkerObsVolumeSpecSchema,
  outputDir: z.string().min(1),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  plane: ObservationPlaneSchema,
  sliceIndex: z.number().int(),
  windowWidth: z.number().finite().positive().optional(),
  windowLevel: z.number().finite().optional(),
  rotateDeg: ObservationRotateDegSchema.default(0),
  flipHorizontal: z.boolean().default(false),
  flipVertical: z.boolean().default(false),
  scaleFactor: z.number().finite().positive().default(1),
  downsampleFactor: z.number().int().min(1).max(16).default(1),
  providerDownsampleScale: z.number().finite().positive().max(1).default(1),
  allowMissingFrame: z.boolean().default(false),
  maxPixels: z.number().int().positive().optional(),
  maxScaleFactor: z.number().finite().positive().optional(),
})

export type WorkerImageSlicePayload = z.infer<typeof WorkerImageSlicePayloadSchema>

export const WorkerImageSliceRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("image.slice"),
  payload: WorkerImageSlicePayloadSchema,
})

export const WorkerImageSliceResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("image.slice"),
  result: WorkerObsRenderDataSchema,
})

export const WorkerImageCropPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  volume: WorkerObsVolumeSpecSchema,
  outputDir: z.string().min(1),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  plane: ObservationPlaneSchema,
  sliceIndex: z.number().int().optional(),
  crop: ObservationCrop2DSchema.optional(),
  centerLPS: Vec3Schema.optional(),
  sizePx: PositiveIntSizePairSchema.optional(),
  extentMm: PositiveSizePairSchema.optional(),
  windowWidth: z.number().finite().positive().optional(),
  windowLevel: z.number().finite().optional(),
  rotateDeg: ObservationRotateDegSchema.default(0),
  flipHorizontal: z.boolean().default(false),
  flipVertical: z.boolean().default(false),
  scaleFactor: z.number().finite().positive().default(1),
  downsampleFactor: z.number().int().min(1).max(16).default(1),
  providerDownsampleScale: z.number().finite().positive().max(1).default(1),
  allowMissingFrame: z.boolean().default(false),
  maxPixels: z.number().int().positive().optional(),
  maxScaleFactor: z.number().finite().positive().optional(),
})

export type WorkerImageCropPayload = z.infer<typeof WorkerImageCropPayloadSchema>

export const WorkerImageCropRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("image.crop"),
  payload: WorkerImageCropPayloadSchema,
})

export const WorkerImageCropResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("image.crop"),
  result: WorkerObsRenderDataSchema,
})

export const WorkerImageSamplePayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  volume: WorkerObsVolumeSpecSchema,
  allowedInputRoot: z.string().min(1).optional(),
  pointsLPS: z.array(Vec3Schema).optional(),
  voxelsIjk: z
    .array(z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]))
    .optional(),
  roiIjk: MaskBboxXYZHalfOpenSchema.optional(),
  maxSamplePoints: z.number().int().positive().optional(),
  maxRoiVoxels: z.number().int().positive().optional(),
})

export type WorkerImageSamplePayload = z.infer<
  typeof WorkerImageSamplePayloadSchema
>

export const WorkerImageSampleDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  frameId: z.string().min(1),
  modality: z.string().min(1).max(32).nullable().optional(),
  unit: z.string().min(1).nullable(),
  intensityUnit: z.string().min(1).nullable().optional(),
  displayWindowLevelApplied: z.literal(false),
  samples: z.array(ImageSamplePointResultSchema),
  roiStats: ImageSampleRoiStatsSchema.optional(),
})

export type WorkerImageSampleData = z.infer<typeof WorkerImageSampleDataSchema>

export const WorkerImageSampleRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("image.sample"),
  payload: WorkerImageSamplePayloadSchema,
})

export const WorkerImageSampleResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("image.sample"),
  result: WorkerImageSampleDataSchema,
})

export const WorkerSegmentationOverlayPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  volume: WorkerObsVolumeSpecSchema,
  segmentationGrid: RegularGridSchema,
  segments: z.array(WorkerObsSegmentSpecSchema),
  outputDir: z.string().min(1),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  plane: ObservationPlaneSchema,
  sliceIndex: z.number().int().optional(),
  crop: ObservationCrop2DSchema.optional(),
  centerLPS: Vec3Schema.optional(),
  sizePx: PositiveIntSizePairSchema.optional(),
  extentMm: PositiveSizePairSchema.optional(),
  opacity: z.number().finite().min(0).max(1).default(0.45),
  windowWidth: z.number().finite().positive().optional(),
  windowLevel: z.number().finite().optional(),
  rotateDeg: ObservationRotateDegSchema.default(0),
  flipHorizontal: z.boolean().default(false),
  flipVertical: z.boolean().default(false),
  scaleFactor: z.number().finite().positive().default(1),
  downsampleFactor: z.number().int().min(1).max(16).default(1),
  providerDownsampleScale: z.number().finite().positive().max(1).default(1),
  allowMissingFrame: z.boolean().default(false),
  maxPixels: z.number().int().positive().optional(),
  maxScaleFactor: z.number().finite().positive().optional(),
})

export type WorkerSegmentationOverlayPayload = z.infer<
  typeof WorkerSegmentationOverlayPayloadSchema
>

export const WorkerSegmentationOverlayDataSchema =
  WorkerObsRenderDataSchema.extend({
    visibleSegments: z.array(OverlayVisibleSegmentSchema),
    hitCountsOnSlice: z.record(z.string(), z.number().int().nonnegative()),
    overlapPixelCount: z.number().int().nonnegative(),
  })

export type WorkerSegmentationOverlayData = z.infer<
  typeof WorkerSegmentationOverlayDataSchema
>

export const WorkerSegmentationOverlayRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("segmentation.overlay"),
  payload: WorkerSegmentationOverlayPayloadSchema,
})

export const WorkerSegmentationOverlayResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("segmentation.overlay"),
  result: WorkerSegmentationOverlayDataSchema,
})

// --- Worker Protocol: image.overview ---

export const WorkerImageOverviewPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  volume: WorkerObsVolumeSpecSchema,
  segmentationGrid: RegularGridSchema.optional(),
  segments: z.array(WorkerObsSegmentSpecSchema).optional(),
  outputDir: z.string().min(1),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  plane: ObservationPlaneSchema.default("axial"),
  representativeSliceIndex: z.number().int().optional(),
  downsampleFactor: z.number().int().min(1).max(16).optional(),
  sliceStride: z.number().int().min(1).optional(),
  opacity: z.number().finite().min(0).max(1).default(0.45),
  windowWidth: z.number().finite().positive().optional(),
  windowLevel: z.number().finite().optional(),
  rotateDeg: ObservationRotateDegSchema.default(0),
  flipHorizontal: z.boolean().default(false),
  flipVertical: z.boolean().default(false),
  providerDownsampleScale: z.number().finite().positive().max(1).default(1),
  maxPixels: z.number().int().positive().optional(),
})
export type WorkerImageOverviewPayload = z.infer<
  typeof WorkerImageOverviewPayloadSchema
>

export const WorkerImageOverviewDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  stagedPngFileName: z.string().min(1),
  pngSha256: Sha256HexSchema,
  pngByteLength: z.number().int().positive(),
  mediaType: z.literal("image/png"),
  frameId: z.string().min(1),
  dimensionsXYZ: z.tuple([
    z.number().int().min(1),
    z.number().int().min(1),
    z.number().int().min(1),
  ]),
  spacingMm: Vec3Schema,
  orientation: VolumeOrientationMetadataSchema,
  physicalCoverageMinLPS: Vec3Schema,
  physicalCoverageMaxLPS: Vec3Schema,
  physicalExtentMm: Vec3Schema,
  plane: ObservationPlaneSchema,
  representativeSliceIndex: z.number().int(),
  downsampleFactor: z.number().int().min(1),
  sliceStride: z.number().int().min(1),
  coveredSliceIndices: z.array(z.number().int()),
  totalSlicesAlongPlane: z.number().int().min(1),
  segmentBoundingBoxes: z.array(OverviewSegmentBboxSchema),
  renderedWidthPx: z.number().int().min(1),
  renderedHeightPx: z.number().int().min(1),
  widthPx: z.number().int().min(1),
  heightPx: z.number().int().min(1),
  deliveredWidthPx: z.number().int().min(1),
  deliveredHeightPx: z.number().int().min(1),
  providerDownsampleRatio: z.number().finite().positive().max(1),
  providerDownsampleScale: z.number().finite().positive().max(1),
  pixelConvention: z.literal("zero-based pixel center"),
  originLPS: Vec3Schema,
  stepULPS: Vec3Schema,
  stepVLPS: Vec3Schema,
  transformsApplied: ObservationTransformsAppliedSchema,
  windowWidth: z.number().finite().positive(),
  windowLevel: z.number().finite(),
  isNativeResolution: z.boolean(),
  suitableForPreciseWrite: z.literal(false),
})
export type WorkerImageOverviewData = z.infer<
  typeof WorkerImageOverviewDataSchema
>

export const WorkerImageOverviewRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("image.overview"),
  payload: WorkerImageOverviewPayloadSchema,
})

export const WorkerImageOverviewResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("image.overview"),
  result: WorkerImageOverviewDataSchema,
})

// --- Worker Protocol: image.montage ---

export const WorkerImageMontagePayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  volume: WorkerObsVolumeSpecSchema,
  segmentationGrid: RegularGridSchema.optional(),
  segments: z.array(WorkerObsSegmentSpecSchema).optional(),
  outputDir: z.string().min(1),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  plane: ObservationPlaneSchema,
  sliceIndices: z.array(z.number().int()).min(1).max(DEFAULT_MAX_MONTAGE_TILES),
  stride: z.number().int().min(1).nullable().optional(),
  columns: z.number().int().min(1).max(16).optional(),
  rows: z.number().int().min(1).max(16).optional(),
  gutterPx: z.number().int().min(0).max(32).default(0),
  crop: ObservationCrop2DSchema.optional(),
  centerLPS: Vec3Schema.optional(),
  sizePx: PositiveIntSizePairSchema.optional(),
  extentMm: PositiveSizePairSchema.optional(),
  opacity: z.number().finite().min(0).max(1).default(0.45),
  windowWidth: z.number().finite().positive().optional(),
  windowLevel: z.number().finite().optional(),
  rotateDeg: ObservationRotateDegSchema.default(0),
  flipHorizontal: z.boolean().default(false),
  flipVertical: z.boolean().default(false),
  scaleFactor: z.number().finite().positive().default(1),
  downsampleFactor: z.number().int().min(1).max(16).default(1),
  providerDownsampleScale: z.number().finite().positive().max(1).default(1),
  allowMissingFrames: z.boolean().default(true),
  maxPixels: z.number().int().positive().optional(),
  maxScaleFactor: z.number().finite().positive().optional(),
})
export type WorkerImageMontagePayload = z.infer<
  typeof WorkerImageMontagePayloadSchema
>

export const WorkerImageMontageDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  stagedPngFileName: z.string().min(1),
  pngSha256: Sha256HexSchema,
  pngByteLength: z.number().int().positive(),
  mediaType: z.literal("image/png"),
  plane: ObservationPlaneSchema,
  columns: z.number().int().min(1),
  rows: z.number().int().min(1),
  gutterPx: z.number().int().nonnegative(),
  tileCount: z.number().int().min(1),
  validTileCount: z.number().int().nonnegative(),
  missingFrameCount: z.number().int().nonnegative(),
  sliceIndices: z.array(z.number().int()),
  stride: z.number().int().min(1).nullable(),
  renderedWidthPx: z.number().int().min(1),
  renderedHeightPx: z.number().int().min(1),
  widthPx: z.number().int().min(1),
  heightPx: z.number().int().min(1),
  deliveredWidthPx: z.number().int().min(1),
  deliveredHeightPx: z.number().int().min(1),
  providerDownsampleRatio: z.number().finite().positive().max(1),
  providerDownsampleScale: z.number().finite().positive().max(1),
  downsampleFactor: z.number().int().min(1),
  windowWidth: z.number().finite().positive(),
  windowLevel: z.number().finite(),
  frameId: z.string().min(1),
  suitableForPreciseWrite: z.boolean(),
  isNativeResolution: z.boolean(),
  tiles: z.array(MontageTileSchema).min(1),
  visibleSegments: z.array(OverlayVisibleSegmentSchema).optional(),
})
export type WorkerImageMontageData = z.infer<
  typeof WorkerImageMontageDataSchema
>

export const WorkerImageMontageRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("image.montage"),
  payload: WorkerImageMontagePayloadSchema,
})

export const WorkerImageMontageResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("image.montage"),
  result: WorkerImageMontageDataSchema,
})
