import { z } from "zod"
import { containsLocalFilesystemPath } from "./paths.js"

export const SCHEMA_VERSION = 1 as const
export const SPATIAL_SCHEMA_VERSION = SCHEMA_VERSION
export const AFFINE_SINGULARITY_EPSILON = 1e-12
export const AFFINE_BOTTOM_ROW_EPSILON = 1e-12
export const DEFAULT_GEOMETRY_TOLERANCE_MM = 1e-4

export type SpatialErrorCode =
  | "INVALID_ARGUMENT"
  | "SPATIAL_MISMATCH"
  | "UNSUPPORTED_SCHEMA_VERSION"
  | "LIMIT_EXCEEDED"

export interface SchemaVersionCheckSuccess {
  ok: true
  schemaVersion: typeof SPATIAL_SCHEMA_VERSION
}

export interface SchemaVersionCheckFailure {
  ok: false
  code: "INVALID_ARGUMENT" | "UNSUPPORTED_SCHEMA_VERSION"
  message: string
  details: Record<string, unknown>
  suggestions: string[]
}

export type SchemaVersionCheckResult =
  | SchemaVersionCheckSuccess
  | SchemaVersionCheckFailure

/**
 * Inspect `schemaVersion` before full payload validation so breaking versions
 * fail explicitly with `UNSUPPORTED_SCHEMA_VERSION` and migration guidance.
 *
 * Forward-compatibility contract (D02 / AC-4):
 * - Readers accept unknown additive fields on `schemaVersion: 1` payloads (`z.looseObject`).
 * - Breaking versions (`schemaVersion !== 1`) are rejected with `UNSUPPORTED_SCHEMA_VERSION`.
 * - Outputs always emit canonical `schemaVersion: 1` structures.
 */
export function checkSchemaVersion(
  input: unknown,
  supportedVersion: number = SPATIAL_SCHEMA_VERSION,
): SchemaVersionCheckResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      message: "Versioned contract payload must be a JSON object.",
      details: { expectedType: "object" },
      suggestions: [
        `Provide a JSON object with schemaVersion: ${supportedVersion}.`,
      ],
    }
  }

  const record = input as Record<string, unknown>
  const version = record.schemaVersion
  if (
    typeof version !== "number" ||
    !Number.isFinite(version) ||
    !Number.isInteger(version)
  ) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      message: "Contract payload is missing a valid integer schemaVersion.",
      details: { supportedSchemaVersion: supportedVersion },
      suggestions: [`Set schemaVersion to ${supportedVersion}.`],
    }
  }

  if (version !== supportedVersion) {
    return {
      ok: false,
      code: "UNSUPPORTED_SCHEMA_VERSION",
      message: `Unsupported schemaVersion ${version}; this runtime supports schemaVersion ${supportedVersion}.`,
      details: {
        receivedSchemaVersion: version,
        supportedSchemaVersion: supportedVersion,
      },
      suggestions: [
        `Migrate the payload to schemaVersion ${supportedVersion} or upgrade the runtime to a version supporting schemaVersion ${version}.`,
      ],
    }
  }

  return { ok: true, schemaVersion: SPATIAL_SCHEMA_VERSION }
}

function hasForbiddenPath(value: string): boolean {
  return containsLocalFilesystemPath(value) || value.includes("..")
}

export function linear3x3Determinant(matrix: readonly number[]): number {
  const a00 = matrix[0]
  const a01 = matrix[1]
  const a02 = matrix[2]
  const a10 = matrix[4]
  const a11 = matrix[5]
  const a12 = matrix[6]
  const a20 = matrix[8]
  const a21 = matrix[9]
  const a22 = matrix[10]

  return (
    a00 * (a11 * a22 - a12 * a21) -
    a01 * (a10 * a22 - a12 * a20) +
    a02 * (a10 * a21 - a11 * a20)
  )
}

export const Vec3Schema = z.tuple([
  z.number().finite(),
  z.number().finite(),
  z.number().finite(),
])

export type Vec3 = z.infer<typeof Vec3Schema>

export const DimensionsXYZSchema = z.tuple([
  z.number().int().min(1),
  z.number().int().min(1),
  z.number().int().min(1),
])

export type DimensionsXYZ = z.infer<typeof DimensionsXYZSchema>

export const DimensionsZYXSchema = z.tuple([
  z.number().int().min(1),
  z.number().int().min(1),
  z.number().int().min(1),
])

export type DimensionsZYX = z.infer<typeof DimensionsZYXSchema>

