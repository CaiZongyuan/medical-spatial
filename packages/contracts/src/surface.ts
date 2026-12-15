import { z } from "zod"
import {
  SafeRelativePathSchema,
  Sha256HexSchema,
  VoxelIndexXYZSchema,
} from "./dicom-decode.js"
import {
  MaskCheckpointManifestSchema,
  SafePublicStringSchema,
} from "./mask-checkpoint.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  DimensionsXYZSchema,
  PatientSpatialReferenceSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
  Vec3Schema,
} from "./spatial.js"
import { SafeIdSchema } from "./store.js"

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

// --- MS-28 / SP-01.b: Production spatial.reconstruct & spatial.inspectMesh Contracts ---

export const SPATIAL_RECONSTRUCT_ALGORITHM_ID = "vtk.flying-edges-3d" as const
export const SPATIAL_RECONSTRUCT_ALGORITHM_VERSION = "1.0.0" as const
export const SPATIAL_RECONSTRUCT_ISOVALUE = 0.5 as const
export const SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS = 1 as const
export const SURFACE_BINARY_MAGIC = "MSBG" as const
export const SURFACE_BINARY_FORMAT_VERSION = 1 as const
export const SURFACE_BINARY_MEDIA_TYPE =
  "application/vnd.medical-spatial.surface-bin+v1" as const
export const SURFACE_VTP_MEDIA_TYPE = "application/vnd.vtk.vtp+xml" as const

export const MeshRoleSchema = z.enum(["formal", "preview"])
export type MeshRole = z.infer<typeof MeshRoleSchema>

export const MeshBoundsLPSTupleSchema = z
  .tuple([
    z.number().finite(),
    z.number().finite(),
    z.number().finite(),
    z.number().finite(),
    z.number().finite(),
    z.number().finite(),
  ])
  .refine(([minX, maxX, minY, maxY, minZ, maxZ]) => minX <= maxX && minY <= maxY && minZ <= maxZ, {
    message: "boundsLPS must satisfy minX <= maxX, minY <= maxY, and minZ <= maxZ.",
  })

export type MeshBoundsLPSTuple = z.infer<typeof MeshBoundsLPSTupleSchema>

export const MeshParametersSchema = z.looseObject({
  smoothingIterations: z.number().int().min(0).max(100),
  smoothingPassBand: z.number().finite().gt(0).lte(2),
  decimationTargetReduction: z.number().finite().min(0).max(0.9),
})

export type MeshParameters = z.infer<typeof MeshParametersSchema>

export const SpatialReconstructInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  segmentation: ArtifactRefSchema.describe(
    "Pinned segmentation artifact reference ({ id, revision }).",
  ),
  segmentId: SafeIdSchema.describe(
    "Target segmentId inside the pinned segmentation revision to reconstruct.",
  ),
  meshRole: MeshRoleSchema.optional()
    .default("formal")
    .describe(
      'Explicitly distinguishes "formal" (authoritative VTK surface) vs "preview" (display preview) mesh.',
    ),
  smoothingIterations: z
    .number()
    .int()
    .min(0)
    .max(100)
    .optional()
    .default(0)
    .describe(
      "Optional WindowedSinc smoothing iterations (0..100, default 0). Never modifies source mask volume.",
    ),
  smoothingPassBand: z
    .number()
    .finite()
    .gt(0)
    .lte(2)
    .optional()
    .default(0.1)
    .describe("WindowedSinc pass band in (0, 2] (default 0.1)."),
  decimationTargetReduction: z
    .number()
    .finite()
    .min(0)
    .max(0.9)
    .optional()
    .default(0)
    .describe("Optional quadric decimation target reduction in [0, 0.9] (default 0)."),
  includeVtp: z
    .boolean()
    .optional()
    .default(true)
    .describe("Whether to stage and publish a VTK XML PolyData (.vtp) asset (default true)."),
  includeBrowserBinary: z
    .boolean()
    .optional()
    .default(true)
    .describe(
      "Whether to stage and publish a packed WebGL2 binary geometry asset (MSBG v1 Float32 vertices/normals + Uint32 indices in LPS mm, default true).",
    ),
  name: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe("Optional human-readable display name for the derived mesh artifact."),
  meshArtifactId: SafeIdSchema.optional().describe(
    "Optional explicit artifact ID for the derived mesh artifact.",
  ),
})

