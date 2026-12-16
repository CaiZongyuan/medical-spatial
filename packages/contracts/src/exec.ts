import { z } from "zod"
import { PhysicalBoundsLPSSchema } from "./comments.js"
import { Sha256HexSchema } from "./dicom-decode.js"
import {
  MaskBboxXYZHalfOpenSchema,
  SafePublicStringSchema,
} from "./mask-checkpoint.js"
import { SafeRunParamsSchema } from "./runs.js"
import { ActorTypeSchema } from "./service.js"
import { ArtifactRefSchema, SCHEMA_VERSION } from "./spatial.js"
import {
  ArtifactKindSchema,
  SafeIdSchema,
  SafePublicTextSchema,
} from "./store.js"

// --- Constants ---

export const EXEC_AUTHORIZATION_EFFECT_NOTICE =
  "One-shot computation only; does NOT approve medical revisions or advance approvedHead." as const

export const DEFAULT_EXEC_AUTHORIZATION_TTL_MS = 15 * 60 * 1000 // 15 minutes
export const MIN_EXEC_AUTHORIZATION_TTL_MS = 1_000
export const MAX_EXEC_AUTHORIZATION_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours
export const MAX_EXEC_CODE_BYTES = 256 * 1024 // 256 KiB UTF-8 Python script

// --- Enums ---

export const ExecAuthorizationStatusSchema = z.enum([
  "draft_only",
  "pending",
  "approved",
  "rejected",
  "revoked",
  "consumed",
  "expired",
])
export type ExecAuthorizationStatus = z.infer<
  typeof ExecAuthorizationStatusSchema
>

export const ExecDecisionSchema = z.enum([
  "approve",
  "reject",
  "save_draft_only",
  "revoke",
])
export type ExecDecision = z.infer<typeof ExecDecisionSchema>

export const ExecWriteIntentSchema = z.enum([
  "read_only_stats",
  "draft_candidate",
])
export type ExecWriteIntent = z.infer<typeof ExecWriteIntentSchema>

export const ExecExpectedOutputKindSchema = z.enum([
  "measurement",
  "draft-candidate",
  "summary",
])
export type ExecExpectedOutputKind = z.infer<
  typeof ExecExpectedOutputKindSchema
>

export const ExecExecutorAvailabilitySchema = z.enum([
  "available",
  "unavailable",
])
export type ExecExecutorAvailability = z.infer<
  typeof ExecExecutorAvailabilitySchema
>

export const ExecExecutionOutcomeSchema = z.enum([
  "succeeded",
  "cancelled",
  "timed_out",
  "limit_exceeded",
  "validation_rejected",
  "failed",
  "interrupted",
])
export type ExecExecutionOutcome = z.infer<typeof ExecExecutionOutcomeSchema>

// --- Bound Sub-Schemas ---

export const ExecEnvironmentLockSchema = z.looseObject({
  runtimeName: SafePublicStringSchema.refine((v) => v.trim().length > 0, {
    message: "environmentLock.runtimeName must be a non-empty string.",
  }),
  lockfileSha256: Sha256HexSchema,
  pythonVersion: SafePublicStringSchema.refine((v) => v.trim().length > 0, {
    message: "environmentLock.pythonVersion must be a non-empty string.",
  }),
  packagesSummary: z.array(SafePublicStringSchema).max(256).default([]),
})
export type ExecEnvironmentLock = z.infer<typeof ExecEnvironmentLockSchema>

export const ExecPinnedInputRevisionInputSchema = z.looseObject({
  id: SafeIdSchema,
  revision: z.number().int().min(1),
  contentDigestSha256: Sha256HexSchema.optional(),
})
export type ExecPinnedInputRevisionInput = z.infer<
  typeof ExecPinnedInputRevisionInputSchema
>

