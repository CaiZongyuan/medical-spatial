import { z } from "zod"
import { DraftRecordSchema } from "./annotation.js"
import { Sha256HexSchema } from "./dicom-decode.js"
import {
  HistoryDiffSegmentEntrySchema,
  HistoryDiffSliceEntrySchema,
} from "./history.js"
import { SafePublicStringSchema } from "./mask-checkpoint.js"
import { ArtifactRefSchema, SCHEMA_VERSION } from "./spatial.js"
import { SafeIdSchema } from "./store.js"

// --- Validation Report Contracts ---

export const ValidationCheckKindSchema = z.enum([
  "spatial-grid",
  "asset-integrity",
  "mask-digest",
  "overlap-consistency",
  "bounds",
  "pending-jobs",
])

export type ValidationCheckKind = z.infer<typeof ValidationCheckKindSchema>

export const ValidationCheckItemSchema = z.looseObject({
  checkId: SafeIdSchema,
  kind: ValidationCheckKindSchema,
  passed: z.boolean(),
  message: SafePublicStringSchema,
  details: z.record(z.string(), z.unknown()).optional(),
})

export type ValidationCheckItem = z.infer<typeof ValidationCheckItemSchema>

export const ValidationReportSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  validationId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  candidate: ArtifactRefSchema,
  contentHash: Sha256HexSchema,
  passed: z.boolean(),
  checks: z.array(ValidationCheckItemSchema).min(1),
  verifiedAt: z.iso.datetime(),
  engineVersion: SafePublicStringSchema,
})

export type ValidationReport = z.infer<typeof ValidationReportSchema>

// --- Review Request & Event Contracts (Plan §5.5, MS-34 / REV-01.a) ---

export const ReviewStatusSchema = z.enum(["pending", "approved", "rejected"])
export type ReviewStatus = z.infer<typeof ReviewStatusSchema>

export const ReviewDecisionSchema = z.enum([
  "submitted",
  "approved",
  "rejected",
])
export type ReviewDecision = z.infer<typeof ReviewDecisionSchema>

export const ReviewEventRecordSchema = z.looseObject({
  eventId: SafeIdSchema,
  reviewId: SafeIdSchema,
  actorId: SafeIdSchema,
  decision: ReviewDecisionSchema,
  reason: SafePublicStringSchema.nullable(),
  validationId: SafeIdSchema.nullable(),
  createdAt: z.iso.datetime(),
})

export type ReviewEventRecord = z.infer<typeof ReviewEventRecordSchema>

export const ReviewSliceDiffEntrySchema = HistoryDiffSliceEntrySchema
export type ReviewSliceDiffEntry = z.infer<typeof ReviewSliceDiffEntrySchema>

export const ReviewSegmentDiffEntrySchema = HistoryDiffSegmentEntrySchema
export type ReviewSegmentDiffEntry = z.infer<typeof ReviewSegmentDiffEntrySchema>

export const ReviewDiffSummarySchema = z.looseObject({
  changedSegmentCount: z.number().int().nonnegative(),
  totalSegmentCount: z.number().int().min(1),
  totalAddedVoxels: z.number().int().nonnegative(),
  totalRemovedVoxels: z.number().int().nonnegative(),
  netDeltaVoxels: z.number().int(),
  netVolumeDeltaMm3: z.number().finite(),
  netVolumeDeltaMl: z.number().finite(),
  changedSlices: z.array(z.number().int().nonnegative()),
  isEmptyDiff: z.boolean(),
})

export type ReviewDiffSummary = z.infer<typeof ReviewDiffSummarySchema>

export const ReviewRequestRecordSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  reviewId: SafeIdSchema,
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  draftId: SafeIdSchema,
  artifactId: SafeIdSchema,
  base: ArtifactRefSchema,
  baseApproved: ArtifactRefSchema.nullable(),
  candidate: ArtifactRefSchema,
  comparisonBaseline: ArtifactRefSchema,
  contentHash: Sha256HexSchema,
  validationId: SafeIdSchema,
  validationReport: ValidationReportSchema,
  status: ReviewStatusSchema,
  submittedBy: SafeIdSchema,
  submittedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  summary: ReviewDiffSummarySchema,
  perSegmentDiffs: z.array(ReviewSegmentDiffEntrySchema),
  note: SafePublicStringSchema.optional(),
})

