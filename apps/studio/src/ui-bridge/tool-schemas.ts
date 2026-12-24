import type {
  ToolActionKind,
  ToolParameterSchema,
} from "@medical-spatial/agent-sdk"
import {
  AnnotationCreatePointInputSchema,
  ApplyPatchInputSchema,
  CommentInspectInputSchema,
  CommentReplyInputSchema,
  DraftCreateInputSchema,
  DraftSubmitReviewInputSchema,
  EditStrokeInputSchema,
  ExecRequestAuthorizationInputSchema,
  ExecRunInputSchema,
  HistoryDiffInputSchema,
  ImageCropInputSchema,
  ImageMontageInputSchema,
  ImageSliceInputSchema,
  ObservationBundleInputSchema,
  RunInspectInputSchema,
  SegmentationInspectInputSchema,
  SpatialDistanceInputSchema,
  SpatialInspectDistanceInputSchema,
  operationSchemaToJsonSchema,
  projectOperationDescriptorToTool,
  type OperationEffect,
  type OperationToolBinding,
  type RuntimeOperationSchema,
} from "@medical-spatial/contracts"

export interface StudioToolSchemaMeta {
  readonly coreOperationId?: string
  readonly actionKind: ToolActionKind
  readonly parameters: ToolParameterSchema
  readonly hostBoundFields?: readonly string[]
  readonly units?: Readonly<Record<string, string>>
}

function projectFromContract(
  params: {
    readonly id: string
    readonly description: string
    readonly effect: OperationEffect
    readonly idempotencyRequired: boolean
    readonly schema: RuntimeOperationSchema<unknown>
  },
  binding: OperationToolBinding,
): StudioToolSchemaMeta {
  const projected = projectOperationDescriptorToTool(
    {
      id: params.id,
      description: params.description,
      effect: params.effect,
      idempotencyRequired: params.idempotencyRequired,
      inputJsonSchema: operationSchemaToJsonSchema(params.schema, {
        io: "input",
      }),
    },
    binding,
  )
  return {
    coreOperationId: projected.coreOperationId,
    actionKind: projected.actionKind,
    parameters: projected.parameters,
    ...(projected.hostBoundFields.length > 0
      ? { hostBoundFields: projected.hostBoundFields }
      : {}),
    ...(projected.units ? { units: projected.units } : {}),
  }
}

const COMPACT_ARTIFACT_REF_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    id: { type: "string" },
    revision: { type: "integer", minimum: 1 },
  },
  required: ["id", "revision"],
}

const COMPACT_VEC3_SCHEMA: Record<string, unknown> = {
  type: "array",
  items: { type: "number" },
  minItems: 3,
  maxItems: 3,
}

const COMPACT_DISTANCE_POINT_SCHEMA: Record<string, unknown> = {
  type: "object",
  description:
    'Endpoint: {"kind":"landmark","annotation":{id,revision}} or {"kind":"inline","pointLPS":[x,y,z]}.',
  properties: {
    kind: { type: "string", enum: ["landmark", "inline"] },
    annotation: COMPACT_ARTIFACT_REF_SCHEMA,
    pointLPS: COMPACT_VEC3_SCHEMA,
    label: { type: "string" },
  },
  required: ["kind"],
}

let cachedCatalog: Readonly<Record<string, StudioToolSchemaMeta>> | null = null

export function getStudioToolSchemaCatalog(): Readonly<
  Record<string, StudioToolSchemaMeta>
