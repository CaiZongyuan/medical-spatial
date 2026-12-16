import { z } from "zod"
import {
  CommentDispatchIntentSchema,
  CommentGrantStatusSchema,
} from "./comments.js"
import { Sha256HexSchema } from "./dicom-decode.js"
import { SafePublicStringSchema } from "./mask-checkpoint.js"
import {
  ObservationBudgetCountersSchema,
  ObservationBudgetRemainingSchema,
  ObservationPlaneSchema,
  ObservationSamplingScaleSchema,
  ObservationTransformsAppliedSchema,
  ObservationViewStateSchema,
  VoxelBounds3DSchema,
} from "./obs.js"
import { SseResyncReasonSchema } from "./operations.js"
import { containsLocalFilesystemPath } from "./paths.js"
import { ActorTypeSchema } from "./service.js"
import { ArtifactRefSchema, SCHEMA_VERSION, Vec3Schema } from "./spatial.js"
import {
  ArtifactKindSchema,
  JobStatusSchema,
  SafeIdSchema,
  SafePublicTextSchema,
} from "./store.js"

// --- Constants ---

export const DEFAULT_RUN_MAX_STEPS = 100 as const
export const DEFAULT_RUN_MAX_OBSERVATIONS = 50 as const
export const DEFAULT_RUN_MAX_JOBS = 20 as const
export const DEFAULT_RUN_MAX_DURATION_MS = 3_600_000 as const
export const RUN_PARAMS_MAX_DEPTH = 8 as const
export const RUN_PARAMS_MAX_KEYS = 256 as const

const FORBIDDEN_RUN_PARAM_SECRET_KEY_RE =
  /(?:^|[_-])(?:token|access_?token|refresh_?token|auth_?token|bearer|secret|password|passwd|api_?key|authorization|credential|cookie|private_?key)(?:$|[_-])/i

const FORBIDDEN_RUN_PARAM_BEARER_VALUE_RE = /(?:^|[\s:;,"'=])Bearer\s+\S+/i

function normalizeParamKeyForSecretCheck(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[.\s]+/g, "_")
    .toLowerCase()
}

export function findForbiddenRunParamIssue(
  value: unknown,
  path: string[] = [],
  depth = 0,
  keyCounter: { count: number } = { count: 0 },
): string | null {
  if (depth > RUN_PARAMS_MAX_DEPTH) {
    return `Field "${path.join(".") || "params"}" exceeds maximum nesting depth (${RUN_PARAMS_MAX_DEPTH}).`
  }
  if (typeof value === "string") {
    if (containsLocalFilesystemPath(value)) {
      return `Field "${path.join(".") || "params"}" must not contain local filesystem paths.`
    }
    if (FORBIDDEN_RUN_PARAM_BEARER_VALUE_RE.test(value)) {
      return `Field "${path.join(".") || "params"}" must not contain Bearer credential tokens.`
    }
    return null
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const issue = findForbiddenRunParamIssue(
        value[i],
        [...path, String(i)],
        depth + 1,
        keyCounter,
      )
      if (issue) return issue
    }
    return null
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      keyCounter.count += 1
      if (keyCounter.count > RUN_PARAMS_MAX_KEYS) {
        return `Run params exceed maximum key budget (${RUN_PARAMS_MAX_KEYS}).`
      }
      if (
        FORBIDDEN_RUN_PARAM_SECRET_KEY_RE.test(key) ||
        FORBIDDEN_RUN_PARAM_SECRET_KEY_RE.test(
          normalizeParamKeyForSecretCheck(key),
        )
      ) {
        return `Run params must not contain secret or credential key "${key}".`
      }
      if (containsLocalFilesystemPath(key)) {
        return `Run params key "${key}" must not contain local filesystem paths.`
      }
      const issue = findForbiddenRunParamIssue(
        entry,
        [...path, key],
        depth + 1,
        keyCounter,
      )
      if (issue) return issue
    }
  }
  return null
}

export const SafeRunParamsSchema = z
  .record(z.string(), z.unknown())
  .superRefine((value, ctx) => {
    const issue = findForbiddenRunParamIssue(value, ["params"])
    if (issue) {
      ctx.addIssue({
        code: "custom",
        message: issue,
      })
    }
  })
export type SafeRunParams = z.infer<typeof SafeRunParamsSchema>

// --- Status & Kind Enums ---

export const ResearchRunStatusSchema = z.enum([
  "running",
  "cancelling",
  "completed",
  "completed_no_changes",
  "partial_failure",
  "cancelled",
  "failed",
])
export type ResearchRunStatus = z.infer<typeof ResearchRunStatusSchema>

export const ResearchRunTerminalStatusSchema = z.enum([
  "completed",
  "completed_no_changes",
  "partial_failure",
  "cancelled",
  "failed",
])
export type ResearchRunTerminalStatus = z.infer<
  typeof ResearchRunTerminalStatusSchema
>

export const ResearchRunCompleteStatusSchema = z.enum([
  "completed",
  "completed_no_changes",
  "partial_failure",
  "failed",
])
export type ResearchRunCompleteStatus = z.infer<
  typeof ResearchRunCompleteStatusSchema
>

export const ResearchRunEventKindSchema = z.enum([
  "run.started",
  "step.recorded",
  "observation.recorded",
  "job.linked",
  "job.updated",
  "review.linked",
  "review.verdict_linked",
  "run.cancelling",
  "run.completed",
  "run.cancelled",
  "run.failed",
])
export type ResearchRunEventKind = z.infer<typeof ResearchRunEventKindSchema>

export const ResearchRunStepStatusSchema = z.enum([
  "started",
  "succeeded",
  "partial",
  "failed",
  "cancelled",
  "skipped",
])
export type ResearchRunStepStatus = z.infer<typeof ResearchRunStepStatusSchema>

// --- Budget & Pinned Input Revisions ---

export const ResearchRunBudgetSchema = z.looseObject({
  maxSteps: z.number().int().min(1).max(10_000).default(DEFAULT_RUN_MAX_STEPS),
  maxObservations: z
    .number()
    .int()
    .min(1)
    .max(5_000)
    .default(DEFAULT_RUN_MAX_OBSERVATIONS),
  maxJobs: z.number().int().min(1).max(1_000).default(DEFAULT_RUN_MAX_JOBS),
  maxDurationMs: z
    .number()
    .int()
    .min(1_000)
    .max(86_400_000)
    .default(DEFAULT_RUN_MAX_DURATION_MS),
  maxObservationFrames: z.number().int().min(1).optional(),
  maxObservationPixels: z.number().int().min(1).optional(),
  maxObservationBytes: z.number().int().min(1).optional(),
  maxObservationElapsedMs: z.number().int().min(1).optional(),
  maxOutputBytes: z.number().int().min(1).optional(),
})
export type ResearchRunBudget = z.infer<typeof ResearchRunBudgetSchema>

