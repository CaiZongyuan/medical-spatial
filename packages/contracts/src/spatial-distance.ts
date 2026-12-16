import { z } from "zod"
import { SafeRelativePathSchema, Sha256HexSchema } from "./dicom-decode.js"
import { SafePublicStringSchema } from "./mask-checkpoint.js"
import { WorkerResourceLimitsSchema } from "./scheduler.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  SCHEMA_VERSION,
  Vec3Schema,
} from "./spatial.js"
import { SpatialAffineTransformStepSchema } from "./spatial-transform.js"
import { ArtifactKindSchema, SafeIdSchema } from "./store.js"
import { MeshParametersSchema, MeshRoleSchema } from "./surface.js"

// --- MS-50 / SP-02.c: Point Landmarks & Distance Measurement Constants ---

export const POINT_LANDMARK_ANNOTATION_KIND = "point-landmark" as const
export const SPATIAL_DISTANCE_MEASUREMENT_KIND = "spatial.distance" as const

export const SPATIAL_DISTANCE_POINT_ALGORITHM_ID =
  "spatial.distance.euclidean-point-lps" as const
export const SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION = "1.0.0" as const

export const SPATIAL_DISTANCE_SURFACE_EXACT_ALGORITHM_ID =
  "spatial.distance.surface-continuous-triangle-bvh" as const
export const SPATIAL_DISTANCE_SURFACE_APPROX_ALGORITHM_ID =
  "spatial.distance.surface-vertex-sampled-approx" as const
export const SPATIAL_DISTANCE_SURFACE_ALGORITHM_VERSION = "1.0.0" as const

export const SPATIAL_DISTANCE_POINT_TOLERANCE_MM = 1e-6 as const
export const SPATIAL_DISTANCE_SURFACE_F64_TOLERANCE_MM = 1e-6 as const
export const SPATIAL_DISTANCE_SURFACE_F32_TOLERANCE_MM = 1e-4 as const

// --- Shared Enums ---

export const LocalCoordinateSystemSchema = z.enum(["LPS", "RAS"])
export type LocalCoordinateSystem = z.infer<typeof LocalCoordinateSystemSchema>

export const DistanceDefinitionSchema = z.enum([
  "point-to-point",
  "surface-to-surface",
])
export type DistanceDefinition = z.infer<typeof DistanceDefinitionSchema>

export const SurfaceDistanceApproximationModeSchema = z.enum([
  "exact-continuous-triangle",
  "vertex-sampled-approx",
])
export type SurfaceDistanceApproximationMode = z.infer<
  typeof SurfaceDistanceApproximationModeSchema
>

export const DistanceEndpointFeatureSchema = z.enum([
  "point",
  "vertex",
  "edge",
  "face-interior",
])
export type DistanceEndpointFeature = z.infer<
  typeof DistanceEndpointFeatureSchema
>

export const DistanceGeometrySourceFormatSchema = z.enum(["vtp", "msbg-f32"])
export type DistanceGeometrySourceFormat = z.infer<
  typeof DistanceGeometrySourceFormatSchema
>

export const DistanceAlgorithmIdSchema = z.enum([
  SPATIAL_DISTANCE_POINT_ALGORITHM_ID,
  SPATIAL_DISTANCE_SURFACE_EXACT_ALGORITHM_ID,
  SPATIAL_DISTANCE_SURFACE_APPROX_ALGORITHM_ID,
])
export type DistanceAlgorithmId = z.infer<typeof DistanceAlgorithmIdSchema>

// --- 1. Saved Point Landmark Annotation Contracts (annotation.createPoint) ---

