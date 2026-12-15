import { z } from "zod"
import { Sha256HexSchema } from "./dicom-decode.js"
import { containsLocalFilesystemPath } from "./paths.js"
import { ServicePermissionSchema } from "./service.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  SCHEMA_VERSION,
} from "./spatial.js"
import {
  JobStatusSchema,
  OperationReceiptSchema,
  SafeIdSchema,
  SafePublicTextSchema,
} from "./store.js"

export const OperationModeSchema = z.enum(["sync", "job"])
export type OperationMode = z.infer<typeof OperationModeSchema>

export const OperationEffectSchema = z.enum([
  "read",
  "import",
  "derive",
  "draft-write",
  "submit-review",
  "review",
  "export",
  "project-write",
  "comment-write",
  "workspace-admin",
])
export type OperationEffect = z.infer<typeof OperationEffectSchema>

export const OperationDescriptorSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: SafeIdSchema,
  version: z.string().min(1),
  description: SafePublicTextSchema,
  mode: OperationModeSchema,
  effect: OperationEffectSchema,
  permissions: z.array(ServicePermissionSchema),
  idempotencyRequired: z.boolean(),
  inputJsonSchema: z.record(z.string(), z.unknown()),
  outputJsonSchema: z.record(z.string(), z.unknown()),
})
export type OperationDescriptor = z.infer<typeof OperationDescriptorSchema>

export const OperationExecuteRequestSchema = z.looseObject({
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema.optional(),
  idempotencyKey: z.string().min(1).max(256).optional(),
  expectedLatestRevision: z.number().int().nonnegative().optional(),
  input: z.unknown(),
})
export type OperationExecuteRequest = z.infer<typeof OperationExecuteRequestSchema>

export const SyncOperationResponseSchema = z.looseObject({
  ok: z.literal(true),
  operationId: SafeIdSchema,
  operationVersion: z.string().min(1),
  data: z.unknown(),
  receipt: OperationReceiptSchema.optional(),
  replayed: z.boolean().optional(),
})
export type SyncOperationResponse<TData = unknown> = {
  [key: string]: unknown
  ok: true
  operationId: string
  operationVersion: string
  data: TData
  receipt?: z.infer<typeof OperationReceiptSchema>
  replayed?: boolean
}

export const AsyncOperationResponseSchema = z.looseObject({
  ok: z.literal(true),
  operationId: SafeIdSchema,
  operationVersion: z.string().min(1),
  jobId: SafeIdSchema,
  status: JobStatusSchema,
  replayed: z.boolean().optional(),
})
export type AsyncOperationResponse = z.infer<typeof AsyncOperationResponseSchema>

export const JobProgressSchema = z.looseObject({
  percent: z.number().min(0).max(100),
  phase: z.string().min(1),
  message: SafePublicTextSchema.optional(),
  updatedAt: z.iso.datetime(),
})
export type JobProgress = z.infer<typeof JobProgressSchema>

export const JobErrorSnapshotSchema = z.looseObject({
  code: z.string().min(1),
  message: SafePublicTextSchema,
  details: z.record(z.string(), z.unknown()).optional(),
  retryable: z.boolean(),
  suggestions: z.array(SafePublicTextSchema).optional(),
})

export const JobRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  jobId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema.nullable(),
  actorId: SafeIdSchema,
  operationId: SafeIdSchema,
  operationName: z.string().min(1),
  operationVersion: z.string().min(1),
  idempotencyKey: z.string().min(1).nullable(),
  inputHash: Sha256HexSchema.nullable(),
  status: JobStatusSchema,
  progress: JobProgressSchema.nullable(),
  result: z.record(z.string(), z.unknown()).nullable(),
  receipt: OperationReceiptSchema.nullable(),
  error: JobErrorSnapshotSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
})
export type JobRecord = z.infer<typeof JobRecordSchema>

export const SseEventEnvelopeSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  sequence: z.number().int().min(1),
  eventType: z.string().min(1),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema.nullable().optional(),
  jobId: SafeIdSchema.nullable().optional(),
  operationId: SafeIdSchema.nullable().optional(),
  actorId: SafeIdSchema.optional(),
  createdAt: z.iso.datetime(),
  payload: z.record(z.string(), z.unknown()),
})
export type SseEventEnvelope = z.infer<typeof SseEventEnvelopeSchema>

export const SseResyncReasonSchema = z.enum([
  "sequence_gap",
  "sequence_ahead",
  "initial_snapshot",
])
export type SseResyncReason = z.infer<typeof SseResyncReasonSchema>

export const SseResyncSnapshotSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  reason: SseResyncReasonSchema,
  requestedAfterSeq: z.number().int().nonnegative(),
  earliestRetainedSeq: z.number().int().nonnegative(),
  latestSeq: z.number().int().nonnegative(),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema.nullable().optional(),
  activeJobs: z.array(JobRecordSchema),
  recentJobs: z.array(JobRecordSchema),
  generatedAt: z.iso.datetime(),
})
export type SseResyncSnapshot = z.infer<typeof SseResyncSnapshotSchema>