export const ResearchRunBudgetUsageSchema = z.looseObject({
  stepsUsed: z.number().int().nonnegative(),
  observationsUsed: z.number().int().nonnegative(),
  jobsLinked: z.number().int().nonnegative(),
  elapsedMs: z.number().int().nonnegative(),
  observationFramesUsed: z.number().int().nonnegative().default(0),
  observationPixelsUsed: z.number().int().nonnegative().default(0),
  observationBytesUsed: z.number().int().nonnegative().default(0),
  observationElapsedMsUsed: z.number().int().nonnegative().default(0),
  exceeded: z.boolean(),
})
export type ResearchRunBudgetUsage = z.infer<
  typeof ResearchRunBudgetUsageSchema
>

export const ResearchRunInputRevisionInputSchema = z.looseObject({
  role: SafeIdSchema.describe(
    "Semantic role for the pinned input revision (e.g. volume, segmentation, mesh, scene).",
  ),
  artifact: ArtifactRefSchema.describe(
    "Pinned artifact reference ({ id, revision }).",
  ),
  segmentIds: z
    .array(SafeIdSchema)
    .min(1)
    .optional()
    .describe("Optional target segmentIds within this pinned revision."),
})
export type ResearchRunInputRevisionInput = z.infer<
  typeof ResearchRunInputRevisionInputSchema
>

export const ResearchRunInputRevisionSchema = z.looseObject({
  role: SafeIdSchema,
  artifact: ArtifactRefSchema,
  kind: ArtifactKindSchema,
  contentSha256: Sha256HexSchema,
  segmentIds: z.array(SafeIdSchema).default([]),
})
export type ResearchRunInputRevision = z.infer<
  typeof ResearchRunInputRevisionSchema
>

export const ResearchRunEvidenceSpatialMappingSchema = z.looseObject({
  frameId: z.string().min(1).nullable().default(null),
  plane: ObservationPlaneSchema.nullable().default(null),
  sliceIndex: z.number().int().nullable().default(null),
  pixelConvention: z.string().min(1).nullable().default(null),
  originLPS: Vec3Schema.nullable().default(null),
  stepULPS: Vec3Schema.nullable().default(null),
  stepVLPS: Vec3Schema.nullable().default(null),
  actualVoxelBounds: VoxelBounds3DSchema.nullable().default(null),
  requestedVoxelBounds: VoxelBounds3DSchema.nullable().default(null),
  clipped: z.boolean().nullable().default(null),
  missingFrameFlag: z.boolean().nullable().default(null),
  windowWidth: z.number().finite().positive().nullable().default(null),
  windowLevel: z.number().finite().nullable().default(null),
  transformsApplied: ObservationTransformsAppliedSchema.nullable().default(null),
})
export type ResearchRunEvidenceSpatialMapping = z.infer<
  typeof ResearchRunEvidenceSpatialMappingSchema
>

export const ResearchRunReconstructionRecipeSchema = z.looseObject({
  operationId: SafeIdSchema,
  operationVersion: z.string().min(1).nullable().default(null),
  inputRefs: z.array(ArtifactRefSchema).default([]),
  params: SafeRunParamsSchema.default({}),
  canonicalDigestSha256: Sha256HexSchema,
})
export type ResearchRunReconstructionRecipe = z.infer<
  typeof ResearchRunReconstructionRecipeSchema
>

export const ResearchRunEvidenceAnomalySchema = z.looseObject({
  code: z.string().min(1),
  message: SafePublicTextSchema,
  severity: z.enum(["info", "warning", "error"]).default("warning"),
})
export type ResearchRunEvidenceAnomaly = z.infer<
  typeof ResearchRunEvidenceAnomalySchema
>

export const ResearchRunObservationRefSchema = z.looseObject({
  observationId: SafeIdSchema,
  imageAssetId: SafeIdSchema.optional(),
  companionImageAssetIds: z.array(SafeIdSchema).optional(),
  samplingScale: ObservationSamplingScaleSchema.optional(),
  plane: ObservationPlaneSchema.optional(),
  sliceIndex: z.number().int().optional(),
  coveredSliceIndices: z.array(z.number().int()).optional(),
  label: SafePublicStringSchema.optional(),
  pixelCount: z.number().int().nonnegative().optional(),
  byteLength: z.number().int().nonnegative().optional(),
  widthPx: z.number().int().min(1).optional(),
  heightPx: z.number().int().min(1).optional(),
  renderedWidthPx: z.number().int().min(1).optional(),
  renderedHeightPx: z.number().int().min(1).optional(),
  deliveredWidthPx: z.number().int().min(1).optional(),
  deliveredHeightPx: z.number().int().min(1).optional(),
  providerDownsampleRatio: z.number().finite().positive().max(1).optional(),
  frameCount: z.number().int().nonnegative().optional(),
  missingFrameCount: z.number().int().nonnegative().optional(),
  suitableForPreciseWrite: z.boolean().optional(),
  isNativeResolution: z.boolean().optional(),
  spatialMapping: ResearchRunEvidenceSpatialMappingSchema.optional(),
  observationViewState: ObservationViewStateSchema.optional(),
  reconstructionRecipe: ResearchRunReconstructionRecipeSchema.optional(),
  segmentIds: z.array(SafeIdSchema).optional(),
  algorithmVersion: z.string().min(1).max(128).optional(),
  engineVersion: z.string().min(1).max(128).optional(),
  environmentVersion: SafePublicStringSchema.optional(),
  durationMs: z.number().int().nonnegative().optional(),
  anomalies: z.array(ResearchRunEvidenceAnomalySchema).optional(),
})
export type ResearchRunObservationRef = z.infer<
  typeof ResearchRunObservationRefSchema
>

export const ResearchRunObservationLedgerEntrySchema = z.looseObject({
  seq: z.number().int().min(1),
  stepId: SafeIdSchema,
  observationId: SafeIdSchema,
  operationId: SafeIdSchema,
  samplingScale: ObservationSamplingScaleSchema.nullable(),
  plane: ObservationPlaneSchema.nullable(),
  sliceIndex: z.number().int().nullable(),
  coveredSliceIndices: z.array(z.number().int()).default([]),
  imageAssetId: SafeIdSchema.nullable(),
  widthPx: z.number().int().min(1).nullable(),
  heightPx: z.number().int().min(1).nullable(),
  frameCount: z.number().int().nonnegative(),
  pixelCount: z.number().int().nonnegative(),
  byteLength: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  suitableForPreciseWrite: z.boolean().nullable(),
  missingFrameCount: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
})
export type ResearchRunObservationLedgerEntry = z.infer<
  typeof ResearchRunObservationLedgerEntrySchema