export type SpatialReconstructInput = z.infer<typeof SpatialReconstructInputSchema>

export const MeshPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("mesh"),
  meshRole: MeshRoleSchema,
  sourceSegmentation: ArtifactRefSchema,
  sourceSegmentationContentSha256: Sha256HexSchema,
  sourceSegmentationLogicalDigestSha256: Sha256HexSchema,
  sourceLogicalMaskSha256: Sha256HexSchema,
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  frameId: SafeIdSchema,
  unit: z.literal("mm"),
  coordinateSystem: z.literal("LPS"),
  grid: RegularGridSchema,
  algorithmId: z.literal(SPATIAL_RECONSTRUCT_ALGORITHM_ID),
  algorithmVersion: z.string().min(1),
  vtkVersion: z.string().min(1),
  isovalue: z.literal(SPATIAL_RECONSTRUCT_ISOVALUE),
  boundaryPadVoxels: z.literal(SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS),
  parameters: MeshParametersSchema,
  cacheKeySha256: Sha256HexSchema,
  isEmpty: z.boolean(),
  vertexCount: z.number().int().nonnegative(),
  triangleCount: z.number().int().nonnegative(),
  rawDegenerateTriangleCount: z.number().int().nonnegative(),
  degenerateTriangleCount: z.number().int().nonnegative(),
  boundsLPS: MeshBoundsLPSTupleSchema.nullable(),
  cropGeometry: SurfaceCropGeometrySchema.nullable(),
  surfaceAreaMm2: z.number().finite().nonnegative(),
  meshEnclosedVolumeMm3: z.number().finite().nonnegative(),
  sourceMaskVoxelCount: z.number().int().nonnegative(),
  sourceMaskVolumeMm3: z.number().finite().nonnegative(),
  sourceMaskVolumeMl: z.number().finite().nonnegative(),
  volumeMeasurementNote: z.string().min(1),
  surfaceSha256: Sha256HexSchema,
  vtpAssetRef: AssetRefSchema.nullable(),
  binaryGeometryAssetRef: AssetRefSchema.nullable(),
  jobId: SafeIdSchema,
  computedAt: z.iso.datetime(),
})

export type MeshPayload = z.infer<typeof MeshPayloadSchema>

export const SpatialReconstructOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  mesh: ArtifactRefSchema,
  cacheHit: z.boolean(),
  cachedFromMesh: ArtifactRefSchema.nullable(),
  isHistorical: z.boolean(),
  latestSourceRevision: z.number().int().min(1),
  meshRole: MeshRoleSchema,
  sourceSegmentation: ArtifactRefSchema,
  sourceSegmentationContentSha256: Sha256HexSchema,
  sourceSegmentationLogicalDigestSha256: Sha256HexSchema,
  sourceLogicalMaskSha256: Sha256HexSchema,
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  frameId: SafeIdSchema,
  unit: z.literal("mm"),
  coordinateSystem: z.literal("LPS"),
  grid: RegularGridSchema,
  algorithmId: z.literal(SPATIAL_RECONSTRUCT_ALGORITHM_ID),
  algorithmVersion: z.string().min(1),
  vtkVersion: z.string().min(1),
  isovalue: z.literal(SPATIAL_RECONSTRUCT_ISOVALUE),
  boundaryPadVoxels: z.literal(SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS),
  parameters: MeshParametersSchema,
  cacheKeySha256: Sha256HexSchema,
  isEmpty: z.boolean(),
  vertexCount: z.number().int().nonnegative(),
  triangleCount: z.number().int().nonnegative(),
  rawDegenerateTriangleCount: z.number().int().nonnegative(),
  degenerateTriangleCount: z.number().int().nonnegative(),
  boundsLPS: MeshBoundsLPSTupleSchema.nullable(),
  cropGeometry: SurfaceCropGeometrySchema.nullable(),
  surfaceAreaMm2: z.number().finite().nonnegative(),
  meshEnclosedVolumeMm3: z.number().finite().nonnegative(),
  sourceMaskVoxelCount: z.number().int().nonnegative(),
  sourceMaskVolumeMm3: z.number().finite().nonnegative(),
  sourceMaskVolumeMl: z.number().finite().nonnegative(),
  volumeMeasurementNote: z.string().min(1),
  surfaceSha256: Sha256HexSchema,
  vtpAssetRef: AssetRefSchema.nullable(),
  binaryGeometryAssetRef: AssetRefSchema.nullable(),
  jobId: SafeIdSchema,
  computedAt: z.iso.datetime(),
})