export type ReviewRequestRecord = z.infer<typeof ReviewRequestRecordSchema>

// --- Operation Contracts: review.validateCandidate ---

export const ReviewValidateCandidateInputSchema = z.looseObject({
  candidate: ArtifactRefSchema.describe(
    "Pinned segmentation revision ({ id, revision }) to validate as a review candidate.",
  ),
  draftId: SafeIdSchema.optional().describe(
    "Optional draft identifier to verify zero pending/unconfirmed draft jobs.",
  ),
})

export type ReviewValidateCandidateInput = z.infer<
  typeof ReviewValidateCandidateInputSchema
>

export const ReviewValidateCandidateOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  validationId: SafeIdSchema,
  candidate: ArtifactRefSchema,
  contentHash: Sha256HexSchema,
  passed: z.boolean(),
  report: ValidationReportSchema,
})

export type ReviewValidateCandidateOutput = z.infer<
  typeof ReviewValidateCandidateOutputSchema
>

// --- Operation Contracts: draft.submitReview ---

export const DraftSubmitReviewInputSchema = z.looseObject({
  draftId: SafeIdSchema.describe(
    "Target open draft identifier to freeze into an immutable ReviewRequest.",
  ),
  expectedCandidate: ArtifactRefSchema.describe(
    "Expected current draft head ({ id, revision }) to freeze as candidate; mismatch returns REVISION_CONFLICT.",
  ),
  validationId: SafeIdSchema.optional().describe(
    "Validation report identifier returned by review.validateCandidate bound to exact (candidate, contentHash).",
  ),
  expectedContentHash: Sha256HexSchema.optional().describe(
    "Optional expected canonical collection contentHash (regular grid + label semantics + all per-object digests).",
  ),
  reviewId: SafeIdSchema.optional().describe(
    "Optional explicit review request identifier.",
  ),
  note: SafePublicStringSchema.optional().describe(
    "Optional human-readable submission note recorded with the review request.",
  ),
})

export type DraftSubmitReviewInput = z.infer<typeof DraftSubmitReviewInputSchema>

export const DraftSubmitReviewOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  reviewId: SafeIdSchema,
  draftId: SafeIdSchema,
  draft: DraftRecordSchema,
  review: ReviewRequestRecordSchema,
  currentApprovedHead: ArtifactRefSchema.nullable(),
  isBaselineStale: z.boolean(),
  events: z.array(ReviewEventRecordSchema),
})

export type DraftSubmitReviewOutput = z.infer<
  typeof DraftSubmitReviewOutputSchema
>

// --- Operation Contracts: review.inspect ---

export const ReviewInspectInputSchema = z.looseObject({
  reviewId: SafeIdSchema.describe("Review request identifier to inspect."),
  includeSliceBreakdown: z
    .boolean()
    .optional()
    .default(true)
    .describe(
      "Whether to include per-slice diff breakdowns (perSliceDiffs) in each segment entry.",
    ),
})

export type ReviewInspectInput = z.infer<typeof ReviewInspectInputSchema>

export const ReviewInspectOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  review: ReviewRequestRecordSchema,
  currentApprovedHead: ArtifactRefSchema.nullable(),
  isBaselineStale: z.boolean(),
  events: z.array(ReviewEventRecordSchema),
})

export type ReviewInspectOutput = z.infer<typeof ReviewInspectOutputSchema>

// --- Operation Contracts: review.list ---

export const ReviewListInputSchema = z.looseObject({
  status: ReviewStatusSchema.optional().describe(
    "Optional filter by review status ('pending', 'approved', or 'rejected').",
  ),
  artifactId: SafeIdSchema.optional().describe(
    "Optional filter by target segmentation artifactId.",
  ),
  draftId: SafeIdSchema.optional().describe(
    "Optional filter by source draftId.",
  ),
})

export type ReviewListInput = z.infer<typeof ReviewListInputSchema>

export const ReviewListOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  totalCount: z.number().int().nonnegative(),
  items: z.array(ReviewRequestRecordSchema),
})

export type ReviewListOutput = z.infer<typeof ReviewListOutputSchema>