>

export const ResearchRunObservationLedgerSchema = z.looseObject({
  runId: SafeIdSchema,
  totals: ObservationBudgetCountersSchema,
  limits: z.looseObject({
    maxObservations: z.number().int().min(1),
    maxFrames: z.number().int().min(1).nullable(),
    maxPixels: z.number().int().min(1).nullable(),
    maxBytes: z.number().int().min(1).nullable(),
    maxElapsedMs: z.number().int().min(1).nullable(),
  }),
  remaining: ObservationBudgetRemainingSchema,
  exceeded: z.boolean(),
  entries: z.array(ResearchRunObservationLedgerEntrySchema),
})
export type ResearchRunObservationLedger = z.infer<
  typeof ResearchRunObservationLedgerSchema
>

// --- Distinct Status Views (Run vs Tool/Comment Grant vs Medical Review) ---

export const ResearchRunToolAuthorizationSchema = z.looseObject({
  commentId: SafeIdSchema.nullable(),
  deliveryId: SafeIdSchema.nullable(),
  commentGrantId: SafeIdSchema.nullable(),
  grantIntent: CommentDispatchIntentSchema.nullable(),
  grantStatus: CommentGrantStatusSchema.nullable(),
  allowMaskWrite: z.boolean(),
  allowDraftCreate: z.boolean(),
  allowSubmitReview: z.boolean(),
  allowReviewVerdict: z.literal(false),
  allowedSegments: z.array(SafeIdSchema),
})
export type ResearchRunToolAuthorization = z.infer<
  typeof ResearchRunToolAuthorizationSchema
>

export const ResearchRunReviewSummarySchema = z.looseObject({
  linkedReviewIds: z.array(SafeIdSchema),
  pendingReviewIds: z.array(SafeIdSchema),
  approvedReviewIds: z.array(SafeIdSchema),
  rejectedReviewIds: z.array(SafeIdSchema),
  approvedHeadMutatedByRun: z.literal(false),
})
export type ResearchRunReviewSummary = z.infer<
  typeof ResearchRunReviewSummarySchema
>

export const ResearchRunLinkedJobSchema = z.looseObject({
  jobId: SafeIdSchema,
  operationName: z.string().min(1),
  status: JobStatusSchema,
  linkedAtSeq: z.number().int().min(1),
  receiptOperationId: SafeIdSchema.nullable(),
  completedAt: z.iso.datetime().nullable(),
  errorCode: z.string().min(1).nullable(),
})
export type ResearchRunLinkedJob = z.infer<typeof ResearchRunLinkedJobSchema>

export const ResearchRunPreservedOutputsSchema = z.looseObject({
  succeededStepCount: z.number().int().nonnegative(),
  failedStepCount: z.number().int().nonnegative(),
  cancelledStepCount: z.number().int().nonnegative(),
  outputArtifacts: z.array(ArtifactRefSchema),
  receiptOperationIds: z.array(SafeIdSchema),
  observationIds: z.array(SafeIdSchema),
  linkedReviewIds: z.array(SafeIdSchema),
})
export type ResearchRunPreservedOutputs = z.infer<
  typeof ResearchRunPreservedOutputsSchema
>

// --- Core Persisted Records ---

export const ResearchRunRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  title: SafePublicStringSchema,
  question: SafePublicTextSchema.nullable(),
  initiatorActorId: SafeIdSchema,
  initiatorActorType: ActorTypeSchema,
  status: ResearchRunStatusSchema,
  terminalReason: SafePublicTextSchema.nullable(),
  inputRevisions: z.array(ResearchRunInputRevisionSchema),
  commentId: SafeIdSchema.nullable(),
  deliveryId: SafeIdSchema.nullable(),
  commentGrantId: SafeIdSchema.nullable(),
  budget: ResearchRunBudgetSchema,
  budgetUsage: ResearchRunBudgetUsageSchema,
  latestSeq: z.number().int().nonnegative(),
  eventCount: z.number().int().nonnegative(),
  linkedJobIds: z.array(SafeIdSchema),
  linkedReviewIds: z.array(SafeIdSchema),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
  cancelledAt: z.iso.datetime().nullable(),
  cancelledBy: SafeIdSchema.nullable(),
  derivedFromRunId: SafeIdSchema.nullable().optional().default(null),
  sourceManifestRef: ArtifactRefSchema.nullable().optional().default(null),
  latestArchiveRef: ArtifactRefSchema.nullable().optional().default(null),
})
export type ResearchRunRecord = z.infer<typeof ResearchRunRecordSchema>

export const ResearchRunEventRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  eventId: SafeIdSchema,
  runId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  seq: z.number().int().min(1),
  workspaceEventSeq: z.number().int().min(1).nullable(),
  eventKind: ResearchRunEventKindSchema,
  stepId: SafeIdSchema,
  parentStepId: SafeIdSchema.nullable(),
  operationId: SafeIdSchema,
  operationVersion: z.string().min(1).nullable(),
  stepStatus: ResearchRunStepStatusSchema,
  actorId: SafeIdSchema,
  params: SafeRunParamsSchema,
  inputs: z.array(ArtifactRefSchema),
  outputs: z.array(ArtifactRefSchema),
  receiptOperationId: SafeIdSchema.nullable(),
  jobId: SafeIdSchema.nullable(),
  reviewId: SafeIdSchema.nullable(),
  observationRef: ResearchRunObservationRefSchema.nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  errorCode: z.string().min(1).nullable(),
  errorMessage: SafePublicTextSchema.nullable(),
  createdAt: z.iso.datetime(),
})
export type ResearchRunEventRecord = z.infer<
  typeof ResearchRunEventRecordSchema
>

export const ResearchRunSnapshotDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  run: ResearchRunRecordSchema,
  toolAuthorization: ResearchRunToolAuthorizationSchema,
  reviewSummary: ResearchRunReviewSummarySchema,
  linkedJobs: z.array(ResearchRunLinkedJobSchema),
  preservedOutputs: ResearchRunPreservedOutputsSchema,
  observationLedger: ResearchRunObservationLedgerSchema.optional(),
  earliestRetainedSeq: z.number().int().nonnegative(),
  latestSeq: z.number().int().nonnegative(),
  events: z.array(ResearchRunEventRecordSchema),
})
export type ResearchRunSnapshotData = z.infer<
  typeof ResearchRunSnapshotDataSchema