export type SpatialReconstructOutput = z.infer<typeof SpatialReconstructOutputSchema>

export const SpatialInspectMeshInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  mesh: ArtifactRefSchema.describe(
    "Pinned mesh artifact reference ({ id, revision }) to inspect.",
  ),
})

export type SpatialInspectMeshInput = z.infer<typeof SpatialInspectMeshInputSchema>

export const SpatialInspectMeshOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  mesh: ArtifactRefSchema,
  name: z.string().min(1),
  contentSha256: Sha256HexSchema,
  isHistorical: z.boolean(),
  latestSourceRevision: z.number().int().min(1),
  meshRole: MeshRoleSchema,
  sourceSegmentation: ArtifactRefSchema,
  sourceSegmentationContentSha256: Sha256HexSchema,
  sourceSegmentationLogicalDigestSha256: Sha256HexSchema,
  sourceLogicalMaskSha256: Sha256HexSchema,
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  frameId: SafeIdSchema,
  unit: z.literal("mm"),
  coordinateSystem: z.literal("LPS"),
  grid: RegularGridSchema,
  algorithmId: z.literal(SPATIAL_RECONSTRUCT_ALGORITHM_ID),
  algorithmVersion: z.string().min(1),
  vtkVersion: z.string().min(1),
  isovalue: z.literal(SPATIAL_RECONSTRUCT_ISOVALUE),
  boundaryPadVoxels: z.literal(SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS),
  parameters: MeshParametersSchema,
  cacheKeySha256: Sha256HexSchema,
  isEmpty: z.boolean(),
  vertexCount: z.number().int().nonnegative(),
  triangleCount: z.number().int().nonnegative(),
  rawDegenerateTriangleCount: z.number().int().nonnegative(),
  degenerateTriangleCount: z.number().int().nonnegative(),
  boundsLPS: MeshBoundsLPSTupleSchema.nullable(),
  cropGeometry: SurfaceCropGeometrySchema.nullable(),
  surfaceAreaMm2: z.number().finite().nonnegative(),
  meshEnclosedVolumeMm3: z.number().finite().nonnegative(),
  sourceMaskVoxelCount: z.number().int().nonnegative(),
  sourceMaskVolumeMm3: z.number().finite().nonnegative(),
  sourceMaskVolumeMl: z.number().finite().nonnegative(),
  volumeMeasurementNote: z.string().min(1),
  surfaceSha256: Sha256HexSchema,
  vtpAssetRef: AssetRefSchema.nullable(),
  binaryGeometryAssetRef: AssetRefSchema.nullable(),
  jobId: SafeIdSchema,
  computedAt: z.iso.datetime(),
})

export type SpatialInspectMeshOutput = z.infer<typeof SpatialInspectMeshOutputSchema>