export const AnnotationCreatePointInputSchema = z
  .looseObject({
    schemaVersion: z
      .literal(SCHEMA_VERSION)
      .optional()
      .default(SCHEMA_VERSION)
      .describe("Contract schema version (1)."),
    label: SafePublicStringSchema.describe(
      "Human-readable landmark name (e.g. 'Tumor_Anterior_Margin', 'Slicer_F1').",
    ),
    pointLPS: Vec3Schema.describe(
      "World patient-space 3D landmark coordinate [x, y, z] in LPS millimeters.",
    ),
    frameId: SafePublicStringSchema.optional().describe(
      "Registered patient spatial frameId (required unless resolved from referenceArtifact).",
    ),
    dicomFrameOfReferenceUID: SafePublicStringSchema.optional().describe(
      "Optional DICOM Frame of Reference UID (inherited from referenceArtifact if present).",
    ),
    referenceArtifact: ArtifactRefSchema.optional().describe(
      "Optional pinned volume@rev, segmentation@rev, or mesh@rev artifact anchoring this landmark's spatial frame and provenance.",
    ),
    segmentId: SafeIdSchema.optional().describe(
      "Optional associated segmentId when anchoring a landmark to a segmentation or mesh segment.",
    ),
    description: SafePublicStringSchema.optional().describe(
      "Optional research note describing this landmark.",
    ),
    localPoint: Vec3Schema.optional().describe(
      "Optional pre-transform local coordinates (e.g. Slicer RAS control point before parent transform chain) for provenance.",
    ),
    localCoordinateSystem: LocalCoordinateSystemSchema.optional().describe(
      "Coordinate system of localPoint ('LPS' or 'RAS'; required when localPoint is provided).",
    ),
    appliedTransforms: z
      .array(SpatialAffineTransformStepSchema)
      .max(32)
      .optional()
      .describe(
        "Optional ordered affine transform chain applied to produce pointLPS for reproducible Slicer/transform parity.",
      ),
    name: SafePublicStringSchema.optional().describe(
      "Optional display name for the saved annotation artifact (defaults to label).",
    ),
    annotationArtifactId: SafeIdSchema.optional().describe(
      "Optional explicit artifact ID for the saved annotation artifact.",
    ),
  })
  .superRefine((input, ctx) => {
    if (!input.frameId && !input.referenceArtifact) {
      ctx.addIssue({
        code: "custom",
        path: ["frameId"],
        message: 'Specify either "frameId" or "referenceArtifact".',
      })
    }
    if (
      input.localPoint !== undefined &&
      input.localCoordinateSystem === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["localCoordinateSystem"],
        message:
          '"localCoordinateSystem" is required when "localPoint" is provided.',
      })
    }
  })

export type AnnotationCreatePointInput = z.infer<
  typeof AnnotationCreatePointInputSchema
>

export const PointLandmarkAnnotationPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("annotation"),
  annotationKind: z.literal(POINT_LANDMARK_ANNOTATION_KIND),
  label: SafePublicStringSchema,
  description: SafePublicStringSchema.nullable(),
  pointLPS: Vec3Schema,
  frameId: SafePublicStringSchema,
  dicomFrameOfReferenceUID: SafePublicStringSchema.nullable(),
  coordinateSystem: z.literal("LPS"),
  unit: z.literal("mm"),
  referenceArtifact: ArtifactRefSchema.nullable(),
  referenceArtifactKind: ArtifactKindSchema.nullable(),
  referenceArtifactContentSha256: Sha256HexSchema.nullable(),
  segmentId: SafeIdSchema.nullable(),
  localPoint: Vec3Schema.nullable(),
  localCoordinateSystem: LocalCoordinateSystemSchema.nullable(),
  appliedTransforms: z.array(SpatialAffineTransformStepSchema).nullable(),
  createdAt: z.iso.datetime(),
})

export type PointLandmarkAnnotationPayload = z.infer<
  typeof PointLandmarkAnnotationPayloadSchema
>

export const AnnotationCreatePointOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  annotation: ArtifactRefSchema,
  annotationAsset: AssetRefSchema,
  contentSha256: Sha256HexSchema,
  annotationKind: z.literal(POINT_LANDMARK_ANNOTATION_KIND),
  label: SafePublicStringSchema,
  description: SafePublicStringSchema.nullable(),
  pointLPS: Vec3Schema,
  frameId: SafePublicStringSchema,
  dicomFrameOfReferenceUID: SafePublicStringSchema.nullable(),
  coordinateSystem: z.literal("LPS"),
  unit: z.literal("mm"),
  referenceArtifact: ArtifactRefSchema.nullable(),
  referenceArtifactKind: ArtifactKindSchema.nullable(),
  referenceArtifactContentSha256: Sha256HexSchema.nullable(),
  segmentId: SafeIdSchema.nullable(),
  isHistorical: z.boolean(),
  latestReferenceRevision: z.number().int().min(1).nullable(),
  localPoint: Vec3Schema.nullable(),
  localCoordinateSystem: LocalCoordinateSystemSchema.nullable(),
  appliedTransforms: z.array(SpatialAffineTransformStepSchema).nullable(),
  createdAt: z.iso.datetime(),
})

