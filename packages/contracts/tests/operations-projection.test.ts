import { describe, expect, it } from "vitest"
import {
  AnnotationCreatePointInputSchema,
  AnnotationCreatePointOutputSchema,
  CommentReplyInputSchema,
  CommentReplyOutputSchema,
  ImageSliceInputSchema,
  ImageSliceOutputSchema,
  OperationDescriptorSchema,
  OperationSummarySchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SpatialDistanceInputSchema,
  SpatialDistanceOutputSchema,
  SpatialInspectDistanceInputSchema,
  SpatialInspectDistanceOutputSchema,
  operationSchemaToJsonSchema,
  projectOperationDescriptorToTool,
  type OperationDescriptor,
} from "../src/index.js"

function makeDescriptor(params: {
  id: string
  description: string
  mode: "sync" | "job"
  effect: OperationDescriptor["effect"]
  permissions: OperationDescriptor["permissions"]
  idempotencyRequired: boolean
  inputSchema: Parameters<typeof operationSchemaToJsonSchema>[0]
  outputSchema: Parameters<typeof operationSchemaToJsonSchema>[0]
}): OperationDescriptor {
  return OperationDescriptorSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    id: params.id,
    version: "1.0.0",
    description: params.description,
    mode: params.mode,
    effect: params.effect,
    permissions: params.permissions,
    idempotencyRequired: params.idempotencyRequired,
    inputJsonSchema: operationSchemaToJsonSchema(params.inputSchema, {
      io: "input",
    }),
    outputJsonSchema: operationSchemaToJsonSchema(params.outputSchema, {
      io: "output",
    }),
  })
}