>

// --- Run SSE Envelopes ---

export const RunSseEventEnvelopeSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  seq: z.number().int().min(1),
  workspaceEventSeq: z.number().int().min(1).nullable(),
  event: ResearchRunEventRecordSchema,
})
export type RunSseEventEnvelope = z.infer<typeof RunSseEventEnvelopeSchema>

export const RunSseResyncSnapshotSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  resyncRequired: z.literal(true),
  reason: SseResyncReasonSchema,
  runId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  requestedAfterSeq: z.number().int().nonnegative(),
  earliestRetainedSeq: z.number().int().nonnegative(),
  latestSeq: z.number().int().nonnegative(),
  snapshot: ResearchRunSnapshotDataSchema,
  generatedAt: z.iso.datetime(),
})
export type RunSseResyncSnapshot = z.infer<typeof RunSseResyncSnapshotSchema>

// --- Operation 1: run.create ---

export const RunCreateInputSchema = z.looseObject({
  runId: SafeIdSchema.optional().describe(
    "Optional explicit research run identifier.",
  ),
  title: SafePublicStringSchema.refine((v) => v.trim().length > 0, {
    message: "Run title must be a non-empty string.",
  }).describe("Human-readable title for the research run."),
  question: SafePublicTextSchema.optional().describe(
    "Optional research question or hypothesis tracked by this run.",
  ),
  inputRevisions: z
    .array(ResearchRunInputRevisionInputSchema)
    .min(1)
    .max(64)
    .describe(
      "Pinned project artifact revisions establishing the immutable input baseline for this run.",
    ),
  commentId: SafeIdSchema.optional().describe(
    "Optional spatial comment ID associated with this run.",
  ),
  deliveryId: SafeIdSchema.optional().describe(
    "Optional comment delivery ID associated with this run.",
  ),
  commentGrantId: SafeIdSchema.optional().describe(
    "Optional comment authorization grant ID bound to this run (must match principal.commentGrantId when set).",
  ),
  budget: ResearchRunBudgetSchema.optional().describe(
    "Optional execution budget (maxSteps, maxObservations, maxJobs, maxDurationMs).",
  ),
})
export type RunCreateInput = z.infer<typeof RunCreateInputSchema>

export const RunCreateOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  run: ResearchRunRecordSchema,
  initialEvent: ResearchRunEventRecordSchema,
  toolAuthorization: ResearchRunToolAuthorizationSchema,
  reviewSummary: ResearchRunReviewSummarySchema,
})
export type RunCreateOutput = z.infer<typeof RunCreateOutputSchema>

// --- Operation 2: run.recordStep ---

export const RunRecordStepInputSchema = z.looseObject({
  runId: SafeIdSchema.describe("Target active research run identifier."),
  stepId: SafeIdSchema.optional().describe(
    "Optional explicit step identifier recorded on the monotonic run event.",
  ),
  parentStepId: SafeIdSchema.nullable()
    .optional()
    .describe("Optional parent stepId within the same research run."),
  eventKind: z
    .enum([
      "step.recorded",
      "observation.recorded",
      "job.linked",
      "job.updated",
      "review.linked",
      "review.verdict_linked",
    ])
    .optional()
    .default("step.recorded")
    .describe("Structured run event kind."),
  operationId: SafeIdSchema.describe(
    "Operation identifier executed in this step (e.g. image.slice, spatial.volume, draft.submitReview).",
  ),
  operationVersion: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("Optional semantic version of the executed operation."),
  stepStatus: ResearchRunStepStatusSchema.optional()
    .default("succeeded")
    .describe("Outcome status of this recorded step."),
  params: SafeRunParamsSchema.optional()
    .default({})
    .describe(
      "Sanitized operation parameters (must contain zero local filesystem paths or secret keys).",
    ),
  inputs: z
    .array(ArtifactRefSchema)
    .max(64)
    .optional()
    .default([])
    .describe("Pinned input artifact revisions consumed by this step."),
  outputs: z
    .array(ArtifactRefSchema)
    .max(64)
    .optional()
    .default([])
    .describe("Pinned output artifact revisions produced by this step."),
  receiptOperationId: SafeIdSchema.optional().describe(
    "Optional Core operation receipt ID proving durable execution.",
  ),
  jobId: SafeIdSchema.optional().describe(
    "Optional Core background job ID linked to this run (cancelled atomically if the run is cancelled).",
  ),
  reviewId: SafeIdSchema.optional().describe(
    "Optional ReviewRequest ID linked to this run (never auto-approved by run completion).",
  ),
  observationRef: ResearchRunObservationRefSchema.optional().describe(
    "Optional visual observation evidence reference produced by this step.",
  ),
  durationMs: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Optional measured step duration in milliseconds."),
  errorCode: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("Optional Core error code when stepStatus is failed/partial/cancelled."),
  errorMessage: SafePublicTextSchema.optional().describe(
    "Optional public error message when stepStatus is failed/partial/cancelled.",
  ),
})
export type RunRecordStepInput = z.infer<typeof RunRecordStepInputSchema>

export const RunRecordStepOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  run: ResearchRunRecordSchema,
  event: ResearchRunEventRecordSchema,
})
export type RunRecordStepOutput = z.infer<typeof RunRecordStepOutputSchema>

// --- Operation 3: run.complete ---

export const RunCompleteInputSchema = z.looseObject({
  runId: SafeIdSchema.describe("Target active research run identifier."),
  status: ResearchRunCompleteStatusSchema.optional()
    .default("completed")
    .describe(
      "Terminal run status: 'completed', 'completed_no_changes', 'partial_failure', or 'failed'.",
    ),
  terminalReason: SafePublicTextSchema.refine((v) => v.trim().length > 0, {
    message: "terminalReason must be a non-empty string.",
  }).describe(
    "Explicit human-readable reason explaining the terminal run outcome.",
  ),
})
export type RunCompleteInput = z.infer<typeof RunCompleteInputSchema>

export const RunCompleteOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  run: ResearchRunRecordSchema,
  terminalEvent: ResearchRunEventRecordSchema,
  toolAuthorization: ResearchRunToolAuthorizationSchema,
  reviewSummary: ResearchRunReviewSummarySchema,
  linkedJobs: z.array(ResearchRunLinkedJobSchema),
  preservedOutputs: ResearchRunPreservedOutputsSchema,
})
export type RunCompleteOutput = z.infer<typeof RunCompleteOutputSchema>