export const ExecPinnedInputRevisionSchema = z.looseObject({
  id: SafeIdSchema,
  revision: z.number().int().min(1),
  kind: ArtifactKindSchema.optional(),
  contentDigestSha256: Sha256HexSchema,
})
export type ExecPinnedInputRevision = z.infer<
  typeof ExecPinnedInputRevisionSchema
>

export const ExecInputScopeInputSchema = z.looseObject({
  inputRevisions: z
    .array(ExecPinnedInputRevisionInputSchema)
    .min(1)
    .max(64)
    .describe("Pinned project artifact revisions mounted read-only."),
  allowedSegments: z
    .array(SafeIdSchema)
    .max(128)
    .optional()
    .default([])
    .describe("Explicit segment IDs permitted for this calculation."),
  roiBoundsIjk: MaskBboxXYZHalfOpenSchema.nullable()
    .optional()
    .default(null)
    .describe(
      "Optional half-open voxel ROI bounds [x0, x1, y0, y1, z0, z1] constraining input scope.",
    ),
  roiBoundsLPS: PhysicalBoundsLPSSchema.nullable()
    .optional()
    .default(null)
    .describe("Optional physical LPS mm ROI bounds constraining input scope."),
  readOnlyInputs: z
    .literal(true)
    .optional()
    .default(true)
    .describe("Inputs are always mounted strictly read-only."),
  writeIntent: ExecWriteIntentSchema.optional()
    .default("read_only_stats")
    .describe(
      "Output write intent: 'read_only_stats' or 'draft_candidate' (forbidden under ask-intent comment grants).",
    ),
})
export type ExecInputScopeInput = z.input<typeof ExecInputScopeInputSchema>

export const ExecInputScopeSchema = z.looseObject({
  inputRevisions: z.array(ExecPinnedInputRevisionSchema).min(1).max(64),
  allowedSegments: z.array(SafeIdSchema).max(128),
  roiBoundsIjk: MaskBboxXYZHalfOpenSchema.nullable().default(null),
  roiBoundsLPS: PhysicalBoundsLPSSchema.nullable().default(null),
  readOnlyInputs: z.literal(true),
  writeIntent: ExecWriteIntentSchema,
})
export type ExecInputScope = z.infer<typeof ExecInputScopeSchema>

export const ExecResourceBudgetSchema = z.looseObject({
  maxDurationMs: z
    .number()
    .int()
    .min(100)
    .max(3_600_000)
    .optional()
    .default(30_000),
  maxMemoryBytes: z
    .number()
    .int()
    .min(16 * 1024 * 1024)
    .max(16 * 1024 * 1024 * 1024)
    .optional()
    .default(512 * 1024 * 1024),
  maxCpuCores: z.number().finite().positive().max(32).optional().default(1),
  maxOutputBytes: z
    .number()
    .int()
    .min(1024)
    .max(256 * 1024 * 1024)
    .optional()
    .default(16 * 1024 * 1024),
  networkDisabled: z.literal(true).optional().default(true),
})
export type ExecResourceBudget = z.infer<typeof ExecResourceBudgetSchema>

export const ExecExpectedOutputsSchema = z.looseObject({
  kind: ExecExpectedOutputKindSchema,
  description: SafePublicTextSchema.refine((v) => v.trim().length > 0, {
    message: "expectedOutputs.description must be a non-empty string.",
  }),
})
export type ExecExpectedOutputs = z.infer<typeof ExecExpectedOutputsSchema>

export const ExecExecutorStatusSchema = z.looseObject({
  availability: ExecExecutorAvailabilitySchema,
  sandboxKind: SafePublicStringSchema,
  reason: SafePublicTextSchema.nullable().default(null),
  platform: SafePublicStringSchema.optional(),
  enforcedControls: z.array(SafePublicStringSchema).max(64).optional(),
  unsupportedControls: z.array(SafePublicStringSchema).max(64).optional(),
  environmentLock: ExecEnvironmentLockSchema.nullable().optional(),
})
export type ExecExecutorStatus = z.infer<typeof ExecExecutorStatusSchema>

