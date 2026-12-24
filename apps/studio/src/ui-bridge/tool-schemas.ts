import type {
  ToolActionKind,
  ToolParameterSchema,
} from "@medical-spatial/agent-sdk"
import {
  AiListModelsInputSchema,
  AiRunSegmentationInputSchema,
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
import type { StudioToolWorkflowGroup } from "./contracts"

export interface StudioToolSchemaMeta {
  readonly coreOperationId?: string
  readonly description?: string
  readonly workflowGroup: StudioToolWorkflowGroup
  readonly actionKind: ToolActionKind
  readonly parameters: ToolParameterSchema
  readonly hostBoundFields?: readonly string[]
  readonly units?: Readonly<Record<string, string>>
}

function projectFromContract(
  params: {
    readonly id: string
    readonly workflowGroup: StudioToolWorkflowGroup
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
    description: params.description,
    workflowGroup: params.workflowGroup,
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
    '{"kind":"landmark","annotation":{id,revision}} or {"kind":"inline","pointLPS":[x,y,z]}.',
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
        workflowGroup: "observe",
        description: "Read a single 2D slice at specified plane/index/window.",
        effect: "read",
        idempotencyRequired: false,
        schema: ImageSliceInputSchema,
      },
      {
        hostBoundFields: ["volume", "runId"],
        pickFields: ["plane", "sliceIndex", "windowWidth", "windowLevel"],
        overrides: {
          plane: { description: "Slice plane (axial|coronal|sagittal)." },
          sliceIndex: { minimum: 0, description: "0-based slice index." },
          windowWidth: { description: "Window width (HU)." },
          windowLevel: { description: "Window level (HU)." },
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
        workflowGroup: "comment",
        description: "Post a read-only reply to the spatial comment.",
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
          message: { description: "Grounded reply text." },
          observationIds: {
            type: "array",
            items: { type: "string" },
            description: "Cited observation IDs.",
          },
          evidenceRefs: {
            type: "array",
            items: { type: "object" },
            description: "Evidence refs.",
          },
          noChangeNeeded: { description: "True if no mask edit needed." },
        },
      },
    ),

    "comment.reply:edit": projectFromContract(
      {
        id: "comment.reply",
        workflowGroup: "comment",
        description:
          "Reply to spatial comment with citations and optional candidate/review.",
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
            description: "Evidence refs.",
          },
          candidate: {
            ...COMPACT_ARTIFACT_REF_SCHEMA,
            description: "Candidate segmentation {id,revision}.",
          },
          reviewId: { type: "string", description: "Linked review ID." },
          linkedReviewId: { type: "string", description: "Alias for reviewId." },
          noChangeNeeded: { description: "True if no mask edit needed." },
        },
      },
    ),

    "spatial.inspectDistance": projectFromContract(
      {
        id: "spatial.inspectDistance",
        workflowGroup: "measure",
        description: "Inspect a pinned spatial.distance measurement artifact.",
        effect: "read",
        idempotencyRequired: false,
        schema: SpatialInspectDistanceInputSchema,
      },
      {
        hostBoundFields: ["schemaVersion"],
        pickFields: ["measurement"],
        overrides: {
          measurement: {
            ...COMPACT_ARTIFACT_REF_SCHEMA,
            description: "Distance measurement {id,revision}.",
          },
        },
        units: { distanceMm: "mm (patient LPS)" },
      },
    ),

    "annotation.createPoint": projectFromContract(
      {
        id: "annotation.createPoint",
        workflowGroup: "measure",
        description: "Save a patient-LPS 3D point landmark on pinned volume.",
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
          label: { type: "string", description: "Landmark label." },
          pointLPS: {
            ...COMPACT_VEC3_SCHEMA,
            description: "LPS [x,y,z] (mm).",
          },
          segmentId: { type: "string", description: "Segment ID." },
          description: { type: "string", description: "Note." },
          name: { type: "string", description: "Artifact name." },
        },
        units: { pointLPS: "mm (patient LPS)" },
        actionKind: "write",
      },
    ),

    "spatial.distance": projectFromContract(
      {
        id: "spatial.distance",
        workflowGroup: "measure",
        description: "Compute point-to-point or surface distance (mm).",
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
          definition: { description: "point-to-point|surface-to-surface." },
          pointA: COMPACT_DISTANCE_POINT_SCHEMA,
          pointB: COMPACT_DISTANCE_POINT_SCHEMA,
          meshA: { ...COMPACT_ARTIFACT_REF_SCHEMA, description: "Mesh A." },
          meshB: { ...COMPACT_ARTIFACT_REF_SCHEMA, description: "Mesh B." },
          approximationMode: { description: "Surface mode." },
          name: { type: "string", description: "Measurement name." },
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
        workflowGroup: "observe",
        description: "Collect multi-scale or 4-pillar verification bundle.",
        effect: "read",
        idempotencyRequired: false,
        schema: ObservationBundleInputSchema,
      },
      {
        hostBoundFields: ["volume", "commentId", "runId", "roiIjk"],
        pickFields: [
          "mode",
          "items",
          "segmentation",
          "baselineSegmentation",
          "draftId",
          "verificationPillars",
          "windowWidth",
          "windowLevel",
        ],
        overrides: {
          mode: { description: "observation|verification." },
          items: {
            type: "array",
            items: { type: "object" },
            description: "Observation items.",
          },
          segmentation: {
            ...COMPACT_ARTIFACT_REF_SCHEMA,
            description: "Candidate seg.",
          },
          baselineSegmentation: {
            ...COMPACT_ARTIFACT_REF_SCHEMA,
            description: "Baseline seg.",
          },
          draftId: { type: "string", description: "Draft ID." },
          verificationPillars: {
            type: "array",
            items: { type: "string" },
            description: "Pillars.",
          },
          windowWidth: { description: "WW (HU)." },
          windowLevel: { description: "WL (HU)." },
        },
        units: { windowWidth: "HU", windowLevel: "HU" },
      },
    ),

    "image.montage": projectFromContract(
      {
        id: "image.montage",
        workflowGroup: "observe",
        description: "Read an ordered multi-slice montage.",
        effect: "read",
        idempotencyRequired: false,
        schema: ImageMontageInputSchema,
      },
      {
        hostBoundFields: ["volume", "segmentation", "runId"],
        pickFields: [
          "plane",
          "sliceIndices",
          "startSlice",
          "count",
          "windowWidth",
          "windowLevel",
        ],
        overrides: {
          plane: { description: "Slice plane." },
          sliceIndices: {
            type: "array",
            items: { type: "integer", minimum: 0 },
            description: "0-based indices.",
          },
          startSlice: { minimum: 0, description: "Start slice." },
          count: { minimum: 1, description: "Slice count." },
          windowWidth: { description: "WW (HU)." },
          windowLevel: { description: "WL (HU)." },
        },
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
        workflowGroup: "observe",
        description: "Read native-resolution ROI crop around an LPS anchor.",
        effect: "read",
        idempotencyRequired: false,
        schema: ImageCropInputSchema,
      },
      {
        hostBoundFields: ["volume", "runId"],
        pickFields: ["plane", "sliceIndex", "centerLPS", "anchorLPS", "sizePx"],
        overrides: {
          plane: { description: "Slice plane." },
          sliceIndex: { minimum: 0, description: "0-based index." },
          centerLPS: { ...COMPACT_VEC3_SCHEMA, description: "Center LPS (mm)." },
          anchorLPS: { ...COMPACT_VEC3_SCHEMA, description: "Anchor LPS (mm)." },
          sizePx: {
            type: "array",
            items: { type: "integer", minimum: 1 },
            minItems: 2,
            maxItems: 2,
            description: "Crop [w,h] px.",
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
        workflowGroup: "observe",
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
        workflowGroup: "observe",
        description: "Compute per-segment voxel diff between revisions.",
        effect: "read",
        idempotencyRequired: false,
        schema: HistoryDiffInputSchema,
      },
      {
        hostBoundFields: ["from"],
        pickFields: ["to", "segmentIds"],
        overrides: {
          to: { ...COMPACT_ARTIFACT_REF_SCHEMA, description: "Target rev." },
          segmentIds: { type: "array", items: { type: "string" } },
        },
      },
    ),

    "comment.get": projectFromContract(
      {
        id: "comment.inspect",
        workflowGroup: "comment",
        description: "Read spatial comment anchor, grants, and replies.",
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
        workflowGroup: "review_run",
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
        workflowGroup: "draft_edit",
        description: "Create a candidate draft from pinned segmentation.",
        effect: "draft-write",
        idempotencyRequired: true,
        schema: DraftCreateInputSchema,
      },
      {
        hostBoundFields: ["base", "commentGrantId", "idempotencyKey"],
        pickFields: ["draftId"],
        overrides: {
          draftId: { type: "string", description: "Optional draft ID." },
        },
      },
    ),

    "draft.applyPatch": projectFromContract(
      {
        id: "segmentation.applyPatch",
        workflowGroup: "draft_edit",
        description: "Apply bounded XOR mask patch inside authorized ROI.",
        effect: "draft-write",
        idempotencyRequired: true,
        schema: ApplyPatchInputSchema,
      },
      {
        name: "draft.applyPatch",
        hostBoundFields: [
          "roiIjk",
          "allowedSegmentIds",
          "commentGrantId",
          "idempotencyKey",
        ],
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
          draftId: { type: "string", description: "Draft ID." },
          expectedHead: { ...COMPACT_ARTIFACT_REF_SCHEMA, description: "Expected head." },
          segmentId: { type: "string", description: "Segment ID." },
          bboxIjk: {
            type: "array",
            items: { type: "integer", minimum: 0 },
            minItems: 6,
            maxItems: 6,
            description: "Half-open IJK bbox.",
          },
          expectedBeforeDigestSha256: { type: "string", description: "Pre-patch SHA256." },
          patchEncoding: { type: "string", description: "rle-xor|bitmap-xor." },
          payloadBase64: { type: "string", description: "Base64 XOR payload." },
        },
      },
    ),

    "draft.applyStroke": projectFromContract(
      {
        id: "annotation.applyStroke",
        workflowGroup: "draft_edit",
        description: "Apply bounded brush/erase stroke inside authorized ROI.",
        effect: "draft-write",
        idempotencyRequired: true,
        schema: EditStrokeInputSchema,
      },
      {
        name: "draft.applyStroke",
        hostBoundFields: [
          "roiIjk",
          "allowedSegmentIds",
          "commentGrantId",
          "idempotencyKey",
        ],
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
          draftId: { type: "string", description: "Draft ID." },
          expectedHead: { ...COMPACT_ARTIFACT_REF_SCHEMA, description: "Expected head." },
          segmentId: { type: "string", description: "Segment ID." },
          operation: { type: "string", enum: ["paint", "erase"], description: "Op." },
          plane: { type: "string", enum: ["axial", "coronal", "sagittal"], description: "Plane." },
          sliceIndex: { minimum: 0, description: "0-based index." },
          pointsLPS: { type: "array", items: COMPACT_VEC3_SCHEMA, description: "LPS points (mm)." },
          radiusMm: { description: "Radius (mm)." },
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
        workflowGroup: "review_run",
        description: "Submit verified candidate draft for human review.",
        effect: "submit-review",
        idempotencyRequired: true,
        schema: DraftSubmitReviewInputSchema,
      },
      {
        hostBoundFields: ["commentGrantId", "idempotencyKey"],
        pickFields: [
          "draftId",
          "expectedCandidate",
          "validationId",
          "verificationId",
          "verificationEvidence",
          "requireVerificationEvidence",
          "expectedContentHash",
          "note",
        ],
        overrides: {
          draftId: { type: "string", description: "Draft ID." },
          expectedCandidate: { ...COMPACT_ARTIFACT_REF_SCHEMA, description: "Candidate." },
          validationId: { type: "string", description: "Validation ID." },
          verificationId: { type: "string", description: "Verification ID." },
          verificationEvidence: { type: "object", description: "4-pillar bundle." },
          requireVerificationEvidence: { type: "boolean", description: "Require 4-pillar." },
          expectedContentHash: { type: "string", description: "Content SHA256." },
          note: { type: "string", description: "Review note." },
        },
      },
    ),

    "exec.requestAuthorization": projectFromContract(
      {
        id: "exec.requestAuthorization",
        workflowGroup: "case_ai",
        description: "Request human compute authorization for Python script.",
        effect: "derive",
        idempotencyRequired: true,
        schema: ExecRequestAuthorizationInputSchema,
      },
      {
        hostBoundFields: ["runId", "commentGrantId", "idempotencyKey"],
        pickFields: [
          "purpose",
          "codeSource",
          "expectedOutputs",
          "environmentLock",
          "inputScope",
          "resourceBudget",
        ],
        overrides: {
          purpose: { type: "string", description: "Script purpose." },
          codeSource: { type: "string", description: "Python source." },
          expectedOutputs: { type: "object", description: "Expected outputs." },
          environmentLock: { type: "object", description: "Env lock." },
          inputScope: { type: "object", description: "Pinned input scope." },
          resourceBudget: { type: "object", description: "Resource limits." },
        },
        actionKind: "compute",
      },
    ),

    "exec.run": projectFromContract(
      {
        id: "exec.run",
        workflowGroup: "case_ai",
        description: "Execute an approved single-use Python research script.",
        effect: "derive",
        idempotencyRequired: true,
        schema: ExecRunInputSchema,
      },
      {
        hostBoundFields: ["idempotencyKey"],
        pickFields: ["authorizationId", "expectedBindingDigestSha256"],
        overrides: {
          authorizationId: { type: "string", description: "Auth card ID." },
          expectedBindingDigestSha256: { type: "string", description: "Binding SHA256." },
        },
        actionKind: "compute",
      },
    ),

    "ai.listModels": projectFromContract(
      {
        id: "ai.listModels",
        workflowGroup: "case_ai",
        description: "List specialized medical AI models, weights, and GPU status.",
        effect: "read",
        idempotencyRequired: false,
        schema: AiListModelsInputSchema,
      },
      {
        hostBoundFields: ["configKey"],
        pickFields: ["includeDisabled"],
        overrides: {
          includeDisabled: { type: "boolean", description: "Include disabled models." },
        },
        actionKind: "read",
      },
    ),

    "ai.runSegmentation": projectFromContract(
      {
        id: "ai.runSegmentation",
        workflowGroup: "case_ai",
        description: "Run Core-governed specialized AI segmentation on pinned volume.",
        effect: "derive",
        idempotencyRequired: true,
        schema: AiRunSegmentationInputSchema,
      },
      {
        hostBoundFields: ["volume", "runId", "configKey", "idempotencyKey"],
        pickFields: ["modelId", "backend", "device", "autoReconstruct3d"],
        overrides: {
          modelId: { type: "string", description: "Model ID (e.g. liver_lesions)." },
          backend: { type: "string", description: "Provider backend." },
          device: { type: "string", description: "auto|gpu|cpu." },
          autoReconstruct3d: { type: "boolean", description: "Auto build 3D mesh." },
        },
        actionKind: "compute",
      },
    ),

    "ui.getViewState": {
      description: "Read current Studio viewport state.",
      workflowGroup: "live_ui",
      actionKind: "ui",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },

    "ui.viewerSnapshot": {
      description: "Capture active viewport snapshot (no overlays).",
      workflowGroup: "live_ui",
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
      description: "Focus Studio viewport on target plane/slice/LPS.",
      workflowGroup: "live_ui",
      actionKind: "ui",
      parameters: {
        type: "object",
        properties: {
          anchorId: { type: "string" },
          label: { type: "string" },
          plane: { type: "string", enum: ["axial", "coronal", "sagittal"] },
          sliceIndex: { type: "integer", minimum: 0 },
          worldLPS: COMPACT_VEC3_SCHEMA,
        },
        required: ["anchorId", "label", "sliceIndex"],
        additionalProperties: false,
      },
      units: {
        sliceIndex: "0-based voxel index",
        worldLPS: "mm (patient LPS)",
      },
    },

    "ui.snapshot": {
      description: "Snapshot active @ui-sdk controls (excludes hidden/secret).",
      workflowGroup: "ui_control",
      actionKind: "ui",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },

    "ui.query": {
      description: "Query @ui-sdk controls or items by text/kind/within.",
      workflowGroup: "ui_control",
      actionKind: "ui",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string" },
          within: { type: "string" },
          kind: { type: "string" },
          closed: { type: "boolean" },
          from: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      },
    },

    "ui.act": {
      description: "Execute structured @ui-sdk steps (confirm-gated fail-closed).",
      workflowGroup: "ui_control",
      actionKind: "ui",
      parameters: {
        type: "object",
        properties: {
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: {
                ref: { type: "string" },
                action: { type: "string" },
                args: { type: "array" },
              },
              required: ["ref", "action"],
            },
          },
        },
        required: ["steps"],
        additionalProperties: false,
      },
    },
  }

  return cachedCatalog
}