// --- Operation 4: run.cancel ---

export const RunCancelInputSchema = z.looseObject({
  runId: SafeIdSchema.describe("Target research run identifier to cancel."),
  reason: SafePublicTextSchema.refine((v) => v.trim().length > 0, {
    message: "Cancel reason must be a non-empty string.",
  }).describe("Explicit cancellation reason recorded on the run and terminal event."),
})
export type RunCancelInput = z.infer<typeof RunCancelInputSchema>

export const RunCancelOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  run: ResearchRunRecordSchema,
  cancelEvent: ResearchRunEventRecordSchema,
  cancelledJobIds: z.array(SafeIdSchema),
  alreadyCancelled: z.boolean(),
  toolAuthorization: ResearchRunToolAuthorizationSchema,
  reviewSummary: ResearchRunReviewSummarySchema,
  linkedJobs: z.array(ResearchRunLinkedJobSchema),
  preservedOutputs: ResearchRunPreservedOutputsSchema,
})
export type RunCancelOutput = z.infer<typeof RunCancelOutputSchema>

// --- Operation 5: run.inspect ---

export const RunInspectInputSchema = z.looseObject({
  runId: SafeIdSchema.describe("Research run identifier to inspect."),
  includeEvents: z
    .boolean()
    .optional()
    .default(true)
    .describe("Whether to include ordered monotonic run events in the snapshot."),
  afterSeq: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Optional sequence cursor returning events strictly after afterSeq."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe("Optional maximum number of events to return."),
})
export type RunInspectInput = z.infer<typeof RunInspectInputSchema>

export const RunInspectOutputSchema = ResearchRunSnapshotDataSchema
export type RunInspectOutput = z.infer<typeof RunInspectOutputSchema>

// --- Operation 6: run.list ---

export const RunListInputSchema = z.looseObject({
  status: ResearchRunStatusSchema.optional().describe(
    "Optional filter by research run status.",
  ),
  commentId: SafeIdSchema.optional().describe(
    "Optional filter by associated spatial commentId.",
  ),
  deliveryId: SafeIdSchema.optional().describe(
    "Optional filter by associated comment deliveryId.",
  ),
  initiatorActorId: SafeIdSchema.optional().describe(
    "Optional filter by authenticated initiator actorId.",
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .default(50)
    .describe("Maximum number of runs to return (1..200)."),
  cursor: z.string().max(512).optional().describe("Opaque pagination cursor."),
})
export type RunListInput = z.infer<typeof RunListInputSchema>

export const RunListOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  totalCount: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
  items: z.array(ResearchRunRecordSchema),
})
export type RunListOutput = z.infer<typeof RunListOutputSchema>

// --- Operation 7: run.listEvents ---

export const RunListEventsInputSchema = z.looseObject({
  runId: SafeIdSchema.describe("Research run identifier."),
  afterSeq: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .default(0)
    .describe("Return events with seq strictly greater than afterSeq."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .default(200)
    .describe("Maximum number of events to return (1..500)."),
  retentionLimit: z
    .number()
    .int()
    .min(1)
    .max(10_000)
    .optional()
    .describe("Optional retention window size for evaluating resyncRequired."),
})
export type RunListEventsInput = z.infer<typeof RunListEventsInputSchema>

export const RunListEventsOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  runId: SafeIdSchema,
  runStatus: ResearchRunStatusSchema,
  requestedAfterSeq: z.number().int().nonnegative(),
  earliestRetainedSeq: z.number().int().nonnegative(),
  latestSeq: z.number().int().nonnegative(),
  resyncRequired: z.boolean(),
  events: z.array(ResearchRunEventRecordSchema),
})
export type RunListEventsOutput = z.infer<typeof RunListEventsOutputSchema>

// =============================================================================
// MS-39 (RUN-01.b): Research Run Evidence Archive, Read-Only Replay & Recompute
// =============================================================================

export const ResearchRunSequenceRangeSchema = z
  .looseObject({
    fromSequence: z.number().int().min(1),
    toSequence: z.number().int().min(1),
  })
  .superRefine((val, ctx) => {
    if (val.toSequence < val.fromSequence) {
      ctx.addIssue({
        code: "custom",
        message: "sequenceRange.toSequence must be >= sequenceRange.fromSequence.",
      })
    }
  })
export type ResearchRunSequenceRange = z.infer<
  typeof ResearchRunSequenceRangeSchema
>

export const ResearchRunEvidencePinModeSchema = z.enum([
  "pinned_asset",
  "deterministic_recipe",
  "pinned_asset_and_recipe",
])
export type ResearchRunEvidencePinMode = z.infer<
  typeof ResearchRunEvidencePinModeSchema
>

export const ResearchRunEvidenceDimensionsSchema = z.looseObject({
  widthPx: z.number().int().min(1).nullable(),
  heightPx: z.number().int().min(1).nullable(),
  frameCount: z.number().int().nonnegative().default(1),
  pixelCount: z.number().int().nonnegative().nullable(),
})
export type ResearchRunEvidenceDimensions = z.infer<
  typeof ResearchRunEvidenceDimensionsSchema
>

export const ResearchRunEvidenceCostSchema = z.looseObject({
  durationMs: z.number().int().nonnegative().nullable().default(null),
  frameCount: z.number().int().nonnegative().default(1),
  pixelCount: z.number().int().nonnegative().nullable().default(null),
  byteLength: z.number().int().nonnegative().nullable().default(null),
})
export type ResearchRunEvidenceCost = z.infer<
  typeof ResearchRunEvidenceCostSchema
>

export const ResearchRunPinnedAssetSchema = z.looseObject({
  assetId: SafeIdSchema,
  sourceAssetId: SafeIdSchema.nullable().default(null),
  sha256: Sha256HexSchema,
  byteLength: z.number().int().nonnegative(),
  mediaType: z.string().min(1),
  retentionProtected: z.literal(true),
  retentionPinId: SafeIdSchema.nullable().default(null),
})
export type ResearchRunPinnedAsset = z.infer<
  typeof ResearchRunPinnedAssetSchema
>