// --- Python Worker Protocol Contracts: spatial.reconstruct ---

export const WorkerSpatialReconstructPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  sourceSegmentation: ArtifactRefSchema,
  grid: RegularGridSchema,
  segmentationType: z.string().min(1),
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  maskRepresentation: z.string().min(1).optional(),
  checkpointAssetId: SafeIdSchema.nullable(),
  checkpointPayloadPath: z.string().min(1).nullable(),
  checkpointManifest: MaskCheckpointManifestSchema,
  sourceLogicalMaskSha256: Sha256HexSchema,
  meshRole: MeshRoleSchema,
  smoothingIterations: z.number().int().min(0).max(100),
  smoothingPassBand: z.number().finite().gt(0).lte(2),
  decimationTargetReduction: z.number().finite().min(0).max(0.9),
  includeVtp: z.boolean(),
  includeBrowserBinary: z.boolean(),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
})

export type WorkerSpatialReconstructPayload = z.infer<
  typeof WorkerSpatialReconstructPayloadSchema
>

export const WorkerSpatialReconstructDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  meshRole: MeshRoleSchema,
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  frameId: SafeIdSchema,
  unit: z.literal("mm"),
  coordinateSystem: z.literal("LPS"),
  algorithmId: z.literal(SPATIAL_RECONSTRUCT_ALGORITHM_ID),
  algorithmVersion: z.string().min(1),
  vtkVersion: z.string().min(1),
  isovalue: z.literal(SPATIAL_RECONSTRUCT_ISOVALUE),
  boundaryPadVoxels: z.literal(SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS),
  parameters: MeshParametersSchema,
  isEmpty: z.boolean(),
  vertexCount: z.number().int().nonnegative(),
  triangleCount: z.number().int().nonnegative(),
  rawDegenerateTriangleCount: z.number().int().nonnegative(),
  degenerateTriangleCount: z.number().int().nonnegative(),
  boundsLPS: MeshBoundsLPSTupleSchema.nullable(),
  cropGeometry: SurfaceCropGeometrySchema.nullable(),
  surfaceAreaMm2: z.number().finite().nonnegative(),
  meshEnclosedVolumeMm3: z.number().finite().nonnegative(),
  sourceMaskVoxelCount: z.number().int().nonnegative(),
  sourceMaskVolumeMm3: z.number().finite().nonnegative(),
  sourceMaskVolumeMl: z.number().finite().nonnegative(),
  sourceLogicalMaskSha256: Sha256HexSchema,
  volumeMeasurementNote: z.string().min(1),
  surfaceSha256: Sha256HexSchema,
  stagedVtpFileName: SafeRelativePathSchema.nullable(),
  stagedVtpSha256: Sha256HexSchema.nullable(),
  stagedVtpByteLength: z.number().int().nonnegative().nullable(),
  stagedBinaryFileName: SafeRelativePathSchema.nullable(),
  stagedBinarySha256: Sha256HexSchema.nullable(),
  stagedBinaryByteLength: z.number().int().nonnegative().nullable(),
  stagedManifestFileName: SafeRelativePathSchema,
  stagedManifestSha256: Sha256HexSchema,
  stagedManifestByteLength: z.number().int().positive(),
  computedAt: z.iso.datetime(),
})

export type WorkerSpatialReconstructData = z.infer<
  typeof WorkerSpatialReconstructDataSchema
>

export const WorkerSpatialReconstructRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("spatial.reconstruct"),
  payload: WorkerSpatialReconstructPayloadSchema,
})

export type WorkerSpatialReconstructRequest = z.infer<
  typeof WorkerSpatialReconstructRequestSchema
>

export const WorkerSpatialReconstructResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("spatial.reconstruct"),
  result: WorkerSpatialReconstructDataSchema,
})

export type WorkerSpatialReconstructResponse = z.infer<
  typeof WorkerSpatialReconstructResponseSchema
>