export type AnnotationCreatePointOutput = z.infer<
  typeof AnnotationCreatePointOutputSchema
>

// --- 2. Distance Measurement Schemas (spatial.distance & spatial.inspectDistance) ---

export const DistancePointLandmarkOperandSchema = z.looseObject({
  kind: z.literal("landmark"),
  annotation: ArtifactRefSchema.describe(
    "Pinned saved point-landmark annotation artifact ({ id, revision }).",
  ),
})

export const DistancePointInlineOperandSchema = z.looseObject({
  kind: z.literal("inline"),
  pointLPS: Vec3Schema.describe(
    "Explicit 3D point coordinate [x, y, z] in patient LPS millimeters.",
  ),
  frameId: SafePublicStringSchema.describe(
    "Registered spatial frameId of the explicit LPS point.",
  ),
  label: SafePublicStringSchema.optional().describe(
    "Optional human-readable label for this endpoint.",
  ),
})

export const DistancePointOperandSchema = z.discriminatedUnion("kind", [
  DistancePointLandmarkOperandSchema,
  DistancePointInlineOperandSchema,
])
export type DistancePointOperand = z.infer<typeof DistancePointOperandSchema>

export const SpatialDistanceInputSchema = z
  .looseObject({
    schemaVersion: z
      .literal(SCHEMA_VERSION)
      .optional()
      .default(SCHEMA_VERSION)
      .describe("Contract schema version (1)."),
    definition: DistanceDefinitionSchema.describe(
      'Explicit distance definition: "point-to-point" (Euclidean 3D LPS distance) or "surface-to-surface" (continuous minimum triangle-to-triangle surface distance).',
    ),
    pointA: DistancePointOperandSchema.optional().describe(
      'First endpoint for definition="point-to-point" (saved landmark annotation@rev or inline LPS point + frameId).',
    ),
    pointB: DistancePointOperandSchema.optional().describe(
      'Second endpoint for definition="point-to-point" (saved landmark annotation@rev or inline LPS point + frameId).',
    ),
    meshA: ArtifactRefSchema.optional().describe(
      'Pinned first fixed triangle surface mesh@rev for definition="surface-to-surface".',
    ),
    meshB: ArtifactRefSchema.optional().describe(
      'Pinned second fixed triangle surface mesh@rev for definition="surface-to-surface".',
    ),
    approximationMode: SurfaceDistanceApproximationModeSchema.optional().describe(
      'Surface distance computation mode (only for definition="surface-to-surface"): "exact-continuous-triangle" (default, exact continuous point/edge/face-interior minimum distance) or "vertex-sampled-approx" (declared vertex-only upper bound with explicit error bound).',
    ),
    rejectStaleSources: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "If true, reject with REVISION_CONFLICT when any referenced source or upstream segmentation has a newer revision; if false (default), compute reproducibly on the pinned revision and emit explicit isHistorical + staleSources diagnostics.",
      ),
    name: SafePublicStringSchema.optional().describe(
      "Optional human-readable display name for the derived measurement artifact.",
    ),
    measurementArtifactId: SafeIdSchema.optional().describe(
      "Optional explicit artifact ID for the derived measurement artifact.",
    ),
  })
  .superRefine((input, ctx) => {
    if (input.definition === "point-to-point") {
      if (!input.pointA) {
        ctx.addIssue({
          code: "custom",
          path: ["pointA"],
          message: 'pointA is required when definition is "point-to-point".',
        })
      }
      if (!input.pointB) {
        ctx.addIssue({
          code: "custom",
          path: ["pointB"],
          message: 'pointB is required when definition is "point-to-point".',
        })
      }
      if (input.meshA !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["meshA"],
          message:
            'meshA is not allowed when definition is "point-to-point".',
        })
      }
      if (input.meshB !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["meshB"],
          message:
            'meshB is not allowed when definition is "point-to-point".',
        })
      }
      if (input.approximationMode !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["approximationMode"],
          message:
            'approximationMode is only allowed when definition is "surface-to-surface".',
        })
      }
    } else {
      if (!input.meshA) {
        ctx.addIssue({
          code: "custom",
          path: ["meshA"],
          message: 'meshA is required when definition is "surface-to-surface".',
        })
      }
      if (!input.meshB) {
        ctx.addIssue({
          code: "custom",
          path: ["meshB"],
          message: 'meshB is required when definition is "surface-to-surface".',
        })
      }
      if (input.pointA !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["pointA"],
          message:
            'pointA is not allowed when definition is "surface-to-surface".',
        })
      }
      if (input.pointB !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["pointB"],
          message:
            'pointB is not allowed when definition is "surface-to-surface".',
        })
      }
    }
  })