export const ResearchRunObservationEvidenceSchema = z
  .looseObject({
    evidenceId: SafeIdSchema,
    observationId: SafeIdSchema,
    stepSeq: z.number().int().min(1),
    stepId: SafeIdSchema,
    label: SafePublicStringSchema.nullable().default(null),
    pinMode: ResearchRunEvidencePinModeSchema,
    pinnedAsset: ResearchRunPinnedAssetSchema.nullable().default(null),
    reconstructionRecipe: ResearchRunReconstructionRecipeSchema.nullable().default(
      null,
    ),
    segmentIds: z.array(SafeIdSchema).default([]),
    actualOutputDimensions: ResearchRunEvidenceDimensionsSchema,
    spatialMapping: ResearchRunEvidenceSpatialMappingSchema,
    algorithmVersion: z.string().min(1),
    engineVersion: z.string().min(1),
    environmentVersion: SafePublicStringSchema,
    cost: ResearchRunEvidenceCostSchema,
    exceptions: z.array(ResearchRunEvidenceAnomalySchema).default([]),
    anomalies: z.array(ResearchRunEvidenceAnomalySchema).default([]),
  })
  .superRefine((entry, ctx) => {
    if (!entry.pinnedAsset && !entry.reconstructionRecipe) {
      ctx.addIssue({
        code: "custom",
        message:
          "Observation evidence must pin either an actual stored asset or a deterministic reconstruction recipe with canonical digest.",
      })
    }
  })
export type ResearchRunObservationEvidence = z.infer<
  typeof ResearchRunObservationEvidenceSchema
>

export const ResearchRunArchivedOutputArtifactSchema = z.looseObject({
  artifact: ArtifactRefSchema,
  kind: ArtifactKindSchema,
  contentSha256: Sha256HexSchema,
  segmentIds: z.array(SafeIdSchema).default([]),
  producedAtSeq: z.number().int().min(1),
  stepId: SafeIdSchema,
  operationId: SafeIdSchema,
  pinnedAssetIds: z.array(SafeIdSchema).default([]),
})
export type ResearchRunArchivedOutputArtifact = z.infer<
  typeof ResearchRunArchivedOutputArtifactSchema
>

export const ResearchRunVerdictSnapshotSchema = z.looseObject({
  reviewId: SafeIdSchema,
  draftId: SafeIdSchema,
  candidate: ArtifactRefSchema,
  contentHash: Sha256HexSchema,
  status: z.enum(["pending", "approved", "rejected"]),
  decidedBy: SafeIdSchema.nullable(),
  decidedAt: z.iso.datetime().nullable(),
  decisionReason: SafePublicTextSchema.nullable(),
  approvedHeadAtSnapshot: ArtifactRefSchema.nullable(),
  linkedAtSeq: z.number().int().min(1).nullable(),
  verdictEventSeq: z.number().int().min(1).nullable(),
})
export type ResearchRunVerdictSnapshot = z.infer<
  typeof ResearchRunVerdictSnapshotSchema
>

export const ResearchRunArchiveStepRecordSchema = z.looseObject({
  seq: z.number().int().min(1),
  eventId: SafeIdSchema,
  eventKind: ResearchRunEventKindSchema,
  stepId: SafeIdSchema,
  parentStepId: SafeIdSchema.nullable(),
  operationId: SafeIdSchema,
  operationVersion: z.string().min(1).nullable(),
  stepStatus: ResearchRunStepStatusSchema,
  actorId: SafeIdSchema,
  params: SafeRunParamsSchema,
  inputs: z.array(ArtifactRefSchema),
  outputs: z.array(ArtifactRefSchema),
  outputContentDigests: z.record(z.string(), Sha256HexSchema).default({}),
  outputResultDigestSha256: Sha256HexSchema.nullable().optional().default(null),
  receiptOperationId: SafeIdSchema.nullable(),
  jobId: SafeIdSchema.nullable(),
  reviewId: SafeIdSchema.nullable(),
  observationId: SafeIdSchema.nullable(),
  algorithmVersion: z.string().min(1),
  engineVersion: z.string().min(1),
  environmentVersion: SafePublicStringSchema,
  durationMs: z.number().int().nonnegative().nullable(),
  errorCode: z.string().min(1).nullable(),
  errorMessage: SafePublicTextSchema.nullable(),
  createdAt: z.iso.datetime(),
})
export type ResearchRunArchiveStepRecord = z.infer<
  typeof ResearchRunArchiveStepRecordSchema
>

export const ResearchRunArchiveCostSummarySchema = z.looseObject({
  totalDurationMs: z.number().int().nonnegative(),
  totalFrames: z.number().int().nonnegative(),
  totalPixels: z.number().int().nonnegative(),
  totalEvidenceBytes: z.number().int().nonnegative(),
  stepCount: z.number().int().nonnegative(),
  observationCount: z.number().int().nonnegative(),
})
export type ResearchRunArchiveCostSummary = z.infer<
  typeof ResearchRunArchiveCostSummarySchema
>

export const ResearchRunManifestPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("research-run"),
  runId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  title: SafePublicStringSchema,
  question: SafePublicTextSchema.nullable(),
  initiatorActorId: SafeIdSchema,
  initiatorActorType: ActorTypeSchema,
  runStatus: ResearchRunStatusSchema,
  terminalReason: SafePublicTextSchema.nullable(),
  sequenceRange: ResearchRunSequenceRangeSchema,
  sourceCommentId: SafeIdSchema.nullable(),
  deliveryId: SafeIdSchema.nullable(),
  commentGrantId: SafeIdSchema.nullable(),
  derivedFromRunId: SafeIdSchema.nullable().default(null),
  sourceManifestRef: ArtifactRefSchema.nullable().default(null),
  algorithmVersion: z.string().min(1),
  engineVersion: z.string().min(1),
  environmentVersion: SafePublicStringSchema,
  inputRevisions: z.array(ResearchRunInputRevisionSchema),
  stepRecords: z.array(ResearchRunArchiveStepRecordSchema),
  observationEvidence: z.array(ResearchRunObservationEvidenceSchema),
  outputArtifacts: z.array(ResearchRunArchivedOutputArtifactSchema),
  reviewRefs: z.array(SafeIdSchema),
  verdictSnapshots: z.array(ResearchRunVerdictSnapshotSchema),
  linkedJobs: z.array(ResearchRunLinkedJobSchema),
  toolAuthorizationAtArchive: ResearchRunToolAuthorizationSchema,
  costSummary: ResearchRunArchiveCostSummarySchema,
  exceptions: z.array(ResearchRunEvidenceAnomalySchema).default([]),
  anomalies: z.array(ResearchRunEvidenceAnomalySchema).default([]),
  archivedBy: SafeIdSchema,
  archiveReason: SafePublicTextSchema.nullable(),
  archivedAt: z.iso.datetime(),
})
export type ResearchRunManifestPayload = z.infer<
  typeof ResearchRunManifestPayloadSchema
>

// --- Operation 8: run.archive ---