function utf8ByteLength(str: string): number {
  let bytes = 0
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      bytes += 4
      i += 1
    } else {
      bytes += 3
    }
  }
  return bytes
}

export const ExecCodeSourceSchema = z
  .string()
  .min(1, "codeSource must be a non-empty UTF-8 Python script.")
  .superRefine((value, ctx) => {
    if (value.trim().length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "codeSource must contain non-whitespace Python source.",
      })
      return
    }
    const byteLength = utf8ByteLength(value)
    if (byteLength > MAX_EXEC_CODE_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `codeSource exceeds maximum allowed size (${MAX_EXEC_CODE_BYTES} bytes).`,
      })
    }
  })

// --- Execution Receipt & Authorization Card ---

export const ExecExecutionReceiptSchema = z.looseObject({
  executionId: SafeIdSchema,
  authorizationId: SafeIdSchema,
  projectId: SafeIdSchema,
  runId: SafeIdSchema,
  bindingDigestSha256: Sha256HexSchema,
  executedBy: SafeIdSchema,
  sandboxKind: SafePublicStringSchema,
  status: z.enum(["succeeded", "failed"]),
  outcome: ExecExecutionOutcomeSchema.optional(),
  exitCode: z.number().int(),
  durationMs: z.number().int().nonnegative(),
  outputDigestSha256: Sha256HexSchema.nullable(),
  outputByteLength: z.number().int().nonnegative(),
  summary: SafeRunParamsSchema.default({}),
  outputArtifacts: z.array(ArtifactRefSchema).default([]),
  approvedHeadMutated: z.literal(false),
  executedAt: z.iso.datetime(),
  errorCode: z.string().min(1).nullable().default(null),
  errorMessage: SafePublicTextSchema.nullable().default(null),
})
export type ExecExecutionReceipt = z.infer<typeof ExecExecutionReceiptSchema>

export const ExecAuthorizationCardSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  authorizationId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  runId: SafeIdSchema,
  requestedBy: SafeIdSchema,
  requestedByActorType: ActorTypeSchema,
  commentGrantId: SafeIdSchema.nullable(),
  purpose: SafePublicTextSchema,
  expectedOutputs: ExecExpectedOutputsSchema,
  authorizationEffect: z.literal(EXEC_AUTHORIZATION_EFFECT_NOTICE),
  codeSource: z.string().min(1),
  codeSha256: Sha256HexSchema,
  codeByteLength: z.number().int().min(1),
  environmentLock: ExecEnvironmentLockSchema,
  inputScope: ExecInputScopeSchema,
  resourceBudget: ExecResourceBudgetSchema,
  bindingDigestSha256: Sha256HexSchema,
  status: ExecAuthorizationStatusSchema,
  executorAvailability: ExecExecutorAvailabilitySchema,
  executorStatus: ExecExecutorStatusSchema,
  draftPreserved: z.literal(true),
  approvedHeadMutated: z.literal(false),
  expiresAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  decidedBy: SafeIdSchema.nullable(),
  decidedAt: z.iso.datetime().nullable(),
  decisionReason: SafePublicTextSchema.nullable(),
  consumedAt: z.iso.datetime().nullable(),
  consumedBy: SafeIdSchema.nullable(),
  consumedByJobId: SafeIdSchema.nullable(),
  executionReceipt: ExecExecutionReceiptSchema.nullable(),
})
export type ExecAuthorizationCard = z.infer<typeof ExecAuthorizationCardSchema>

// --- Operation 1: exec.requestAuthorization ---