export type SpatialDistanceInput = z.infer<typeof SpatialDistanceInputSchema>

export const DistanceStaleSourceSchema = z.looseObject({
  role: z.string().min(1),
  artifact: ArtifactRefSchema,
  kind: ArtifactKindSchema,
  latestRevision: z.number().int().min(1),
  upstreamOf: ArtifactRefSchema.nullable(),
  message: SafePublicStringSchema,
})
export type DistanceStaleSource = z.infer<typeof DistanceStaleSourceSchema>

export const DistanceDiagnosticSchema = z.looseObject({
  severity: z.enum(["info", "warning"]),
  code: z.string().min(1),
  message: SafePublicStringSchema,
  details: z.record(z.string(), z.unknown()).optional(),
})
export type DistanceDiagnostic = z.infer<typeof DistanceDiagnosticSchema>

export const BarycentricCoordsSchema = z.tuple([
  z.number().finite().min(-1e-6).max(1 + 1e-6),
  z.number().finite().min(-1e-6).max(1 + 1e-6),
  z.number().finite().min(-1e-6).max(1 + 1e-6),
])
export type BarycentricCoords = z.infer<typeof BarycentricCoordsSchema>

export const DistanceEndpointRecordSchema = z.looseObject({
  role: z.enum(["A", "B"]),
  pointLPS: Vec3Schema,
  feature: DistanceEndpointFeatureSchema,
  label: SafePublicStringSchema,
  frameId: SafePublicStringSchema,
  sourceArtifact: ArtifactRefSchema.nullable(),
  sourceKind: z.enum(["annotation", "mesh", "inline"]),
  triangleIndex: z.number().int().nonnegative().nullable(),
  barycentricCoords: BarycentricCoordsSchema.nullable(),
  segmentId: SafeIdSchema.nullable(),
})
export type DistanceEndpointRecord = z.infer<
  typeof DistanceEndpointRecordSchema
>

export const DistanceMeshSimplificationRecordSchema = z.looseObject({
  mesh: ArtifactRefSchema,
  meshRole: MeshRoleSchema,
  algorithmId: z.string().min(1),
  algorithmVersion: z.string().min(1),
  parameters: MeshParametersSchema,
  vertexCount: z.number().int().min(1),
  triangleCount: z.number().int().min(1),
  geometrySourceFormat: DistanceGeometrySourceFormatSchema,
  vertexPrecisionBits: z.union([z.literal(32), z.literal(64)]),
  maxEdgeLengthMm: z.number().finite().nonnegative(),
})
export type DistanceMeshSimplificationRecord = z.infer<
  typeof DistanceMeshSimplificationRecordSchema
>

export const DistanceSimplificationSummarySchema = z.looseObject({
  distancePreDecimationApplied: z.literal(false),
  meshA: DistanceMeshSimplificationRecordSchema,
  meshB: DistanceMeshSimplificationRecordSchema,
})
export type DistanceSimplificationSummary = z.infer<
  typeof DistanceSimplificationSummarySchema
>

export const DistanceSourceProvenanceSchema = z.looseObject({
  role: z.enum(["A", "B"]),
  kind: z.enum(["annotation", "mesh", "inline"]),
  artifact: ArtifactRefSchema.nullable(),
  contentSha256: Sha256HexSchema.nullable(),
  frameId: SafePublicStringSchema,
  label: SafePublicStringSchema,
  segmentId: SafeIdSchema.nullable(),
  sourceSegmentation: ArtifactRefSchema.nullable(),
  sourceLogicalMaskSha256: Sha256HexSchema.nullable(),
  surfaceSha256: Sha256HexSchema.nullable(),
  referenceArtifact: ArtifactRefSchema.nullable(),
  localPoint: Vec3Schema.nullable(),
  localCoordinateSystem: LocalCoordinateSystemSchema.nullable(),
  appliedTransforms: z.array(SpatialAffineTransformStepSchema).nullable(),
})
export type DistanceSourceProvenance = z.infer<
  typeof DistanceSourceProvenanceSchema
