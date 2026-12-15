import { z } from "zod"
import { SafeRelativePathSchema, Sha256HexSchema } from "./dicom-decode.js"
import {
  MaskBboxXYZHalfOpenSchema,
  MaskCheckpointManifestSchema,
  SafePublicStringSchema,
} from "./mask-checkpoint.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
} from "./spatial.js"
import { SafeIdSchema } from "./store.js"

// --- Spatial Compute Constants (MS-27 / SP-01.a) ---

export const SPATIAL_VOLUME_ALGORITHM_ID =
  "spatial.volume.binary-voxel-count" as const
export const SPATIAL_VOLUME_ALGORITHM_VERSION = "1.0.0" as const
export const SPATIAL_VOLUME_DEFINITION =
  "count(mask > 0) * abs(det(voxelToWorld[0:3,0:3])) mm^3; mL = mm^3 / 1000" as const
export const SPATIAL_VOLUME_TOLERANCE_MM3 = 1e-6 as const

// --- Public Operation Input Schema: spatial.volume ---

export const SpatialVolumeInputSchema = z
  .looseObject({
    schemaVersion: z
      .literal(SCHEMA_VERSION)
      .optional()
      .default(SCHEMA_VERSION)
      .describe("Contract schema version (1)."),
    segmentation: ArtifactRefSchema.describe(
      "Pinned segmentation artifact reference ({ id, revision }).",
    ),
    segmentId: SafeIdSchema.optional().describe(
      "Optional single segmentId to measure. Cannot be combined with segmentIds.",
    ),
    segmentIds: z
      .array(SafeIdSchema)
      .min(1)
      .max(256)
      .optional()
      .describe(
        "Optional list of segmentIds to measure independently. If omitted (along with segmentId), all segments in the segmentation are measured independently.",
      ),
    name: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("Optional human-readable display name for the derived measurement artifact."),
    measurementArtifactId: SafeIdSchema.optional().describe(
      "Optional explicit artifact ID for the derived measurement artifact.",
    ),
  })
  .superRefine((input, ctx) => {
    if (input.segmentId !== undefined && input.segmentIds !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["segmentIds"],
        message: 'Specify either "segmentId" or "segmentIds", not both.',
      })
    }
    if (input.segmentIds !== undefined) {
      const seen = new Set<string>()
      for (let i = 0; i < input.segmentIds.length; i += 1) {
        const id = input.segmentIds[i]
        if (seen.has(id)) {
          ctx.addIssue({
            code: "custom",
            path: ["segmentIds", i],
            message: `Duplicate segmentId "${id}" in segmentIds.`,
          })
        }
        seen.add(id)
      }
    }
  })

export type SpatialVolumeInput = z.infer<typeof SpatialVolumeInputSchema>

// --- Per-Segment Measurement Result Schema ---

export const SpatialVolumeSegmentResultSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  voxelCount: z.number().int().nonnegative(),
  voxelVolumeMm3: z.number().finite().positive(),
  affineDeterminant: z.number().finite(),
  volumeMm3: z.number().finite().nonnegative(),
  volumeMl: z.number().finite().nonnegative(),
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  isEmpty: z.boolean(),
  sourceCheckpointAssetId: SafeIdSchema.nullable(),
  sourceLogicalMaskSha256: Sha256HexSchema,
})

export type SpatialVolumeSegmentResult = z.infer<
  typeof SpatialVolumeSegmentResultSchema
>

// --- Derived Measurement Artifact Payload Schema (kind: "measurement") ---

export const MeasurementPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("measurement"),
  measurementKind: z.literal("spatial.volume"),
  sourceSegmentation: ArtifactRefSchema,
  sourceSegmentationContentSha256: Sha256HexSchema,
  sourceSegmentationLogicalDigestSha256: Sha256HexSchema,
  grid: RegularGridSchema,
  algorithmId: z.literal(SPATIAL_VOLUME_ALGORITHM_ID),
  algorithmVersion: z.literal(SPATIAL_VOLUME_ALGORITHM_VERSION),
  definition: z.literal(SPATIAL_VOLUME_DEFINITION),
  toleranceMm3: z.number().finite().positive(),
  overlapPolicy: z.literal("independent-per-segment"),
  affineDeterminant: z.number().finite(),
  voxelVolumeMm3: z.number().finite().positive(),
  segments: z.array(SpatialVolumeSegmentResultSchema).min(1),
  totalMeasuredSegments: z.number().int().min(1),
  computedAt: z.iso.datetime(),
})