describe("projectOperationDescriptorToTool & OperationSummarySchema", () => {
  it("projects image.slice into a compact (~480 B) model-fillable tool descriptor stripping hostBoundFields and outputJsonSchema", () => {
    const descriptor = makeDescriptor({
      id: "image.slice",
      description:
        "Render a single orthogonal CT/MR slice with exact LPS affine mapping.",
      mode: "sync",
      effect: "read",
      permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
      idempotencyRequired: false,
      inputSchema: ImageSliceInputSchema,
      outputSchema: ImageSliceOutputSchema,
    })

    const rawBytes = JSON.stringify(descriptor).length
    const projected = projectOperationDescriptorToTool(descriptor, {
      hostBoundFields: ["volume", "runId"],
      pickFields: ["plane", "sliceIndex", "windowWidth", "windowLevel"],
      overrides: {
        plane: { description: "Orthogonal plane: axial, coronal, or sagittal." },
        sliceIndex: {
          minimum: 0,
          description: "Zero-based slice index along the plane normal axis.",
        },
        windowWidth: { description: "Display window width (HU)." },
        windowLevel: { description: "Display window level (HU)." },
      },
      units: {
        sliceIndex: "0-based voxel index",
        windowWidth: "HU",
        windowLevel: "HU",
      },
    })

    expect(projected.name).toBe("image.slice")
    expect(projected.coreOperationId).toBe("image.slice")
    expect(projected.actionKind).toBe("read")
    expect(projected.hostBoundFields).toEqual(["volume", "runId"])
    expect(projected.units).toEqual({
      sliceIndex: "0-based voxel index",
      windowWidth: "HU",
      windowLevel: "HU",
    })
    expect("outputJsonSchema" in projected).toBe(false)

    // Host-bound fields MUST NOT appear in model-fillable parameters
    expect(projected.parameters.properties.volume).toBeUndefined()
    expect(projected.parameters.properties.runId).toBeUndefined()
    expect(Object.keys(projected.parameters.properties).sort()).toEqual([
      "plane",
      "sliceIndex",
      "windowLevel",
      "windowWidth",
    ])
    expect(projected.parameters.required).toEqual(["sliceIndex"])
    expect(projected.parameters.additionalProperties).toBe(false)
    expect(
      (projected.parameters.properties.sliceIndex as { minimum?: number })
        .minimum,
    ).toBe(0)
    expect(
      (
        projected.parameters.properties.windowWidth as {
          exclusiveMinimum?: number
        }
      ).exclusiveMinimum,
    ).toBe(0)

    const projectedParamsBytes = JSON.stringify(projected.parameters).length
    expect(rawBytes).toBeGreaterThan(5_000)
    expect(projectedParamsBytes).toBeLessThan(650)
    expect(projectedParamsBytes).toBeLessThan(rawBytes / 10)
  })

  it("projects comment.reply differently for ask vs edit intents (stripping candidate/reviewId/linkedReviewId in ask)", () => {
    const descriptor = makeDescriptor({
      id: "comment.reply",
      description: "Post an auditable reply to a spatial comment.",
      mode: "sync",
      effect: "comment-write",
      permissions: [SERVICE_PERMISSIONS.WORKSPACE_WRITE],
      idempotencyRequired: true,
      inputSchema: CommentReplyInputSchema,
      outputSchema: CommentReplyOutputSchema,
    })

    const hostBound = [
      "commentId",
      "replyId",
      "deliveryId",
      "commentGrantId",
      "sessionId",
      "idempotencyKey",
    ] as const

    const askProjected = projectOperationDescriptorToTool(descriptor, {
      hostBoundFields: hostBound,
      omitFields: ["candidate", "reviewId", "linkedReviewId"],
      pickFields: [
        "message",
        "observationIds",
        "evidenceRefs",
        "noChangeNeeded",
      ],
    })

    expect(askProjected.actionKind).toBe("write")
    expect(askProjected.hostBoundFields).toEqual([...hostBound])
    expect(askProjected.parameters.properties.commentId).toBeUndefined()
    expect(askProjected.parameters.properties.deliveryId).toBeUndefined()
    expect(askProjected.parameters.properties.commentGrantId).toBeUndefined()
    expect(askProjected.parameters.properties.sessionId).toBeUndefined()
    expect(askProjected.parameters.properties.candidate).toBeUndefined()
    expect(askProjected.parameters.properties.reviewId).toBeUndefined()
    expect(askProjected.parameters.properties.linkedReviewId).toBeUndefined()
    expect(askProjected.parameters.required).toEqual(["message"])

    const editProjected = projectOperationDescriptorToTool(descriptor, {
      hostBoundFields: hostBound,
      pickFields: [
        "message",
        "observationIds",
        "evidenceRefs",
        "candidate",
        "reviewId",
        "linkedReviewId",
        "noChangeNeeded",
      ],
    })

    expect(editProjected.parameters.properties.candidate).toBeDefined()
    expect(editProjected.parameters.properties.reviewId).toBeDefined()
    expect(editProjected.parameters.properties.linkedReviewId).toBeDefined()
    expect(editProjected.parameters.properties.commentId).toBeUndefined()
    expect(editProjected.parameters.required).toEqual(["message"])
  })

  it("projects annotation.createPoint, spatial.distance, and spatial.inspectDistance with LPS units and stripped host-bound fields", () => {
    const createPointDesc = makeDescriptor({
      id: "annotation.createPoint",
      description: "Save a patient-LPS 3D point landmark annotation.",
      mode: "sync",
      effect: "derive",
      permissions: [SERVICE_PERMISSIONS.ARTIFACT_WRITE],
      idempotencyRequired: true,
      inputSchema: AnnotationCreatePointInputSchema,
      outputSchema: AnnotationCreatePointOutputSchema,
    })

    const createPointProjected = projectOperationDescriptorToTool(
      createPointDesc,
      {
        hostBoundFields: [
          "schemaVersion",
          "frameId",
          "dicomFrameOfReferenceUID",
          "referenceArtifact",
          "idempotencyKey",
        ],
        pickFields: ["label", "pointLPS", "segmentId", "description", "name"],
        units: { pointLPS: "mm (patient LPS)" },
        actionKind: "write",
      },
    )

    expect(createPointProjected.parameters.properties.frameId).toBeUndefined()
    expect(
      createPointProjected.parameters.properties.referenceArtifact,
    ).toBeUndefined()
    expect(createPointProjected.parameters.properties.label).toBeDefined()
    expect(createPointProjected.parameters.properties.pointLPS).toBeDefined()
    expect(createPointProjected.parameters.required).toEqual([
      "label",
      "pointLPS",
    ])
    expect(createPointProjected.units).toEqual({
      pointLPS: "mm (patient LPS)",
    })

    const distanceDesc = makeDescriptor({
      id: "spatial.distance",
      description:
        "Compute Euclidean point-to-point or continuous surface distance (mm).",
      mode: "job",
      effect: "derive",
      permissions: [
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      ],
      idempotencyRequired: true,
      inputSchema: SpatialDistanceInputSchema,
      outputSchema: SpatialDistanceOutputSchema,
    })

    const distanceProjected = projectOperationDescriptorToTool(distanceDesc, {
      hostBoundFields: ["schemaVersion", "frameId", "idempotencyKey"],
      pickFields: [
        "definition",
        "pointA",
        "pointB",
        "meshA",
        "meshB",
        "approximationMode",
        "name",
      ],
      units: {
        pointLPS: "mm (patient LPS)",
        distanceMm: "mm (patient LPS)",
      },
    })

    expect(distanceProjected.actionKind).toBe("compute")
    expect(distanceProjected.parameters.properties.schemaVersion).toBeUndefined()
    expect(distanceProjected.parameters.properties.definition).toBeDefined()
    expect(distanceProjected.parameters.properties.pointA).toBeDefined()
    expect(distanceProjected.parameters.properties.pointB).toBeDefined()
    expect(distanceProjected.parameters.required).toEqual(["definition"])
    expect(distanceProjected.units?.pointLPS).toBe("mm (patient LPS)")

    const inspectDistDesc = makeDescriptor({
      id: "spatial.inspectDistance",
      description: "Inspect a pinned spatial.distance measurement artifact.",
      mode: "sync",
      effect: "read",
      permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
      idempotencyRequired: false,
      inputSchema: SpatialInspectDistanceInputSchema,
      outputSchema: SpatialInspectDistanceOutputSchema,
    })

    const inspectDistProjected = projectOperationDescriptorToTool(
      inspectDistDesc,
      {
        hostBoundFields: ["schemaVersion"],
        pickFields: ["measurement"],
        units: { distanceMm: "mm (patient LPS)" },
      },
    )
    expect(inspectDistProjected.parameters.required).toEqual(["measurement"])
    expect(
      inspectDistProjected.parameters.properties.schemaVersion,
    ).toBeUndefined()
  })

  it("validates compact OperationSummarySchema without inputJsonSchema or outputJsonSchema", () => {
    const summary = OperationSummarySchema.parse({
      id: "image.slice",
      version: "1.0.0",
      description: "Render a single 2D slice.",
      mode: "sync",
      effect: "read",
      permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
      idempotencyRequired: false,
    })
    expect(summary.id).toBe("image.slice")
    expect("inputJsonSchema" in summary).toBe(false)
    expect("outputJsonSchema" in summary).toBe(false)
  })
})
