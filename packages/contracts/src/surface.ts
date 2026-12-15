import { z } from "zod"
import {
  SafeRelativePathSchema,
  Sha256HexSchema,
  VoxelIndexXYZSchema,
} from "./dicom-decode.js"
import {
  DimensionsXYZSchema,
  PatientSpatialReferenceSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  Vec3Schema,
} from "./spatial.js"

export const SurfaceBoundsLPSSchema = z.looseObject({
  minLPS: Vec3Schema,
  maxLPS: Vec3Schema,
})

export type SurfaceBoundsLPS = z.infer<typeof SurfaceBoundsLPSSchema>

export const SignedVoxelIndexXYZSchema = z.tuple([
  z.number().int(),
  z.number().int(),
  z.number().int(),
])

export type SignedVoxelIndexXYZ = z.infer<typeof SignedVoxelIndexXYZSchema>

export const SurfaceCropGeometrySchema = z.looseObject({
  croppedOffsetXYZ: VoxelIndexXYZSchema,
  croppedDimensionsXYZ: DimensionsXYZSchema,
  paddedOffsetXYZ: SignedVoxelIndexXYZSchema,
  paddedDimensionsXYZ: DimensionsXYZSchema,
  padBackgroundVoxels: z.number().int().min(1).max(4),
  paddedOriginLPS: Vec3Schema,
  spacingMm: z.tuple([
    z.number().finite().positive(),
    z.number().finite().positive(),
    z.number().finite().positive(),
  ]),
  directionMatrix: z.array(z.number().finite()).length(9),
  affineDeterminantSign: z.union([z.literal(1), z.literal(-1)]),
  touchedGridBoundary: z.boolean(),
})

export type SurfaceCropGeometry = z.infer<typeof SurfaceCropGeometrySchema>

export const SurfaceMeshFilesSchema = z.looseObject({
  vtpRelativePath: SafeRelativePathSchema,
  vtpSha256: Sha256HexSchema,
  vtpByteLength: z.number().int().nonnegative(),
  verticesRelativePath: SafeRelativePathSchema,
  verticesSha256: Sha256HexSchema,
  verticesByteLength: z.number().int().nonnegative(),
  normalsRelativePath: SafeRelativePathSchema,
  normalsSha256: Sha256HexSchema,
  normalsByteLength: z.number().int().nonnegative(),
  indicesRelativePath: SafeRelativePathSchema,
  indicesSha256: Sha256HexSchema,
  indicesByteLength: z.number().int().nonnegative(),
  manifestRelativePath: SafeRelativePathSchema,
})

export type SurfaceMeshFiles = z.infer<typeof SurfaceMeshFilesSchema>

export const SurfaceReconstructionRequestSchema = z
  .looseObject({
    schemaVersion: z.literal(SCHEMA_VERSION),
    decodedDir: z.string().min(1).optional(),
    maskPath: z.string().min(1).optional(),
    grid: RegularGridSchema.optional(),
    segmentNumber: z.number().int().min(1).optional(),
    segmentLabel: z.string().min(1).optional(),
    outDir: z.string().min(1).optional(),
    allowedRoot: z.string().min(1).optional(),
    isoValue: z
      .number()
      .finite()
      .refine((v) => v > 0 && v < 1, {
        message: "isoValue must be strictly between 0 and 1 for binary masks.",
      })
      .optional(),
    padBackgroundVoxels: z.number().int().min(1).max(4).optional(),
  })
  .refine(
    (value) =>
      Boolean(value.decodedDir && value.segmentNumber !== undefined) ||
      Boolean(value.maskPath && value.grid),
    {
      message:
        "Provide either (decodedDir + segmentNumber) or (maskPath + grid).",
    },
  )

export type SurfaceReconstructionRequest = z.infer<
  typeof SurfaceReconstructionRequestSchema
>

export const SurfaceReconstructionResultSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  algorithm: z.literal("vtkFlyingEdges3D"),
  vtkVersion: z.string().min(1),
  isoValue: z.number().finite(),
  segmentNumber: z.number().int().min(1),
  segmentLabel: z.string().min(1),
  spatial: PatientSpatialReferenceSchema,
  sourceGrid: RegularGridSchema,
  sourceMaskSha256: Sha256HexSchema,
  maskVoxelCount: z.number().int().nonnegative(),
  maskVolumeMm3: z.number().finite().nonnegative(),
  maskVolumeMl: z.number().finite().nonnegative(),
  emptyMask: z.boolean(),
  cropGeometry: SurfaceCropGeometrySchema.nullable(),
  vertexCount: z.number().int().nonnegative(),
  triangleCount: z.number().int().nonnegative(),
  rawDegenerateTriangleCount: z.number().int().nonnegative(),
  degenerateTriangleCount: z.number().int().nonnegative(),
  boundsLPS: SurfaceBoundsLPSSchema.nullable(),
  surfaceEnclosedVolumeMm3: z.number().finite().nonnegative(),
  surfaceEnclosedVolumeMl: z.number().finite().nonnegative(),
  surfaceAreaMm2: z.number().finite().nonnegative(),
  volumeMeasurementNote: z.string().min(1),
  surfaceSha256: Sha256HexSchema,
  files: SurfaceMeshFilesSchema.nullable(),
})

export type SurfaceReconstructionResult = z.infer<
  typeof SurfaceReconstructionResultSchema
>

export const WorkerSurfaceReconstructRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("spatial.reconstructSurface"),
  payload: SurfaceReconstructionRequestSchema,
})

export type WorkerSurfaceReconstructRequest = z.infer<
  typeof WorkerSurfaceReconstructRequestSchema
>

export const WorkerSurfaceReconstructResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("spatial.reconstructSurface"),
  result: SurfaceReconstructionResultSchema,
})

export type WorkerSurfaceReconstructResponse = z.infer<
  typeof WorkerSurfaceReconstructResponseSchema
>