export const VoxelDtypeSchema = z.enum(["int16", "uint16", "float32", "uint8"])
export type VoxelDtype = z.infer<typeof VoxelDtypeSchema>

export const StorageOrderSchema = z.literal("x-fastest")
export type StorageOrder = z.infer<typeof StorageOrderSchema>

export const MemoryOrderSchema = z.literal("zyx")
export type MemoryOrder = z.infer<typeof MemoryOrderSchema>

export const VoxelConventionSchema = z.literal("zero-based-voxel-center")
export type VoxelConvention = z.infer<typeof VoxelConventionSchema>

export const AffineMatrix4x4Schema = z
  .array(z.number().finite())
  .length(16)
  .superRefine((m, ctx) => {
    if (
      Math.abs(m[12]) > AFFINE_BOTTOM_ROW_EPSILON ||
      Math.abs(m[13]) > AFFINE_BOTTOM_ROW_EPSILON ||
      Math.abs(m[14]) > AFFINE_BOTTOM_ROW_EPSILON ||
      Math.abs(m[15] - 1) > AFFINE_BOTTOM_ROW_EPSILON
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Affine 4x4 matrix bottom row must be [0, 0, 0, 1].",
      })
    }

    const det = linear3x3Determinant(m)
    if (!Number.isFinite(det) || Math.abs(det) <= AFFINE_SINGULARITY_EPSILON) {
      ctx.addIssue({
        code: "custom",
        message:
          "Affine 4x4 matrix 3x3 linear block must be invertible (|det| > 1e-12).",
      })
    }
  })

export type AffineMatrix4x4 = z.infer<typeof AffineMatrix4x4Schema>

export const ArtifactRefSchema = z.looseObject({
  id: z.string().min(1),
  revision: z.number().int().min(1),
})

export type ArtifactRef = z.infer<typeof ArtifactRefSchema>

export const AssetRefSchema = z.looseObject({
  assetId: z
    .string()
    .min(1)
    .refine((value) => !hasForbiddenPath(value), {
      message: "assetId must not contain local filesystem paths or traversal.",
    }),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  mediaType: z.string().min(1),
  byteLength: z.number().int().nonnegative(),
})

export type AssetRef = z.infer<typeof AssetRefSchema>

export const PatientSpatialReferenceSchema = z.looseObject({
  kind: z.literal("patient"),
  frameId: z.string().min(1),
  dicomFrameOfReferenceUID: z.string().min(1).optional(),
  coordinateSystem: z.literal("LPS"),
  unit: z.literal("mm"),
})

export type PatientSpatialReference = z.infer<
  typeof PatientSpatialReferenceSchema
>

export const SlideSpatialReferenceSchema = z.looseObject({
  kind: z.literal("slide"),
  slideId: z.string().min(1),
  scanRevision: z.number().int().min(1),
  coordinateSystem: z.literal("level0-pixel"),
  unit: z.literal("pixel"),
  micronsPerPixelXY: z
    .tuple([z.number().finite().positive(), z.number().finite().positive()])
    .optional(),
})

export type SlideSpatialReference = z.infer<typeof SlideSpatialReferenceSchema>

export const ImagePixelSpatialReferenceSchema = z.looseObject({
  kind: z.literal("image-pixel"),
  imageId: z.string().min(1),
  coordinateSystem: z.literal("pixel"),
  unit: z.literal("pixel"),
})

export type ImagePixelSpatialReference = z.infer<
  typeof ImagePixelSpatialReferenceSchema
>

export const SpatialReferenceSchema = z.discriminatedUnion("kind", [
  PatientSpatialReferenceSchema,
  SlideSpatialReferenceSchema,
  ImagePixelSpatialReferenceSchema,
])

export type SpatialReference = z.infer<typeof SpatialReferenceSchema>

/**
 * Physical sampling grid in patient LPS millimeter space.
 * Distinct from `VolumeArrayDescriptor`, which describes in-memory/on-disk array layout.
 */
export const RegularGridSchema = z.looseObject({
  schemaVersion: z.literal(SPATIAL_SCHEMA_VERSION),
  spatial: PatientSpatialReferenceSchema,
  dimensionsXYZ: DimensionsXYZSchema,
  voxelToWorld: AffineMatrix4x4Schema,
  voxelConvention: VoxelConventionSchema.optional(),
  storageOrder: StorageOrderSchema,
  dtype: VoxelDtypeSchema,
})

export type RegularGrid = z.infer<typeof RegularGridSchema>

