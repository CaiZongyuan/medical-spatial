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

export const OperationSummarySchema = z.looseObject({
  id: SafeIdSchema,
  version: z.string().min(1),
  description: SafePublicTextSchema,
  mode: OperationModeSchema,
  effect: OperationEffectSchema,
  permissions: z.array(ServicePermissionSchema),
  idempotencyRequired: z.boolean(),
})
export type OperationSummary = z.infer<typeof OperationSummarySchema>

/**
 * Authoritative list of human-only medical adjudication and dangerous
 * workspace-admin Core operations that MUST NEVER be exposed to AI agents
 * (Studio tool registry, MCP bridge, or autonomous harnesses).
 */
export const AGENT_EXCLUDED_OPERATIONS = [
  "review.approve",
  "review.reject",
  "review.setPolicy",
  "exec.decideAuthorization",
  "workspace.backup",
  "workspace.restore",
  "workspace.inspectBackup",
] as const

export type AgentExcludedOperationId = (typeof AGENT_EXCLUDED_OPERATIONS)[number]

export const AGENT_EXCLUDED_OPERATION_SET: ReadonlySet<string> = new Set(
  AGENT_EXCLUDED_OPERATIONS,
)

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

export type ProjectedToolActionKind =
  | "read"
  | "write"
  | "draft"
  | "compute"
  | "ui"

export interface ProjectedToolParameterSchema {
  type: "object"
  properties: Record<string, unknown>
  required?: string[]
  additionalProperties?: boolean
}

export interface OperationToolBinding {
  name?: string
  description?: string
  hostBoundFields?: readonly string[]
  pickFields?: readonly string[]
  omitFields?: readonly string[]
  overrides?: Readonly<Record<string, Record<string, unknown>>>
  requiredFields?: readonly string[]
  units?: Readonly<Record<string, string>>
  actionKind?: ProjectedToolActionKind
  additionalProperties?: boolean
}

export interface ProjectedToolDescriptor {
  name: string
  coreOperationId: string
  description: string
  actionKind: ProjectedToolActionKind
  idempotent: boolean
  parameters: ProjectedToolParameterSchema
  hostBoundFields: string[]
  units?: Record<string, string>
}

const MAX_SCHEMA_COMPACTION_DEPTH = 16

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function deepCloneJsonValue<T>(value: T, depth = 0): T {
  if (depth >= MAX_SCHEMA_COMPACTION_DEPTH) return value
  if (Array.isArray(value)) {
    return value.map((item) => deepCloneJsonValue(item, depth + 1)) as T
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = deepCloneJsonValue(v, depth + 1)
    }
    return out as T
  }
  return value
}

function resolveJsonPointer(
  ref: string,
  root: Record<string, unknown>,
): unknown | undefined {
  if (!ref.startsWith("#/")) return undefined
  const segments = ref
    .slice(2)
    .split("/")
    .map((seg) => seg.replaceAll("~1", "/").replaceAll("~0", "~"))
  let current: unknown = root
  for (const segment of segments) {
    if (Array.isArray(current)) {
      const idx = Number(segment)
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
        return undefined
      }
      current = current[idx]
      continue
    }
    if (
      isPlainRecord(current) &&
      Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      current = current[segment]
      continue
    }
    return undefined
  }
  return current
}