>

export const DistanceMeasurementPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("measurement"),
  measurementKind: z.literal(SPATIAL_DISTANCE_MEASUREMENT_KIND),
  definition: DistanceDefinitionSchema,
  definitionDescription: SafePublicStringSchema,
  unit: z.literal("mm"),
  coordinateSystem: z.literal("LPS"),
  frameId: SafePublicStringSchema,
  distanceMm: z.number().finite().nonnegative(),
  pointA: Vec3Schema,
  pointB: Vec3Schema,
  midpointLPS: Vec3Schema,
  deltaLPS: Vec3Schema,
  isCoincident: z.boolean(),
  surfacesIntersect: z.boolean().nullable(),
  endpointA: DistanceEndpointRecordSchema,
  endpointB: DistanceEndpointRecordSchema,
  algorithmId: DistanceAlgorithmIdSchema,
  algorithmVersion: z.string().min(1),
  engineVersion: z.string().min(1),
  vtkVersion: z.string().min(1).nullable(),
  approximationMode: SurfaceDistanceApproximationModeSchema.nullable(),
  isApproximation: z.boolean(),
  approximationSemantics: SafePublicStringSchema,
  precisionMm: z.number().finite().nonnegative(),
  toleranceMm: z.number().finite().positive(),
  maxErrorBoundMm: z.number().finite().nonnegative(),
  distanceLowerBoundMm: z.number().finite().nonnegative(),
  distanceUpperBoundMm: z.number().finite().nonnegative(),
  errorModelDescription: SafePublicStringSchema,
  simplificationParameters: DistanceSimplificationSummarySchema.nullable(),
  sourceProvenance: z.array(DistanceSourceProvenanceSchema).length(2),
  sources: z.array(ArtifactRefSchema),
  isHistoricalAtComputation: z.boolean(),
  staleSourcesAtComputation: z.array(DistanceStaleSourceSchema),
  diagnosticsAtComputation: z.array(DistanceDiagnosticSchema),
  resultDigestSha256: Sha256HexSchema,
  jobId: SafeIdSchema,
  computedAt: z.iso.datetime(),
})

export type DistanceMeasurementPayload = z.infer<
  typeof DistanceMeasurementPayloadSchema
>

export const SpatialDistanceOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  measurement: ArtifactRefSchema,
  measurementAsset: AssetRefSchema,
  contentSha256: Sha256HexSchema,
  definition: DistanceDefinitionSchema,
  definitionDescription: SafePublicStringSchema,
  unit: z.literal("mm"),
  coordinateSystem: z.literal("LPS"),
  frameId: SafePublicStringSchema,
  distanceMm: z.number().finite().nonnegative(),
  pointA: Vec3Schema,
  pointB: Vec3Schema,
  midpointLPS: Vec3Schema,
  deltaLPS: Vec3Schema,
  isCoincident: z.boolean(),
  surfacesIntersect: z.boolean().nullable(),
  endpointA: DistanceEndpointRecordSchema,
  endpointB: DistanceEndpointRecordSchema,
  algorithmId: DistanceAlgorithmIdSchema,
  algorithmVersion: z.string().min(1),
  engineVersion: z.string().min(1),
  vtkVersion: z.string().min(1).nullable(),
  approximationMode: SurfaceDistanceApproximationModeSchema.nullable(),
  isApproximation: z.boolean(),
  approximationSemantics: SafePublicStringSchema,
  precisionMm: z.number().finite().nonnegative(),
  toleranceMm: z.number().finite().positive(),
  maxErrorBoundMm: z.number().finite().nonnegative(),
  distanceLowerBoundMm: z.number().finite().nonnegative(),
  distanceUpperBoundMm: z.number().finite().nonnegative(),
  errorModelDescription: SafePublicStringSchema,
  simplificationParameters: DistanceSimplificationSummarySchema.nullable(),
  sourceProvenance: z.array(DistanceSourceProvenanceSchema).length(2),
  sources: z.array(ArtifactRefSchema),
  isHistorical: z.boolean(),
  staleSources: z.array(DistanceStaleSourceSchema),
  diagnostics: z.array(DistanceDiagnosticSchema),
  resultDigestSha256: Sha256HexSchema,
  jobId: SafeIdSchema,
  computedAt: z.iso.datetime(),
})