/**
 * Memory/buffer layout descriptor separated from physical `RegularGrid`.
 * Arrays use `[z, y, x]` memory order with X-fastest C-contiguous little-endian layout.
 */
export const VolumeArrayDescriptorSchema = z.looseObject({
  schemaVersion: z.literal(SPATIAL_SCHEMA_VERSION),
  memoryOrder: MemoryOrderSchema,
  storageOrder: StorageOrderSchema,
  endianness: z.literal("little"),
  shapeZYX: DimensionsZYXSchema,
  dtype: VoxelDtypeSchema,
  byteLength: z.number().int().min(1),
  byteOffset: z.number().int().nonnegative().optional(),
})

export type VolumeArrayDescriptor = z.infer<typeof VolumeArrayDescriptorSchema>

export const SubgridSpecSchema = z.looseObject({
  offsetXYZ: z.tuple([
    z.number().int().nonnegative(),
    z.number().int().nonnegative(),
    z.number().int().nonnegative(),
  ]),
  dimensionsXYZ: DimensionsXYZSchema,
})

export type SubgridSpec = z.infer<typeof SubgridSpecSchema>

export const LandmarkTransformCaseSchema = z.looseObject({
  name: z.string().min(1),
  pointsRAS: z.array(Vec3Schema).min(2).max(128),
  transformsRAS: z.array(AffineMatrix4x4Schema).min(1).max(32),
})

export type LandmarkTransformCase = z.infer<typeof LandmarkTransformCaseSchema>

export const SolidBlockVolumeCaseSchema = z.looseObject({
  dimensionsXYZ: DimensionsXYZSchema,
  spacingMm: z.tuple([
    z.number().finite().positive(),
    z.number().finite().positive(),
    z.number().finite().positive(),
  ]),
})

export type SolidBlockVolumeCase = z.infer<typeof SolidBlockVolumeCaseSchema>

export const GeometryProbeRequestSchema = z.looseObject({
  schemaVersion: z.literal(SPATIAL_SCHEMA_VERSION),
  grid: RegularGridSchema,
  voxelIndicesXYZ: z.array(Vec3Schema).min(1).max(1024),
  subgrid: SubgridSpecSchema.optional(),
  subgridVoxelIndicesXYZ: z.array(Vec3Schema).max(1024).optional(),
  compareGrid: RegularGridSchema.optional(),
  spatialReferences: z.array(SpatialReferenceSchema).max(32).optional(),
  landmarkCases: z.array(LandmarkTransformCaseSchema).max(16).optional(),
  solidBlock: SolidBlockVolumeCaseSchema.optional(),
  samplePhantom: z.boolean().optional(),
})

export type GeometryProbeRequest = z.infer<typeof GeometryProbeRequestSchema>

export const GridPointProbeResultSchema = z.looseObject({
  indexXYZ: Vec3Schema,
  worldLPS: Vec3Schema,
  roundtripIndexXYZ: Vec3Schema,
  roundtripErrorMm: z.number().finite().nonnegative(),
  flatOffsetZYX: z.number().int().nonnegative().nullable(),
  phantomValue: z.number().finite().nullable(),
})

export type GridPointProbeResult = z.infer<typeof GridPointProbeResultSchema>

export const GridComparisonRelationSchema = z.enum([
  "same-grid",
  "same-frame-different-grid",
  "different-frame",
])

export type GridComparisonRelation = z.infer<
  typeof GridComparisonRelationSchema
>

export const GridComparisonResultSchema = z.looseObject({
  relation: GridComparisonRelationSchema,
  sameFrame: z.boolean(),
  sameDimensions: z.boolean(),
  sameDtype: z.boolean(),
  maxAffineDiffMm: z.number().finite().nonnegative(),
  differences: z.array(z.string().min(1)),
})

export type GridComparisonResult = z.infer<typeof GridComparisonResultSchema>

export const SpatialReferenceCheckSchema = z.looseObject({
  kind: z.enum(["patient", "slide", "image-pixel"]),
  isPatientLPS: z.boolean(),
  coordinateSystem: z.string().min(1),
  unit: z.string().min(1),
})

export type SpatialReferenceCheck = z.infer<typeof SpatialReferenceCheckSchema>

export const LandmarkTransformResultSchema = z.looseObject({
  name: z.string().min(1),
  transformedRAS: z.array(Vec3Schema).min(2),
  worldLPS: z.array(Vec3Schema).min(2),
  pairwiseDistanceMm: z.number().finite().nonnegative(),
})

export type LandmarkTransformResult = z.infer<
  typeof LandmarkTransformResultSchema
>