> {
  if (cachedCatalog) return cachedCatalog

  const commentReplyHostBound = [
    "commentId",
    "replyId",
    "deliveryId",
    "commentGrantId",
    "sessionId",
    "idempotencyKey",
  ] as const

  cachedCatalog = {
    "image.slice": projectFromContract(
      {
        id: "image.slice",
        description: "Read a single headless 2D slice at specified plane/index/window.",
        effect: "read",
        idempotencyRequired: false,
        schema: ImageSliceInputSchema,
      },
      {
        hostBoundFields: ["volume", "runId"],
        pickFields: ["plane", "sliceIndex", "windowWidth", "windowLevel"],
        overrides: {
          plane: {
            description: "Slice plane (axial|coronal|sagittal).",
          },
          sliceIndex: {
            minimum: 0,
            description: "0-based slice index.",
          },
          windowWidth: {
            description: "Window width (HU).",
          },
          windowLevel: {
            description: "Window level (HU).",
          },
        },
        units: {
          sliceIndex: "0-based voxel index",
          windowWidth: "HU",
          windowLevel: "HU",
        },
      },
    ),

    "comment.reply:ask": projectFromContract(
      {
        id: "comment.reply",
        description: "Post a read-only grounded reply to the authorized spatial comment.",
        effect: "comment-write",
        idempotencyRequired: true,
        schema: CommentReplyInputSchema,
      },
      {
        hostBoundFields: commentReplyHostBound,
        omitFields: ["candidate", "reviewId", "linkedReviewId"],
        pickFields: [
          "message",
          "observationIds",
          "evidenceRefs",
          "noChangeNeeded",
        ],
        overrides: {
          message: { description: "Grounded reply text citing observations." },
          observationIds: {
            type: "array",
            items: { type: "string" },
            description: "Cited observation IDs.",
          },
          evidenceRefs: {
            type: "array",
            items: { type: "object" },
            description: "Optional structured evidence refs.",
          },
          noChangeNeeded: {
            description: "True when no mask modification is required.",
          },
        },
      },
    ),

    "comment.reply:edit": projectFromContract(
      {
        id: "comment.reply",
        description:
          "Reply to an authorized spatial comment with observation citations and optional candidate/review link.",
        effect: "comment-write",
        idempotencyRequired: true,
        schema: CommentReplyInputSchema,
      },
      {
        hostBoundFields: commentReplyHostBound,
        pickFields: [
          "message",
          "observationIds",
          "evidenceRefs",
          "candidate",
          "reviewId",
          "linkedReviewId",
          "noChangeNeeded",
        ],
        overrides: {
          message: { description: "Grounded reply text." },
          observationIds: {
            type: "array",
            items: { type: "string" },
            description: "Cited observation IDs.",
          },
          evidenceRefs: {
            type: "array",
            items: { type: "object" },
            description: "Optional structured evidence refs.",
          },
          candidate: {
            type: "object",
            properties: {
              id: { type: "string" },
              revision: { type: "integer", minimum: 1 },
            },
            required: ["id", "revision"],
            description: "Candidate segmentation {id, revision}.",
          },
          reviewId: {
            type: "string",
            description: "Optional linked review ID.",
          },
          linkedReviewId: {
            type: "string",
            description: "Alias for reviewId.",
          },
          noChangeNeeded: {
            description: "True when no mask modification is required.",
          },
        },
      },
    ),

    "spatial.inspectDistance": projectFromContract(
      {
        id: "spatial.inspectDistance",
        description:
          "Inspect a pinned spatial.distance measurement artifact and staleness diagnostics.",
        effect: "read",
        idempotencyRequired: false,
        schema: SpatialInspectDistanceInputSchema,
      },
      {
        hostBoundFields: ["schemaVersion"],
        pickFields: ["measurement"],
        units: { distanceMm: "mm (patient LPS)" },
      },
    ),

    "annotation.createPoint": projectFromContract(
      {
        id: "annotation.createPoint",
        description:
          "Save a named patient-LPS 3D point landmark anchored to the pinned volume.",
        effect: "derive",
        idempotencyRequired: true,
        schema: AnnotationCreatePointInputSchema,
      },
      {
        hostBoundFields: [
          "schemaVersion",
          "frameId",
          "dicomFrameOfReferenceUID",
          "referenceArtifact",
          "idempotencyKey",
        ],
        pickFields: ["label", "pointLPS", "segmentId", "description", "name"],
        overrides: {
          label: { type: "string", description: "Landmark name." },
          pointLPS: {
            ...COMPACT_VEC3_SCHEMA,
            description: "3D LPS coordinate [x,y,z] (mm).",
          },
          segmentId: { type: "string" },
          description: { type: "string" },
          name: { type: "string" },
        },
        units: { pointLPS: "mm (patient LPS)" },
        actionKind: "write",
      },
    ),

    "spatial.distance": projectFromContract(
      {
        id: "spatial.distance",
        description:
          "Compute Euclidean point-to-point or surface-to-surface physical distance (mm).",
        effect: "derive",
        idempotencyRequired: true,
        schema: SpatialDistanceInputSchema,
      },
      {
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
        overrides: {
          definition: {
            description: '"point-to-point" or "surface-to-surface".',
          },
          pointA: COMPACT_DISTANCE_POINT_SCHEMA,
          pointB: COMPACT_DISTANCE_POINT_SCHEMA,
          meshA: { ...COMPACT_ARTIFACT_REF_SCHEMA, description: "First mesh {id,revision}." },
          meshB: { ...COMPACT_ARTIFACT_REF_SCHEMA, description: "Second mesh {id,revision}." },
          approximationMode: {
            description: "Surface mode (exact-continuous-triangle|vertex-sampled-approx).",
          },
          name: { type: "string", description: "Optional measurement name." },
        },
        units: {
          pointLPS: "mm (patient LPS)",
          distanceMm: "mm (patient LPS)",
        },
        actionKind: "compute",
      },
    ),

    "observation.bundle": projectFromContract(
      {
        id: "observation.bundle",
        description: "Collect multi-scale observations on pinned revisions.",
        effect: "read",
        idempotencyRequired: false,
        schema: ObservationBundleInputSchema,
      },
      {
        hostBoundFields: ["volume", "segmentation", "commentId", "runId"],
        pickFields: ["mode", "items", "verificationPillars", "windowWidth", "windowLevel"],
        overrides: {
          items: {
            type: "array",
            items: { type: "object" },
            description:
              "Observation items (image.overview|montage|crop|slice|sample, segmentation.inspect|overlay, spatial.volume, history.diff).",
          },
        },
        units: { windowWidth: "HU", windowLevel: "HU" },
      },
    ),

    "image.montage": projectFromContract(
      {
        id: "image.montage",
        description: "Read an ordered multi-slice montage.",
        effect: "read",
        idempotencyRequired: false,
        schema: ImageMontageInputSchema,
      },
      {
        hostBoundFields: ["volume", "segmentation", "runId"],
        pickFields: ["plane", "sliceIndices", "startSlice", "count", "windowWidth", "windowLevel"],
        units: {
          sliceIndices: "0-based voxel index",
          windowWidth: "HU",
          windowLevel: "HU",
        },
      },
    ),

    "image.crop": projectFromContract(
      {
        id: "image.crop",
        description: "Read a native-resolution ROI crop around an LPS anchor.",
        effect: "read",
        idempotencyRequired: false,
        schema: ImageCropInputSchema,
      },
      {
        hostBoundFields: ["volume", "runId"],
        pickFields: ["plane", "sliceIndex", "centerLPS", "anchorLPS", "sizePx"],
        overrides: {
          plane: { description: "Slice plane." },
          sliceIndex: { minimum: 0, description: "0-based slice index." },
          centerLPS: COMPACT_VEC3_SCHEMA,
          anchorLPS: COMPACT_VEC3_SCHEMA,
          sizePx: {
            type: "array",
            items: { type: "integer", minimum: 1 },
            minItems: 2,
            maxItems: 2,
          },
        },
        units: {
          sliceIndex: "0-based voxel index",
          centerLPS: "mm (patient LPS)",
          anchorLPS: "mm (patient LPS)",
          sizePx: "px",
        },
      },
    ),

    "segmentation.inspect": projectFromContract(
      {
        id: "segmentation.inspect",
        description: "Inspect segment labels, voxel counts, and digests.",
        effect: "read",
        idempotencyRequired: false,
        schema: SegmentationInspectInputSchema,
      },
      {
        hostBoundFields: ["segmentation"],
        pickFields: [],
      },
    ),

    "history.diff": projectFromContract(
      {
        id: "history.diff",
        description: "Compute per-segment voxel diff between two pinned revisions.",
        effect: "read",
        idempotencyRequired: false,
        schema: HistoryDiffInputSchema,
      },
      {
        hostBoundFields: ["from"],
        pickFields: ["to", "segmentIds"],
      },
    ),

    "comment.get": projectFromContract(
      {
        id: "comment.inspect",
        description: "Read spatial comment metadata, anchor, grants, and replies.",
        effect: "read",
        idempotencyRequired: false,
        schema: CommentInspectInputSchema,
      },
      {
        name: "comment.get",
        hostBoundFields: ["commentId"],
        pickFields: [],
      },
    ),

    "run.inspect": projectFromContract(
      {
        id: "run.inspect",
        description: "Inspect active ResearchRun status and event ledger.",
        effect: "read",
        idempotencyRequired: false,
        schema: RunInspectInputSchema,
      },
      {
        hostBoundFields: ["runId"],
        pickFields: [],
      },
    ),

    "draft.create": projectFromContract(
      {
        id: "draft.create",
        description: "Create a candidate draft from the pinned segmentation.",
        effect: "draft-write",
        idempotencyRequired: true,
        schema: DraftCreateInputSchema,
      },
      {
        hostBoundFields: ["base", "commentGrantId", "idempotencyKey"],
        pickFields: ["draftId"],
      },
    ),

    "draft.applyPatch": projectFromContract(
      {
        id: "segmentation.applyPatch",
        description: "Apply a bounded XOR mask patch inside authorized ROI.",
        effect: "draft-write",
        idempotencyRequired: true,
        schema: ApplyPatchInputSchema,
      },
      {
        name: "draft.applyPatch",
        hostBoundFields: ["roiIjk", "allowedSegmentIds", "commentGrantId", "idempotencyKey"],
        pickFields: [
          "draftId",
          "expectedHead",
          "segmentId",
          "bboxIjk",
          "expectedBeforeDigestSha256",
          "patchEncoding",
          "payloadBase64",
        ],
        overrides: {
          draftId: { type: "string" },
          expectedHead: COMPACT_ARTIFACT_REF_SCHEMA,
          segmentId: { type: "string" },
          bboxIjk: {
            type: "array",
            items: { type: "integer", minimum: 0 },
            minItems: 6,
            maxItems: 6,
          },
          expectedBeforeDigestSha256: { type: "string" },
          payloadBase64: { type: "string" },
        },
      },
    ),

    "draft.applyStroke": projectFromContract(
      {
        id: "annotation.applyStroke",
        description: "Apply a bounded brush/erase stroke inside authorized ROI.",
        effect: "draft-write",
        idempotencyRequired: true,
        schema: EditStrokeInputSchema,
      },
      {
        name: "draft.applyStroke",
        hostBoundFields: ["roiIjk", "allowedSegmentIds", "commentGrantId", "idempotencyKey"],
        pickFields: [
          "draftId",
          "expectedHead",
          "segmentId",
          "operation",
          "plane",
          "sliceIndex",
          "pointsLPS",
          "radiusMm",
        ],
        overrides: {
          draftId: { type: "string" },
          expectedHead: COMPACT_ARTIFACT_REF_SCHEMA,
          segmentId: { type: "string" },
          sliceIndex: { minimum: 0, description: "0-based slice index." },
          pointsLPS: { type: "array", items: COMPACT_VEC3_SCHEMA },
          radiusMm: { description: "Stroke radius (mm)." },
        },
        units: {
          sliceIndex: "0-based voxel index",
          pointsLPS: "mm (patient LPS)",
          radiusMm: "mm",
        },
      },
    ),

    "draft.submitReview": projectFromContract(
      {
        id: "draft.submitReview",
        description: "Submit verified candidate draft for human review.",
        effect: "submit-review",
        idempotencyRequired: true,
        schema: DraftSubmitReviewInputSchema,
      },
      {
        hostBoundFields: ["commentGrantId", "idempotencyKey"],
        pickFields: ["draftId", "expectedCandidate", "validationId", "note"],
        overrides: {
          draftId: { type: "string" },
          expectedCandidate: COMPACT_ARTIFACT_REF_SCHEMA,
          validationId: { type: "string" },
          note: { type: "string" },
        },
      },
    ),

    "exec.requestAuthorization": projectFromContract(
      {
        id: "exec.requestAuthorization",
        description: "Request single-use human compute authorization for a Python script.",
        effect: "derive",
        idempotencyRequired: true,
        schema: ExecRequestAuthorizationInputSchema,
      },
      {
        hostBoundFields: ["runId", "commentGrantId", "idempotencyKey"],
        pickFields: ["purpose", "codeSource"],
        actionKind: "compute",
      },
    ),

    "exec.run": projectFromContract(
      {
        id: "exec.run",
        description: "Execute an approved single-use Python research script.",
        effect: "derive",
        idempotencyRequired: true,
        schema: ExecRunInputSchema,
      },
      {
        hostBoundFields: ["idempotencyKey"],
        pickFields: ["authorizationId", "expectedBindingDigestSha256"],
        actionKind: "compute",
      },
    ),

    "ui.getViewState": {
      actionKind: "ui",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },

    "ui.viewerSnapshot": {
      actionKind: "ui",
      parameters: {
        type: "object",
        properties: {
          viewportId: { type: "string" },
          forModelInference: { type: "boolean" },
        },
        additionalProperties: false,
      },
    },

    "ui.focusAnchor": {
      actionKind: "ui",
      parameters: {
        type: "object",
        properties: {
          anchorId: { type: "string" },
          label: { type: "string" },
          plane: { type: "string", enum: ["axial", "coronal", "sagittal"] },
          sliceIndex: { type: "integer", minimum: 0 },
          worldLPS: {
            type: "array",
            items: { type: "number" },
            minItems: 3,
            maxItems: 3,
          },
        },
        required: ["anchorId", "label", "sliceIndex"],
        additionalProperties: false,
      },
      units: {
        sliceIndex: "0-based voxel index",
        worldLPS: "mm (patient LPS)",
      },
    },
  }

  return cachedCatalog
}