export type SpatialDistanceOutput = z.infer<typeof SpatialDistanceOutputSchema>

// --- 3. Inspect Distance Measurement (spatial.inspectDistance) ---

export const SpatialInspectDistanceInputSchema = z.looseObject({
  schemaVersion: z
    .literal(SCHEMA_VERSION)
    .optional()
    .default(SCHEMA_VERSION)
    .describe("Contract schema version (1)."),
  measurement: ArtifactRefSchema.describe(
    "Pinned spatial.distance measurement artifact reference ({ id, revision }) to inspect.",
  ),
})

export type SpatialInspectDistanceInput = z.infer<
  typeof SpatialInspectDistanceInputSchema
>

export const SpatialInspectDistanceOutputSchema =
  SpatialDistanceOutputSchema.extend({
    name: SafePublicStringSchema,
    isHistoricalAtComputation: z.boolean(),
    staleSourcesAtComputation: z.array(DistanceStaleSourceSchema),
  })

export type SpatialInspectDistanceOutput = z.infer<
  typeof SpatialInspectDistanceOutputSchema
>

// --- 4. Python Worker Protocol Contracts ---

export const WorkerSpatialDistancePointPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  pointA: Vec3Schema,
  pointB: Vec3Schema,
  frameIdA: SafePublicStringSchema,
  frameIdB: SafePublicStringSchema,
  labelA: SafePublicStringSchema,
  labelB: SafePublicStringSchema,
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
})
export type WorkerSpatialDistancePointPayload = z.infer<
  typeof WorkerSpatialDistancePointPayloadSchema
>

export const WorkerSpatialDistancePointDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  definition: z.literal("point-to-point"),
  definitionDescription: SafePublicStringSchema,
  unit: z.literal("mm"),
  coordinateSystem: z.literal("LPS"),
  frameId: SafePublicStringSchema,
  distanceMm: z.number().finite().nonnegative(),
  pointA: Vec3Schema,
  pointB: Vec3Schema,
  midpointLPS: Vec3Schema,
  deltaLPS: Vec3Schema,
  isCoincident: z.boolean(),
  algorithmId: z.literal(SPATIAL_DISTANCE_POINT_ALGORITHM_ID),
  algorithmVersion: z.literal(SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION),
  engineVersion: z.string().min(1),
  isApproximation: z.literal(false),
  approximationSemantics: SafePublicStringSchema,
  precisionMm: z.number().finite().nonnegative(),
  toleranceMm: z.number().finite().positive(),
  maxErrorBoundMm: z.number().finite().nonnegative(),
  distanceLowerBoundMm: z.number().finite().nonnegative(),
  distanceUpperBoundMm: z.number().finite().nonnegative(),
  errorModelDescription: SafePublicStringSchema,
  resultDigestSha256: Sha256HexSchema,
  stagedResultFileName: SafeRelativePathSchema,
  stagedResultSha256: Sha256HexSchema,
  stagedResultByteLength: z.number().int().positive(),
  computedAt: z.iso.datetime(),
})
export type WorkerSpatialDistancePointData = z.infer<
  typeof WorkerSpatialDistancePointDataSchema
>

export const WorkerSpatialDistancePointRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("spatial.distancePoint"),
  payload: WorkerSpatialDistancePointPayloadSchema,
})
export type WorkerSpatialDistancePointRequest = z.infer<
  typeof WorkerSpatialDistancePointRequestSchema
>

export const WorkerSpatialDistancePointResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("spatial.distancePoint"),
  result: WorkerSpatialDistancePointDataSchema,
})
export type WorkerSpatialDistancePointResponse = z.infer<
  typeof WorkerSpatialDistancePointResponseSchema
>

export const WorkerSpatialDistanceMeshInputSchema = z.looseObject({
  mesh: ArtifactRefSchema,
  label: SafePublicStringSchema,
  frameId: SafePublicStringSchema,
  meshRole: MeshRoleSchema,
  segmentId: SafeIdSchema.nullable(),
  expectedVertexCount: z.number().int().nonnegative(),
  expectedTriangleCount: z.number().int().nonnegative(),
  vtpPath: z.string().min(1).nullable(),
  binaryGeometryPath: z.string().min(1).nullable(),
})
export type WorkerSpatialDistanceMeshInput = z.infer<
  typeof WorkerSpatialDistanceMeshInputSchema