function compactJsonSchemaNode(
  node: unknown,
  root: Record<string, unknown>,
  seenRefs: ReadonlySet<string>,
  depth = 0,
): unknown {
  if (Array.isArray(node)) {
    if (depth >= MAX_SCHEMA_COMPACTION_DEPTH) return []
    return node.map((item) =>
      compactJsonSchemaNode(item, root, seenRefs, depth + 1),
    )
  }
  if (!isPlainRecord(node)) {
    return node
  }
  if (depth >= MAX_SCHEMA_COMPACTION_DEPTH) {
    return { type: "object" }
  }

  if (typeof node.$ref === "string") {
    const siblingMeta: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(node)) {
      if (
        k === "$ref" ||
        k === "$schema" ||
        k === "$defs" ||
        k === "definitions" ||
        k === "propertyNames"
      ) {
        continue
      }
      siblingMeta[k] = compactJsonSchemaNode(v, root, seenRefs, depth + 1)
    }

    if (!seenRefs.has(node.$ref)) {
      const resolved = resolveJsonPointer(node.$ref, root)
      if (resolved !== undefined) {
        const nextSeen = new Set(seenRefs)
        nextSeen.add(node.$ref)
        const expanded = compactJsonSchemaNode(
          resolved,
          root,
          nextSeen,
          depth + 1,
        )
        if (isPlainRecord(expanded)) {
          return { ...expanded, ...siblingMeta }
        }
        return expanded
      }
    }
    // Cyclic or unresolvable $ref: omit dangling $ref cleanly (never leave broken $ref after stripping $defs)
    return Object.keys(siblingMeta).length > 0
      ? siblingMeta
      : { type: "object" }
  }

  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node)) {
    if (
      key === "$schema" ||
      key === "$defs" ||
      key === "definitions" ||
      key === "propertyNames"
    ) {
      continue
    }
    if (
      key === "additionalProperties" &&
      isPlainRecord(value) &&
      Object.keys(value).length === 0
    ) {
      continue
    }
    if (key === "minimum" && value === Number.MIN_SAFE_INTEGER) {
      continue
    }
    if (key === "maximum" && value === Number.MAX_SAFE_INTEGER) {
      continue
    }
    out[key] = compactJsonSchemaNode(value, root, seenRefs, depth + 1)
  }
  return out
}

function extractTopLevelPropertiesAndRequired(
  schema: Record<string, unknown>,
  root: Record<string, unknown>,
  seenRefs: ReadonlySet<string>,
  depth = 0,
): {
  properties: Record<string, unknown>
  required: string[]
} {
  if (depth >= MAX_SCHEMA_COMPACTION_DEPTH) {
    return { properties: {}, required: [] }
  }
  if (typeof schema.$ref === "string" && !seenRefs.has(schema.$ref)) {
    const resolved = resolveJsonPointer(schema.$ref, root)
    if (isPlainRecord(resolved)) {
      const nextSeen = new Set(seenRefs)
      nextSeen.add(schema.$ref)
      return extractTopLevelPropertiesAndRequired(
        resolved,
        root,
        nextSeen,
        depth + 1,
      )
    }
  }

  const properties: Record<string, unknown> = {}
  const requiredSet = new Set<string>()

  if (isPlainRecord(schema.properties)) {
    for (const [k, v] of Object.entries(schema.properties)) {
      properties[k] = v
    }
  }
  if (Array.isArray(schema.required)) {
    for (const item of schema.required) {
      if (typeof item === "string") requiredSet.add(item)
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      if (!isPlainRecord(branch)) continue
      const sub = extractTopLevelPropertiesAndRequired(
        branch,
        root,
        seenRefs,
        depth + 1,
      )
      for (const [k, v] of Object.entries(sub.properties)) {
        properties[k] = v
      }
      for (const req of sub.required) {
        requiredSet.add(req)
      }
    }
  }

  for (const unionKey of ["anyOf", "oneOf"] as const) {
    const branches = schema[unionKey]
    if (!Array.isArray(branches)) continue
    for (const branch of branches) {
      if (!isPlainRecord(branch)) continue
      const sub = extractTopLevelPropertiesAndRequired(
        branch,
        root,
        seenRefs,
        depth + 1,
      )
      for (const [k, v] of Object.entries(sub.properties)) {
        if (!(k in properties)) {
          properties[k] = v
        }
      }
    }
  }

  return { properties, required: Array.from(requiredSet) }
}