// --- Probe Operation Schemas (Single-Source for Registry, JSON Schema, SDK, CLI, Worker) ---

export const ProbeSyncReadInputSchema = z.looseObject({
  echo: z
    .string()
    .min(1)
    .max(256)
    .refine((value) => !containsLocalFilesystemPath(value), {
      message: "echo must not contain local filesystem paths.",
    })
    .describe("Deterministic echo string returned alongside workspace metadata."),
  includeProjects: z
    .boolean()
    .optional()
    .default(true)
    .describe("Whether to include authorized project IDs in the response."),
})
export type ProbeSyncReadInput = z.infer<typeof ProbeSyncReadInputSchema>

export const ProbeSyncReadOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema.nullable(),
  actorId: SafeIdSchema,
  echo: SafePublicTextSchema,
  projectCount: z.number().int().nonnegative(),
  projects: z.array(SafeIdSchema),
  latestEventSequence: z.number().int().nonnegative(),
  serverTime: z.iso.datetime(),
})
export type ProbeSyncReadOutput = z.infer<typeof ProbeSyncReadOutputSchema>

export const ProbeAsyncComputeInputSchema = z.looseObject({
  seed: z
    .string()
    .min(1)
    .max(128)
    .refine((value) => !containsLocalFilesystemPath(value), {
      message: "seed must not contain local filesystem paths.",
    })
    .describe("Deterministic seed used by the Python spatial worker."),
  byteCount: z
    .number()
    .int()
    .min(16)
    .max(65536)
    .optional()
    .default(1024)
    .describe("Deterministic binary output size in bytes (16..65536)."),
  delayMs: z
    .number()
    .int()
    .min(0)
    .max(2000)
    .optional()
    .default(0)
    .describe("Bounded total delay in milliseconds (0..2000) across compute steps."),
  simulateFailure: z
    .boolean()
    .optional()
    .default(false)
    .describe("If true, the worker fails cleanly with WORKER_FAILED without publishing."),
  artifactId: SafeIdSchema.optional().describe(
    "Optional artifact ID to publish the verified probe binary revision under.",
  ),
})
export type ProbeAsyncComputeInput = z.infer<typeof ProbeAsyncComputeInputSchema>

export const ProbeAsyncComputeOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  artifactRef: ArtifactRefSchema,
  asset: AssetRefSchema,
  stagedFileName: SafeIdSchema,
  byteLength: z.number().int().min(1),
  sha256: Sha256HexSchema,
  checksumHex: z.string().regex(/^[0-9a-f]{8}$/),
  stepsCompleted: z.number().int().min(1),
})
export type ProbeAsyncComputeOutput = z.infer<typeof ProbeAsyncComputeOutputSchema>

// --- Worker Progress & probe.compute Protocol Schemas ---

export const WorkerProgressMessageSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("progress"),
  progress: z.number().min(0).max(100),
  phase: z.string().min(1),
  message: SafePublicTextSchema.optional(),
})
export type WorkerProgressMessage = z.infer<typeof WorkerProgressMessageSchema>

export const WorkerProbeComputePayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  seed: z.string().min(1).max(128),
  byteCount: z.number().int().min(16).max(65536),
  delayMs: z.number().int().min(0).max(2000),
  simulateFailure: z.boolean(),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
})
export type WorkerProbeComputePayload = z.infer<
  typeof WorkerProbeComputePayloadSchema
>

export const WorkerProbeComputeRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("probe.compute"),
  payload: WorkerProbeComputePayloadSchema,
})
export type WorkerProbeComputeRequest = z.infer<
  typeof WorkerProbeComputeRequestSchema
>

export const WorkerProbeComputeDataSchema = z.looseObject({
  stagedFileName: SafeIdSchema,
  byteLength: z.number().int().min(1),
  sha256: Sha256HexSchema,
  checksumHex: z.string().regex(/^[0-9a-f]{8}$/),
  stepsCompleted: z.number().int().min(1),
})
export type WorkerProbeComputeData = z.infer<typeof WorkerProbeComputeDataSchema>

export const WorkerProbeComputeResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("probe.compute"),
  data: WorkerProbeComputeDataSchema,
})
export type WorkerProbeComputeResponse = z.infer<
  typeof WorkerProbeComputeResponseSchema
>

export type RuntimeOperationSchema<TOutput = unknown> = z.ZodType<TOutput>

export function operationSchemaToJsonSchema(
  schema: RuntimeOperationSchema<unknown>,
  options?: { io?: "input" | "output" },
): Record<string, unknown> {
  return z.toJSONSchema(
    schema,
    options?.io ? { io: options.io } : undefined,
  ) as Record<string, unknown>
}

