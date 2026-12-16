import { z } from "zod"
import {
  CommentDispatchIntentSchema,
  CommentGrantStatusSchema,
} from "./comments.js"
import { Sha256HexSchema } from "./dicom-decode.js"
import { SafePublicStringSchema } from "./mask-checkpoint.js"
import { ObservationPlaneSchema } from "./obs.js"
import { SseResyncReasonSchema } from "./operations.js"
import { containsLocalFilesystemPath } from "./paths.js"
import { ActorTypeSchema } from "./service.js"
import { ArtifactRefSchema, SCHEMA_VERSION } from "./spatial.js"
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
  maxObservationPixels: z.number().int().min(1).optional(),
  maxOutputBytes: z.number().int().min(1).optional(),
})
export type ResearchRunBudget = z.infer<typeof ResearchRunBudgetSchema>

export const ResearchRunBudgetUsageSchema = z.looseObject({
  stepsUsed: z.number().int().nonnegative(),
  observationsUsed: z.number().int().nonnegative(),
  jobsLinked: z.number().int().nonnegative(),
  elapsedMs: z.number().int().nonnegative(),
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

export const ResearchRunObservationRefSchema = z.looseObject({
  observationId: SafeIdSchema,
  imageAssetId: SafeIdSchema.optional(),
  plane: ObservationPlaneSchema.optional(),
  sliceIndex: z.number().int().optional(),
  label: SafePublicStringSchema.optional(),
  pixelCount: z.number().int().nonnegative().optional(),
})
export type ResearchRunObservationRef = z.infer<
  typeof ResearchRunObservationRefSchema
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