export const ExecRequestAuthorizationInputSchema = z.looseObject({
  authorizationId: SafeIdSchema.optional().describe(
    "Optional explicit execution authorization identifier.",
  ),
  runId: SafeIdSchema.describe(
    "Active Research Run identifier this execution authorization is bound to.",
  ),
  commentGrantId: SafeIdSchema.optional().describe(
    "Optional comment authorization grant ID (must match principal.commentGrantId when set).",
  ),
  purpose: SafePublicTextSchema.refine((v) => v.trim().length > 0, {
    message: "purpose must be a non-empty string.",
  }).describe("Human-readable intent explaining why this calculation is needed."),
  expectedOutputs: ExecExpectedOutputsSchema.describe(
    "Declared output kind ('measurement', 'draft-candidate', or 'summary') and description.",
  ),
  codeSource: ExecCodeSourceSchema.describe(
    "Complete UTF-8 Python script text displayed verbatim to the reviewer.",
  ),
  environmentLock: ExecEnvironmentLockSchema.describe(
    "Pinned runtime name, lockfile SHA-256, Python version, and packages summary.",
  ),
  inputScope: ExecInputScopeInputSchema.describe(
    "Pinned read-only input revisions, allowed segments, optional ROI bounds, and writeIntent.",
  ),
  resourceBudget: ExecResourceBudgetSchema.optional()
    .default(() => ExecResourceBudgetSchema.parse({}))
    .describe(
      "Strict execution resource limits (maxDurationMs, maxMemoryBytes, maxCpuCores, maxOutputBytes, networkDisabled: true).",
    ),
  ttlMs: z
    .number()
    .int()
    .min(MIN_EXEC_AUTHORIZATION_TTL_MS)
    .max(MAX_EXEC_AUTHORIZATION_TTL_MS)
    .optional()
    .default(DEFAULT_EXEC_AUTHORIZATION_TTL_MS)
    .describe("Authorization expiration window in milliseconds (default 15 minutes)."),
  saveDraftOnly: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "If true, saves the code draft immediately as 'draft_only' without requesting execution approval.",
    ),
})
export type ExecRequestAuthorizationInput = z.infer<
  typeof ExecRequestAuthorizationInputSchema
>

export const ExecRequestAuthorizationOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  authorization: ExecAuthorizationCardSchema,
  runEventSeq: z.number().int().min(1),
})
export type ExecRequestAuthorizationOutput = z.infer<
  typeof ExecRequestAuthorizationOutputSchema
>

// --- Operation 2: exec.decideAuthorization ---

export const ExecDecideAuthorizationInputSchema = z.looseObject({
  authorizationId: SafeIdSchema.describe(
    "Target execution authorization card identifier.",
  ),
  decision: ExecDecisionSchema.describe(
    "Human reviewer decision: 'approve', 'reject', 'save_draft_only', or 'revoke'.",
  ),
  reason: SafePublicTextSchema.optional().describe(
    "Optional reviewer rationale persisted on the authorization card and run audit log.",
  ),
  expectedBindingDigestSha256: Sha256HexSchema.optional().describe(
    "Optional binding digest CAS guard ensuring the reviewer reviewed this exact card.",
  ),
})
export type ExecDecideAuthorizationInput = z.infer<
  typeof ExecDecideAuthorizationInputSchema
>

export const ExecDecideAuthorizationOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  authorization: ExecAuthorizationCardSchema,
  runEventSeq: z.number().int().min(1).nullable(),
  approvedHeadMutated: z.literal(false),
})
export type ExecDecideAuthorizationOutput = z.infer<
  typeof ExecDecideAuthorizationOutputSchema
>

// --- Operation 3: exec.inspectAuthorization ---

export const ExecInspectAuthorizationInputSchema = z.looseObject({
  authorizationId: SafeIdSchema.describe(
    "Execution authorization card identifier to inspect.",
  ),
})
export type ExecInspectAuthorizationInput = z.infer<
  typeof ExecInspectAuthorizationInputSchema
>

export const ExecInspectAuthorizationOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  authorization: ExecAuthorizationCardSchema,
})
export type ExecInspectAuthorizationOutput = z.infer<
  typeof ExecInspectAuthorizationOutputSchema
>

// --- Operation 4: exec.listAuthorizations ---