export const RunArchiveEvidenceOverrideSchema = z.looseObject({
  widthPx: z.number().int().min(1).optional(),
  heightPx: z.number().int().min(1).optional(),
  frameCount: z.number().int().nonnegative().optional(),
  spatialMapping: ResearchRunEvidenceSpatialMappingSchema.optional(),
  reconstructionRecipe: ResearchRunReconstructionRecipeSchema.optional(),
  segmentIds: z.array(SafeIdSchema).optional(),
  algorithmVersion: z.string().min(1).max(128).optional(),
  engineVersion: z.string().min(1).max(128).optional(),
  environmentVersion: SafePublicStringSchema.optional(),
  durationMs: z.number().int().nonnegative().optional(),
  anomalies: z.array(ResearchRunEvidenceAnomalySchema).optional(),
})
export type RunArchiveEvidenceOverride = z.infer<
  typeof RunArchiveEvidenceOverrideSchema
>

export const RunArchiveInputSchema = z.looseObject({
  runId: SafeIdSchema.describe("Target research run identifier to archive."),
  manifestArtifactId: SafeIdSchema.optional().describe(
    "Optional deterministic artifact ID for the kind='research-run' archive manifest (defaults to 'run-archive-<runId>').",
  ),
  toSequence: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "Optional upper sequence bound (1..toSequence) for snapshotting a specific event range.",
    ),
  reason: SafePublicTextSchema.optional().describe(
    "Optional human-readable reason for creating this archive manifest revision.",
  ),
  environmentVersion: SafePublicStringSchema.optional().describe(
    "Optional public-safe runtime/environment version string recorded on the archive.",
  ),
  evidenceMetadata: z
    .record(SafeIdSchema, RunArchiveEvidenceOverrideSchema)
    .optional()
    .describe(
      "Optional map keyed by observationId providing additional dimensions, spatialMapping, reconstructionRecipe, segmentIds, or anomalies.",
    ),
})
export type RunArchiveInput = z.infer<typeof RunArchiveInputSchema>

export const RunArchiveOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  runId: SafeIdSchema,
  manifestRef: ArtifactRefSchema,
  manifestSha256: Sha256HexSchema,
  manifest: ResearchRunManifestPayloadSchema,
  pinnedAssetCount: z.number().int().nonnegative(),
  retentionPinIds: z.array(SafeIdSchema),
})
export type RunArchiveOutput = z.infer<typeof RunArchiveOutputSchema>

// --- Operation 9: run.replay (Strictly Read-Only, Zero Side Effects) ---

export const ReplayMissingEvidenceReasonSchema = z.enum([
  "PERMISSION_REVOKED",
  "EVIDENCE_MISSING",
  "EVIDENCE_DIGEST_MISMATCH",
])
export type ReplayMissingEvidenceReason = z.infer<
  typeof ReplayMissingEvidenceReasonSchema
>

export const ResearchRunReplayEvidenceItemSchema = z.looseObject({
  evidenceId: SafeIdSchema,
  observationId: SafeIdSchema,
  stepSeq: z.number().int().min(1),
  stepId: SafeIdSchema,
  label: SafePublicStringSchema.nullable(),
  pinMode: ResearchRunEvidencePinModeSchema,
  status: z.enum(["available", "unavailable"]),
  readable: z.boolean(),
  digestVerified: z.boolean(),
  missingReason: ReplayMissingEvidenceReasonSchema.nullable(),
  substitutedWithNewer: z.literal(false),
  diagnosticCode: z.string().min(1).nullable(),
  diagnosticMessage: SafePublicTextSchema.nullable(),
  diagnosticDetails: z.record(z.string(), z.unknown()).optional(),
  pinnedAsset: ResearchRunPinnedAssetSchema.nullable(),
  reconstructionRecipe: ResearchRunReconstructionRecipeSchema.nullable(),
  actualOutputDimensions: ResearchRunEvidenceDimensionsSchema,
  spatialMapping: ResearchRunEvidenceSpatialMappingSchema.nullable(),
  algorithmVersion: z.string().min(1),
  engineVersion: z.string().min(1),
  environmentVersion: SafePublicStringSchema,
  cost: ResearchRunEvidenceCostSchema,
  exceptions: z.array(ResearchRunEvidenceAnomalySchema),
  anomalies: z.array(ResearchRunEvidenceAnomalySchema),
})
export type ResearchRunReplayEvidenceItem = z.infer<
  typeof ResearchRunReplayEvidenceItemSchema
>

export const ResearchRunReplayArtifactItemSchema = z.looseObject({
  artifact: ArtifactRefSchema,
  kind: ArtifactKindSchema,
  expectedContentSha256: Sha256HexSchema,
  producedAtSeq: z.number().int().min(1),
  stepId: SafeIdSchema,
  operationId: SafeIdSchema,
  status: z.enum(["available", "unavailable"]),
  readable: z.boolean(),
  digestVerified: z.boolean(),
  missingReason: ReplayMissingEvidenceReasonSchema.nullable(),
  substitutedWithNewer: z.literal(false),
  diagnosticMessage: SafePublicTextSchema.nullable(),
})
export type ResearchRunReplayArtifactItem = z.infer<
  typeof ResearchRunReplayArtifactItemSchema
>

export const ResearchRunReplaySideEffectsSchema = z.looseObject({
  jobsCreated: z.literal(0),
  writeReceiptsCreated: z.literal(0),
  modelCalls: z.literal(0),
  scriptExecutions: z.literal(0),
})
export type ResearchRunReplaySideEffects = z.infer<
  typeof ResearchRunReplaySideEffectsSchema
>

export const RunReplayInputSchema = z
  .looseObject({
    runId: SafeIdSchema.optional().describe(
      "Research run identifier to replay from its archived manifest.",
    ),
    manifest: ArtifactRefSchema.optional().describe(
      "Explicit pinned kind='research-run' manifest artifact reference ({ id, revision }).",
    ),
    manifestRevision: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "Optional specific archive manifest revision number when replaying by runId (defaults to latest archived revision).",
      ),
    toSequence: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "Optional upper sequence bound within the pinned manifest's sequenceRange to reproduce an older range.",
      ),
  })
  .superRefine((val, ctx) => {
    if (!val.runId && !val.manifest) {
      ctx.addIssue({
        code: "custom",
        message: 'Either "runId" or "manifest" must be provided for run.replay.',
      })
    }
  })
export type RunReplayInput = z.infer<typeof RunReplayInputSchema>