function inferActionKind(effect: OperationEffect): ProjectedToolActionKind {
  switch (effect) {
    case "read":
      return "read"
    case "draft-write":
      return "draft"
    case "derive":
      return "compute"
    default:
      return "write"
  }
}

/**
 * Projects a Core `OperationDescriptor` directly into a compact, model-fillable
 * tool descriptor by stripping `outputJsonSchema`, stripping `hostBoundFields`
 * and `omitFields`, optionally restricting to `pickFields`, applying schema
 * `overrides`, and attaching explicit physical/index `units`.
 */
export function projectOperationDescriptorToTool(
  descriptor: Pick<
    OperationDescriptor,
    "id" | "description" | "effect" | "idempotencyRequired" | "inputJsonSchema"
  >,
  binding: OperationToolBinding = {},
): ProjectedToolDescriptor {
  const hostBoundSet = new Set(binding.hostBoundFields ?? [])
  const omitSet = new Set(binding.omitFields ?? [])
  const pickList = binding.pickFields ? [...binding.pickFields] : null
  const pickSet = pickList ? new Set(pickList) : null

  const inputSchema = isPlainRecord(descriptor.inputJsonSchema)
    ? descriptor.inputJsonSchema
    : {}
  const { properties: rawProperties, required: rawRequired } =
    extractTopLevelPropertiesAndRequired(inputSchema, inputSchema, new Set(), 0)

  const candidateKeys = pickList
    ? pickList
    : [
        ...Object.keys(rawProperties),
        ...Object.keys(binding.overrides ?? {}).filter(
          (k) => !(k in rawProperties),
        ),
      ]

  const properties: Record<string, unknown> = {}
  for (const key of candidateKeys) {
    if (hostBoundSet.has(key) || omitSet.has(key)) continue
    if (pickSet && !pickSet.has(key)) continue
    const rawProp = rawProperties[key]
    const compacted =
      rawProp !== undefined
        ? compactJsonSchemaNode(rawProp, inputSchema, new Set(), 0)
        : undefined
    const rawOverride = binding.overrides?.[key]
    const override =
      rawOverride !== undefined ? deepCloneJsonValue(rawOverride) : undefined
    if (compacted === undefined && override === undefined) continue
    if (override && isPlainRecord(compacted)) {
      const merged: Record<string, unknown> = { ...compacted, ...override }
      if ("oneOf" in override && !("anyOf" in override)) {
        delete merged.anyOf
      }
      if ("anyOf" in override && !("oneOf" in override)) {
        delete merged.oneOf
      }
      if ("type" in override && !("anyOf" in override) && !("oneOf" in override)) {
        delete merged.anyOf
        delete merged.oneOf
      }
      if ("items" in override && !("prefixItems" in override)) {
        delete merged.prefixItems
      }
      if (override.type === "object" && !("properties" in override)) {
        delete merged.properties
        delete merged.required
      }
      if (override.type === "string" && !("pattern" in override)) {
        delete merged.pattern
      }
      properties[key] = merged
    } else if (override) {
      properties[key] = override
    } else {
      properties[key] = compacted
    }
  }

  const requiredSource = binding.requiredFields
    ? [...binding.requiredFields]
    : rawRequired
  const required = requiredSource.filter((field) => field in properties)

  const parameters: ProjectedToolParameterSchema = {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: binding.additionalProperties ?? false,
  }

  const unitsEntries = binding.units ? Object.entries(binding.units) : []
  const units =
    unitsEntries.length > 0
      ? Object.fromEntries(unitsEntries)
      : undefined

  return {
    name: binding.name ?? descriptor.id,
    coreOperationId: descriptor.id,
    description: binding.description ?? descriptor.description,
    actionKind: binding.actionKind ?? inferActionKind(descriptor.effect),
    idempotent: descriptor.effect === "read" || descriptor.idempotencyRequired,
    parameters,
    hostBoundFields: [...(binding.hostBoundFields ?? [])],
    ...(units ? { units } : {}),
  }
}