export type MeasurementPayload = z.infer<typeof MeasurementPayloadSchema>

// --- Public Operation Output Schema: spatial.volume ---

export const SpatialVolumeOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  measurement: ArtifactRefSchema,
  measurementAsset: AssetRefSchema,
  sourceSegmentation: ArtifactRefSchema,
  sourceSegmentationContentSha256: Sha256HexSchema,
  sourceSegmentationLogicalDigestSha256: Sha256HexSchema,
  grid: RegularGridSchema,
  algorithmId: z.literal(SPATIAL_VOLUME_ALGORITHM_ID),
  algorithmVersion: z.literal(SPATIAL_VOLUME_ALGORITHM_VERSION),
  definition: z.literal(SPATIAL_VOLUME_DEFINITION),
  toleranceMm3: z.number().finite().positive(),
  overlapPolicy: z.literal("independent-per-segment"),
  affineDeterminant: z.number().finite(),
  voxelVolumeMm3: z.number().finite().positive(),
  segments: z.array(SpatialVolumeSegmentResultSchema).min(1),
  totalMeasuredSegments: z.number().int().min(1),
  computedAt: z.iso.datetime(),
})

export type SpatialVolumeOutput = z.infer<typeof SpatialVolumeOutputSchema>

// --- Python Worker Protocol Contracts: spatial.volume ---

export const WorkerSpatialVolumeSegmentInputSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  segmentationType: z.string().min(1),
  maskRepresentation: z.string().min(1).optional(),
  checkpointAssetId: SafeIdSchema.nullable(),
  checkpointPayloadPath: z.string().min(1).nullable(),
  checkpointManifest: MaskCheckpointManifestSchema,
  sourceLogicalMaskSha256: Sha256HexSchema,
})

export type WorkerSpatialVolumeSegmentInput = z.infer<
  typeof WorkerSpatialVolumeSegmentInputSchema
>

export const WorkerSpatialVolumePayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  sourceSegmentation: ArtifactRefSchema,
  grid: RegularGridSchema,
  segmentationType: z.string().min(1),
  segments: z.array(WorkerSpatialVolumeSegmentInputSchema).min(1).max(256),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
})

export type WorkerSpatialVolumePayload = z.infer<
  typeof WorkerSpatialVolumePayloadSchema
>

export const WorkerSpatialVolumeDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  algorithmId: z.literal(SPATIAL_VOLUME_ALGORITHM_ID),
  algorithmVersion: z.literal(SPATIAL_VOLUME_ALGORITHM_VERSION),
  definition: z.literal(SPATIAL_VOLUME_DEFINITION),
  toleranceMm3: z.number().finite().positive(),
  overlapPolicy: z.literal("independent-per-segment"),
  affineDeterminant: z.number().finite(),
  voxelVolumeMm3: z.number().finite().positive(),
  segments: z.array(SpatialVolumeSegmentResultSchema).min(1),
  totalMeasuredSegments: z.number().int().min(1),
  computedAt: z.iso.datetime(),
  stagedResultFileName: SafeRelativePathSchema,
  stagedResultSha256: Sha256HexSchema,
  stagedResultByteLength: z.number().int().positive(),
})

export type WorkerSpatialVolumeData = z.infer<
  typeof WorkerSpatialVolumeDataSchema
>

export const WorkerSpatialVolumeRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("spatial.volume"),
  payload: WorkerSpatialVolumePayloadSchema,
})

export type WorkerSpatialVolumeRequest = z.infer<
  typeof WorkerSpatialVolumeRequestSchema
>

export const WorkerSpatialVolumeResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("spatial.volume"),
  result: WorkerSpatialVolumeDataSchema,
})

export type WorkerSpatialVolumeResponse = z.infer<
  typeof WorkerSpatialVolumeResponseSchema
>