export const RunReplayOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  readOnly: z.literal(true),
  runId: SafeIdSchema,
  manifestRef: ArtifactRefSchema,
  manifestSha256: Sha256HexSchema,
  availableManifestRevisions: z.array(z.number().int().min(1)),
  sequenceRange: ResearchRunSequenceRangeSchema,
  manifestSequenceRange: ResearchRunSequenceRangeSchema,
  runStatus: ResearchRunStatusSchema,
  terminalReason: SafePublicTextSchema.nullable(),
  derivedFromRunId: SafeIdSchema.nullable(),
  sourceManifestRef: ArtifactRefSchema.nullable(),
  algorithmVersion: z.string().min(1),
  engineVersion: z.string().min(1),
  environmentVersion: SafePublicStringSchema,
  replayStatus: z.enum(["complete", "degraded", "unavailable"]),
  substitutedWithNewer: z.literal(false),
  inputRevisions: z.array(ResearchRunInputRevisionSchema),
  steps: z.array(ResearchRunArchiveStepRecordSchema),
  evidence: z.array(ResearchRunReplayEvidenceItemSchema),
  outputArtifacts: z.array(ResearchRunReplayArtifactItemSchema),
  verdictSnapshots: z.array(ResearchRunVerdictSnapshotSchema),
  costSummary: ResearchRunArchiveCostSummarySchema,
  exceptions: z.array(ResearchRunEvidenceAnomalySchema),
  anomalies: z.array(ResearchRunEvidenceAnomalySchema),
  missingEvidenceCount: z.number().int().nonnegative(),
  revokedEvidenceCount: z.number().int().nonnegative(),
  corruptEvidenceCount: z.number().int().nonnegative(),
  sideEffects: ResearchRunReplaySideEffectsSchema,
})
export type RunReplayOutput = z.infer<typeof RunReplayOutputSchema>

// --- Operation 10: run.recompute (New Authorized Run + Deterministic Comparison) ---

export const RecomputeComparisonStatusSchema = z.enum([
  "EXACT_MATCH",
  "WITHIN_TOLERANCE",
  "MISMATCH",
])
export type RecomputeComparisonStatus = z.infer<
  typeof RecomputeComparisonStatusSchema
>

export const ResearchRunRecomputeMetricDiffSchema = z.looseObject({
  metricPath: z.string().min(1),
  originalValue: z.number().finite(),
  recomputedValue: z.number().finite(),
  absDiff: z.number().finite().nonnegative(),
  withinTolerance: z.boolean(),
})
export type ResearchRunRecomputeMetricDiff = z.infer<
  typeof ResearchRunRecomputeMetricDiffSchema
>

export const ResearchRunRecomputeStepComparisonSchema = z.looseObject({
  sourceSeq: z.number().int().min(1),
  sourceStepId: SafeIdSchema,
  recomputedStepId: SafeIdSchema.nullable(),
  operationId: SafeIdSchema,
  status: z.enum([
    "recomputed",
    "skipped_non_deterministic",
    "failed",
  ]),
  comparisonStatus: RecomputeComparisonStatusSchema.nullable(),
  digestMatch: z.boolean().nullable(),
  originalDigestSha256: Sha256HexSchema.nullable(),
  recomputedDigestSha256: Sha256HexSchema.nullable(),
  numericTolerance: z.number().finite().nonnegative(),
  withinTolerance: z.boolean().nullable(),
  maxAbsDiff: z.number().finite().nonnegative().nullable(),
  metricDiffs: z.array(ResearchRunRecomputeMetricDiffSchema).default([]),
  originalOutputs: z.array(ArtifactRefSchema).default([]),
  recomputedOutputs: z.array(ArtifactRefSchema).default([]),
  recomputedJobId: SafeIdSchema.nullable().default(null),
  recomputedReceiptOperationId: SafeIdSchema.nullable().default(null),
  message: SafePublicTextSchema.nullable().default(null),
})
export type ResearchRunRecomputeStepComparison = z.infer<
  typeof ResearchRunRecomputeStepComparisonSchema
>

export const RunRecomputeInputSchema = z
  .looseObject({
    runId: SafeIdSchema.optional().describe(
      "Source archived research run identifier to recompute from.",
    ),
    manifest: ArtifactRefSchema.optional().describe(
      "Explicit pinned kind='research-run' manifest reference ({ id, revision }) to recompute from.",
    ),
    manifestRevision: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "Optional specific archive manifest revision number when recomputing by runId (defaults to latest archived revision).",
      ),
    newRunId: SafeIdSchema.optional().describe(
      "Optional explicit identifier for the newly created independent recompute run.",
    ),
    title: SafePublicStringSchema.optional().describe(
      "Optional title for the new recompute run.",
    ),
    reason: SafePublicTextSchema.optional().describe(
      "Optional reason recorded on the new recompute run.",
    ),
    stepIds: z
      .array(SafeIdSchema)
      .min(1)
      .max(64)
      .optional()
      .describe(
        "Optional subset of source stepIds to recompute (defaults to all supported deterministic steps in the manifest).",
      ),
    numericTolerance: z
      .number()
      .finite()
      .nonnegative()
      .optional()
      .default(1e-6)
      .describe(
        "Declared absolute numeric tolerance for comparing recomputed measurements against archived outputs (default 1e-6).",
      ),
    environmentVersion: SafePublicStringSchema.optional().describe(
      "Optional public-safe runtime/environment version string recorded on the recompute result.",
    ),
  })
  .superRefine((val, ctx) => {
    if (!val.runId && !val.manifest) {
      ctx.addIssue({
        code: "custom",
        message: 'Either "runId" or "manifest" must be provided for run.recompute.',
      })
    }
  })
export type RunRecomputeInput = z.infer<typeof RunRecomputeInputSchema>

export const RunRecomputeOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  sourceRunId: SafeIdSchema,
  sourceManifestRef: ArtifactRefSchema,
  sourceManifestSha256: Sha256HexSchema,
  newRunId: SafeIdSchema,
  newRun: ResearchRunRecordSchema,
  actorId: SafeIdSchema,
  engineVersion: z.string().min(1),
  algorithmVersion: z.string().min(1),
  environmentVersion: SafePublicStringSchema,
  numericTolerance: z.number().finite().nonnegative(),
  overallComparisonStatus: z.enum([
    "EXACT_MATCH",
    "WITHIN_TOLERANCE",
    "MISMATCH",
    "NO_RECOMPUTABLE_STEPS",
  ]),
  stepComparisons: z.array(ResearchRunRecomputeStepComparisonSchema),
  recomputedOutputArtifacts: z.array(ArtifactRefSchema),
  originalRunPreserved: z.literal(true),
  approvedHeadMutated: z.literal(false),
})
export type RunRecomputeOutput = z.infer<typeof RunRecomputeOutputSchema>