export const ExecListAuthorizationsInputSchema = z.looseObject({
  runId: SafeIdSchema.optional().describe(
    "Optional filter by linked research run identifier.",
  ),
  status: ExecAuthorizationStatusSchema.optional().describe(
    "Optional filter by execution authorization status.",
  ),
  requestedBy: SafeIdSchema.optional().describe(
    "Optional filter by requester actorId.",
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .default(50)
    .describe("Maximum number of authorization cards to return (1..200)."),
  cursor: z.string().max(512).optional().describe("Opaque pagination cursor."),
})
export type ExecListAuthorizationsInput = z.infer<
  typeof ExecListAuthorizationsInputSchema
>

export const ExecListAuthorizationsOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  totalCount: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
  items: z.array(ExecAuthorizationCardSchema),
})
export type ExecListAuthorizationsOutput = z.infer<
  typeof ExecListAuthorizationsOutputSchema
>

// --- Operation 5: exec.run ---

export const ExecRunInputSchema = z.looseObject({
  authorizationId: SafeIdSchema.describe(
    "Approved one-shot execution authorization identifier to consume and execute.",
  ),
  expectedBindingDigestSha256: Sha256HexSchema.optional().describe(
    "Optional expected bindingDigestSha256 verified before one-shot consumption.",
  ),
  codeSource: ExecCodeSourceSchema.optional().describe(
    "Optional Python source verified against the authorized codeSha256 (any change triggers EXEC_BINDING_MISMATCH).",
  ),
  codeSha256: Sha256HexSchema.optional().describe(
    "Optional code SHA-256 verified against the authorized codeSha256.",
  ),
  environmentLock: ExecEnvironmentLockSchema.optional().describe(
    "Optional environment lock verified against the authorized lockfileSha256.",
  ),
  lockfileSha256: Sha256HexSchema.optional().describe(
    "Optional lockfile SHA-256 verified against the authorized environment lock.",
  ),
  inputScope: ExecInputScopeInputSchema.optional().describe(
    "Optional input scope verified against the authorized pinned revisions, segments, ROI, and writeIntent.",
  ),
  resourceBudget: ExecResourceBudgetSchema.optional().describe(
    "Optional resource budget verified against the authorized limits.",
  ),
  writeIntent: ExecWriteIntentSchema.optional().describe(
    "Optional writeIntent verified against the authorized writeIntent.",
  ),
})
export type ExecRunInput = z.infer<typeof ExecRunInputSchema>

export const ExecRunOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  authorization: ExecAuthorizationCardSchema,
  receipt: ExecExecutionReceiptSchema,
  runEventSeq: z.number().int().min(1),
  approvedHeadMutated: z.literal(false),
})
export type ExecRunOutput = z.infer<typeof ExecRunOutputSchema>

// --- Operation 6: exec.getAvailability ---

export const ExecGetAvailabilityInputSchema = z.looseObject({})
export type ExecGetAvailabilityInput = z.infer<
  typeof ExecGetAvailabilityInputSchema
>

export const ExecGetAvailabilityOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  executorStatus: ExecExecutorStatusSchema,
})
export type ExecGetAvailabilityOutput = z.infer<
  typeof ExecGetAvailabilityOutputSchema
>

// --- Operation 7: exec.cancel ---

export const ExecCancelInputSchema = z.looseObject({
  authorizationId: SafeIdSchema.describe(
    "Execution authorization identifier whose active Python execution should be stopped.",
  ),
  reason: SafePublicTextSchema.optional().describe(
    "Optional human-readable cancellation rationale.",
  ),
})
export type ExecCancelInput = z.infer<typeof ExecCancelInputSchema>

export const ExecCancelOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  authorizationId: SafeIdSchema,
  executionId: SafeIdSchema.nullable(),
  cancelled: z.boolean(),
  state: z.enum(["cancelling", "already_completed", "not_running"]),
  reason: SafePublicTextSchema.nullable().default(null),
})
export type ExecCancelOutput = z.infer<typeof ExecCancelOutputSchema>