export const SolidBlockVolumeResultSchema = z.looseObject({
  voxelCount: z.number().int().positive(),
  voxelVolumeMm3: z.number().finite().positive(),
  volumeMm3: z.number().finite().positive(),
  volumeMl: z.number().finite().positive(),
})

export type SolidBlockVolumeResult = z.infer<
  typeof SolidBlockVolumeResultSchema
>

export const SimpleItkPointResultSchema = z.looseObject({
  indexXYZ: Vec3Schema,
  worldLPS: Vec3Schema,
  roundtripIndexXYZ: Vec3Schema,
  roundtripErrorMm: z.number().finite().nonnegative(),
  pixelValue: z.number().finite().nullable(),
})

export type SimpleItkPointResult = z.infer<typeof SimpleItkPointResultSchema>

export const SimpleItkVerificationSchema = z.looseObject({
  applicable: z.boolean(),
  reason: z.string().min(1).optional(),
  sizeXYZ: DimensionsXYZSchema.optional(),
  originLPS: Vec3Schema.optional(),
  spacingMm: Vec3Schema.optional(),
  direction: z.array(z.number().finite()).length(9).optional(),
  points: z.array(SimpleItkPointResultSchema).optional(),
  subgridPoints: z.array(SimpleItkPointResultSchema).optional(),
  solidBlockVoxelCount: z.number().int().positive().optional(),
  solidBlockVolumeMm3: z.number().finite().positive().optional(),
  maxDiscrepancyVsAffineMm: z.number().finite().nonnegative().optional(),
})

export type SimpleItkVerification = z.infer<typeof SimpleItkVerificationSchema>

export const GeometryProbeRuntimeResultSchema = z.looseObject({
  schemaVersion: z.literal(SPATIAL_SCHEMA_VERSION),
  runtime: z.enum(["typescript", "python"]),
  voxelVolumeMm3: z.number().finite().positive(),
  arrayDescriptor: VolumeArrayDescriptorSchema,
  points: z.array(GridPointProbeResultSchema).min(1),
  subgrid: z
    .looseObject({
      grid: RegularGridSchema,
      arrayDescriptor: VolumeArrayDescriptorSchema,
      points: z.array(GridPointProbeResultSchema),
    })
    .optional(),
  gridComparison: GridComparisonResultSchema.optional(),
  spatialReferenceChecks: z.array(SpatialReferenceCheckSchema).optional(),
  landmarkResults: z.array(LandmarkTransformResultSchema).optional(),
  solidBlockResult: SolidBlockVolumeResultSchema.optional(),
  simpleItk: SimpleItkVerificationSchema.optional(),
})

export type GeometryProbeRuntimeResult = z.infer<
  typeof GeometryProbeRuntimeResultSchema
>

export const GeometryProbeParitySchema = z.looseObject({
  maxWorldLPSDiffMm: z.number().finite().nonnegative(),
  maxRoundtripErrorMm: z.number().finite().nonnegative(),
  maxSimpleItkDiffMm: z.number().finite().nonnegative().nullable(),
  maxLandmarkDiffMm: z.number().finite().nonnegative(),
  maxVolumeDiffMm3: z.number().finite().nonnegative(),
  exactPhantomValueMatch: z.boolean(),
  withinTolerance: z.boolean(),
  toleranceMm: z.number().finite().positive(),
})

export type GeometryProbeParity = z.infer<typeof GeometryProbeParitySchema>

export const GeometryProbeResponseSchema = z.looseObject({
  ok: z.literal(true),
  operationId: z.literal("geometry.probe"),
  data: z.looseObject({
    schemaVersion: z.literal(SPATIAL_SCHEMA_VERSION),
    typescript: GeometryProbeRuntimeResultSchema,
    python: GeometryProbeRuntimeResultSchema,
    parity: GeometryProbeParitySchema,
  }),
})

export type GeometryProbeResponse = z.infer<typeof GeometryProbeResponseSchema>

export const WorkerOperationRequestSchema = z.looseObject({
  schemaVersion: z.literal(SPATIAL_SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("geometry.probe"),
  payload: GeometryProbeRequestSchema,
})

export type WorkerOperationRequest = z.infer<
  typeof WorkerOperationRequestSchema
>

export const WorkerGeometryProbeResponseSchema = z.looseObject({
  schemaVersion: z.literal(SPATIAL_SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("geometry.probe"),
  result: GeometryProbeRuntimeResultSchema,
})

export type WorkerGeometryProbeResponse = z.infer<
  typeof WorkerGeometryProbeResponseSchema
>