>

export const WorkerSpatialDistanceSurfacePayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  meshA: WorkerSpatialDistanceMeshInputSchema,
  meshB: WorkerSpatialDistanceMeshInputSchema,
  approximationMode: SurfaceDistanceApproximationModeSchema,
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
  limits: WorkerResourceLimitsSchema.optional(),
})
export type WorkerSpatialDistanceSurfacePayload = z.infer<
  typeof WorkerSpatialDistanceSurfacePayloadSchema
>

export const WorkerSpatialDistanceSurfaceDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  definition: z.literal("surface-to-surface"),
  definitionDescription: SafePublicStringSchema,
  unit: z.literal("mm"),
  coordinateSystem: z.literal("LPS"),
  frameId: SafePublicStringSchema,
  distanceMm: z.number().finite().nonnegative(),
  pointA: Vec3Schema,
  pointB: Vec3Schema,
  midpointLPS: Vec3Schema,
  deltaLPS: Vec3Schema,
  isCoincident: z.boolean(),
  surfacesIntersect: z.boolean(),
  featureA: DistanceEndpointFeatureSchema,
  featureB: DistanceEndpointFeatureSchema,
  triangleIndexA: z.number().int().nonnegative().nullable(),
  triangleIndexB: z.number().int().nonnegative().nullable(),
  barycentricA: BarycentricCoordsSchema.nullable(),
  barycentricB: BarycentricCoordsSchema.nullable(),
  algorithmId: z.enum([
    SPATIAL_DISTANCE_SURFACE_EXACT_ALGORITHM_ID,
    SPATIAL_DISTANCE_SURFACE_APPROX_ALGORITHM_ID,
  ]),
  algorithmVersion: z.literal(SPATIAL_DISTANCE_SURFACE_ALGORITHM_VERSION),
  engineVersion: z.string().min(1),
  vtkVersion: z.string().min(1).nullable(),
  approximationMode: SurfaceDistanceApproximationModeSchema,
  isApproximation: z.boolean(),
  approximationSemantics: SafePublicStringSchema,
  precisionMm: z.number().finite().nonnegative(),
  toleranceMm: z.number().finite().positive(),
  maxErrorBoundMm: z.number().finite().nonnegative(),
  distanceLowerBoundMm: z.number().finite().nonnegative(),
  distanceUpperBoundMm: z.number().finite().nonnegative(),
  errorModelDescription: SafePublicStringSchema,
  meshAVertexCount: z.number().int().min(1),
  meshATriangleCount: z.number().int().min(1),
  meshAGeometrySourceFormat: DistanceGeometrySourceFormatSchema,
  meshAVertexPrecisionBits: z.union([z.literal(32), z.literal(64)]),
  meshAMaxEdgeLengthMm: z.number().finite().nonnegative(),
  meshBVertexCount: z.number().int().min(1),
  meshBTriangleCount: z.number().int().min(1),
  meshBGeometrySourceFormat: DistanceGeometrySourceFormatSchema,
  meshBVertexPrecisionBits: z.union([z.literal(32), z.literal(64)]),
  meshBMaxEdgeLengthMm: z.number().finite().nonnegative(),
  resultDigestSha256: Sha256HexSchema,
  stagedResultFileName: SafeRelativePathSchema,
  stagedResultSha256: Sha256HexSchema,
  stagedResultByteLength: z.number().int().positive(),
  computedAt: z.iso.datetime(),
})
export type WorkerSpatialDistanceSurfaceData = z.infer<
  typeof WorkerSpatialDistanceSurfaceDataSchema
>

export const WorkerSpatialDistanceSurfaceRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("spatial.distanceSurface"),
  payload: WorkerSpatialDistanceSurfacePayloadSchema,
})
export type WorkerSpatialDistanceSurfaceRequest = z.infer<
  typeof WorkerSpatialDistanceSurfaceRequestSchema
>

export const WorkerSpatialDistanceSurfaceResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("spatial.distanceSurface"),
  result: WorkerSpatialDistanceSurfaceDataSchema,
})
export type WorkerSpatialDistanceSurfaceResponse = z.infer<
  typeof WorkerSpatialDistanceSurfaceResponseSchema
>
