import { z } from "zod"
import { Sha256HexSchema } from "./dicom-decode.js"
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
})
export type ObservationTransformsApplied = z.infer<
  typeof ObservationTransformsAppliedSchema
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

export const SliceObservationSchema = z.looseObject({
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
  frameId: z.string().min(1),
  sourceViewportRevision: z.number().int().nonnegative().optional(),
  redaction: ObservationRedactionSchema,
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
  scaleFactor: z
    .number()
    .finite()
    .positive()
    .default(1)
    .describe("Positive output scale factor applied with exact pixel-center affine adjustment."),
  allowMissingFrame: z
    .boolean()
    .default(false)
    .describe(
      "When true, an out-of-range sliceIndex returns a blank PNG with missingFrameFlag=true instead of INVALID_ARGUMENT.",
    ),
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
    sizePx: PositiveIntSizePairSchema.optional().describe(
      "Native-plane ROI size [widthPx, heightPx] around centerLPS.",
    ),
    extentMm: PositiveSizePairSchema.optional().describe(
      "Physical ROI extent [widthMm, heightMm] around centerLPS.",
    ),
    windowWidth: z.number().finite().positive().optional(),
    windowLevel: z.number().finite().optional(),
    rotateDeg: ObservationRotateDegSchema.default(0),
    flipHorizontal: z.boolean().default(false),
    flipVertical: z.boolean().default(false),
    scaleFactor: z.number().finite().positive().default(1),
    allowMissingFrame: z.boolean().default(false),
  })
  .superRefine((input, ctx) => {
    const hasCrop = input.crop !== undefined
    const hasCenter = input.centerLPS !== undefined
    if (hasCrop === hasCenter) {
      ctx.addIssue({
        code: "custom",
        message: 'Specify exactly one of "crop" or "centerLPS".',
      })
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
  rescaleSlope: z.number().finite().nullable(),
  rescaleIntercept: z.number().finite().nullable(),
  unit: z.string().min(1).nullable(),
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
})

export type ImageSampleRoiStats = z.infer<typeof ImageSampleRoiStatsSchema>

export const ImageSampleOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  volume: ArtifactRefSchema,
  frameId: z.string().min(1),
  unit: z.string().min(1).nullable(),
  displayWindowLevelApplied: z.literal(false),
  samples: z.array(ImageSamplePointResultSchema),
  roiStats: ImageSampleRoiStatsSchema.optional(),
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
    scaleFactor: z.number().finite().positive().default(1),
    allowMissingFrame: z.boolean().default(false),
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
})

export type ViewerSnapshotInput = z.infer<typeof ViewerSnapshotInputSchema>

export const ViewerSnapshotOutputSchema = SliceObservationSchema.extend({
  viewportId: SafeIdSchema,
  sessionId: SafeIdSchema,
  sourceViewportRevision: z.number().int().nonnegative(),
})

export type ViewerSnapshotOutput = z.infer<typeof ViewerSnapshotOutputSchema>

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
  unit: z.string().min(1).nullable(),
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
