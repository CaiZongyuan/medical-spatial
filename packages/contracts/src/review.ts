import { z } from "zod"
import { DraftRecordSchema } from "./annotation.js"
import { Sha256HexSchema } from "./dicom-decode.js"
import {
  HistoryDiffSegmentEntrySchema,
  HistoryDiffSliceEntrySchema,
} from "./history.js"
import { SafePublicStringSchema } from "./mask-checkpoint.js"
import { VerificationEvidenceBundleSchema } from "./obs-bundle.js"
import {
  ProjectImportLocalApprovalStatusSchema,
  ProjectImportSourceReferenceRevisionSchema,
} from "./project-package.js"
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

export const ReviewModeSchema = z.enum(["multi-reviewer", "solo-research"])
export type ReviewMode = z.infer<typeof ReviewModeSchema>

export const ReviewPolicySchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  policyVersion: z.number().int().min(1),
  mode: ReviewModeSchema,
  allowSelfReviewWithExplicitFlag: z.boolean(),
  updatedBy: SafeIdSchema.optional(),
  updatedAt: z.iso.datetime().optional(),
})
export type ReviewPolicy = z.infer<typeof ReviewPolicySchema>

export const ApprovedHeadRecordSchema = z.looseObject({
  artifactRef: ArtifactRefSchema,
  reviewId: SafeIdSchema.nullable(),
  approvedBy: SafeIdSchema,
  approvedAt: z.iso.datetime(),
})
export type ApprovedHeadRecord = z.infer<typeof ApprovedHeadRecordSchema>

export const ReviewApprovalHistoryEntrySchema = z.looseObject({
  reviewId: SafeIdSchema,
  draftId: SafeIdSchema,
  candidate: ArtifactRefSchema,
  baseApproved: ArtifactRefSchema.nullable(),
  contentHash: Sha256HexSchema,
  validationId: SafeIdSchema,
  submittedBy: SafeIdSchema,
  submittedAt: z.iso.datetime(),
  decidedBy: SafeIdSchema,
  decidedAt: z.iso.datetime(),
  reason: SafePublicStringSchema.nullable(),
  selfReviewed: z.boolean(),
  policyVersion: z.number().int().min(1),
  reviewMode: ReviewModeSchema,
  isCurrentApprovedHead: z.boolean(),
})
export type ReviewApprovalHistoryEntry = z.infer<
  typeof ReviewApprovalHistoryEntrySchema
>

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
  decidedBy: SafeIdSchema.optional(),
  decidedAt: z.iso.datetime().optional(),
  decisionReason: SafePublicStringSchema.nullable().optional(),
  selfReviewed: z.boolean().optional(),
  policyVersion: z.number().int().min(1).optional(),
  reviewMode: ReviewModeSchema.optional(),
  adoptedFromReviewId: SafeIdSchema.optional(),
  adoptedFromCandidate: ArtifactRefSchema.optional(),
  adoptedSegmentIds: z.array(SafeIdSchema).optional(),
  verificationEvidence: VerificationEvidenceBundleSchema.optional(),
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
  commentGrantId: SafeIdSchema.optional().describe(
    "Optional active spatial comment grant identifier enforcing edit/submit scope.",
  ),
  verificationId: SafeIdSchema.optional().describe(
    "Optional VerificationEvidenceBundle identifier produced by observation.bundle(mode='verification') or post-write verification.",
  ),
  verificationEvidence: VerificationEvidenceBundleSchema.optional().describe(
    "Optional inline VerificationEvidenceBundle validated for 4-pillar completeness and revision/digest freshness before review submission.",
  ),
  requireVerificationEvidence: z
    .boolean()
    .optional()
    .describe(
      "When true, mandates complete, non-stale 4-pillar verification evidence (changeScope, spatialMapping, integrity, boundaryCheck) before freezing the draft for review.",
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
  isCurrentApprovedHead: z.boolean(),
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

// --- Operation Contracts: review.approve (MS-35 / REV-01.b) ---

export const ReviewApproveInputSchema = z.looseObject({
  reviewId: SafeIdSchema.describe(
    "Pending review request identifier to approve.",
  ),
  expectedCandidate: ArtifactRefSchema.describe(
    "Expected pinned candidate revision ({ id, revision }) being approved; must match the frozen ReviewRequest.",
  ),
  expectedBaseApproved: ArtifactRefSchema.nullable().describe(
    "Expected current approvedHead ({ id, revision } or null for the very first approval); atomically CAS-checked against approved_heads.",
  ),
  expectedContentHash: Sha256HexSchema.describe(
    "Expected canonical whole-collection contentHash (SHA-256) of the candidate.",
  ),
  validationId: SafeIdSchema.describe(
    "Validation report identifier bound to (candidate, contentHash) with passed === true.",
  ),
  explicitSelfReview: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Explicit self-review acknowledgement required when an authorized human reviewer approves their own submission in solo-research mode.",
    ),
  reason: SafePublicStringSchema.optional().describe(
    "Optional human-readable approval note recorded in review_events.",
  ),
})

export type ReviewApproveInput = z.infer<typeof ReviewApproveInputSchema>

export const ReviewApproveOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  reviewId: SafeIdSchema,
  decision: z.literal("approved"),
  decidedBy: SafeIdSchema,
  decidedAt: z.iso.datetime(),
  selfReviewed: z.boolean(),
  policyVersion: z.number().int().min(1),
  reviewMode: ReviewModeSchema,
  previousApprovedHead: ArtifactRefSchema.nullable(),
  approvedHead: ArtifactRefSchema,
  review: ReviewRequestRecordSchema,
  events: z.array(ReviewEventRecordSchema),
})

export type ReviewApproveOutput = z.infer<typeof ReviewApproveOutputSchema>

// --- Operation Contracts: review.reject (MS-35 / REV-01.b) ---

export const ReviewRejectInputSchema = z.looseObject({
  reviewId: SafeIdSchema.describe(
    "Pending review request identifier to reject.",
  ),
  reason: SafePublicStringSchema.refine((v) => v.trim().length > 0, {
    message: "Rejection reason must be a non-empty string.",
  }).describe(
    "Mandatory non-empty human-readable rationale for rejecting this review request.",
  ),
  expectedCandidate: ArtifactRefSchema.optional().describe(
    "Optional expected pinned candidate revision ({ id, revision }) guard.",
  ),
  expectedContentHash: Sha256HexSchema.optional().describe(
    "Optional expected canonical collection contentHash (SHA-256) guard.",
  ),
})

export type ReviewRejectInput = z.infer<typeof ReviewRejectInputSchema>

export const ReviewRejectOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  reviewId: SafeIdSchema,
  decision: z.literal("rejected"),
  decidedBy: SafeIdSchema,
  decidedAt: z.iso.datetime(),
  reason: SafePublicStringSchema,
  policyVersion: z.number().int().min(1),
  reviewMode: ReviewModeSchema,
  currentApprovedHead: ArtifactRefSchema.nullable(),
  review: ReviewRequestRecordSchema,
  events: z.array(ReviewEventRecordSchema),
})

export type ReviewRejectOutput = z.infer<typeof ReviewRejectOutputSchema>

// --- Operation Contracts: review.adoptToDraft (MS-35 / REV-01.b) ---

export const ReviewAdoptToDraftInputSchema = z.looseObject({
  reviewId: SafeIdSchema.describe(
    "Source review request identifier to record partial-adoption provenance from.",
  ),
  base: ArtifactRefSchema.optional().describe(
    "Optional explicit base segmentation revision ({ id, revision }); defaults to current approvedHead or source review base.",
  ),
  draftId: SafeIdSchema.optional().describe(
    "Optional explicit identifier for the newly opened draft.",
  ),
  adoptedSegmentIds: z
    .array(SafeIdSchema)
    .min(1)
    .optional()
    .describe(
      "Optional subset of segment identifiers intended for selective adoption into the new draft.",
    ),
  note: SafePublicStringSchema.optional().describe(
    "Optional human-readable partial-adoption note.",
  ),
})

export type ReviewAdoptToDraftInput = z.infer<
  typeof ReviewAdoptToDraftInputSchema
>

export const ReviewAdoptToDraftOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  sourceReviewId: SafeIdSchema,
  sourceCandidate: ArtifactRefSchema,
  draft: DraftRecordSchema,
  base: ArtifactRefSchema,
  baseApproved: ArtifactRefSchema.nullable(),
  head: ArtifactRefSchema,
  authorId: SafeIdSchema,
  adoptedSegmentIds: z.array(SafeIdSchema).optional(),
})

export type ReviewAdoptToDraftOutput = z.infer<
  typeof ReviewAdoptToDraftOutputSchema
>

// --- Operation Contracts: review.getApprovedHead (MS-35 / REV-01.b) ---

export const ReviewGetApprovedHeadInputSchema = z.looseObject({
  artifactId: SafeIdSchema.describe(
    "Segmentation artifact identifier whose approved head and historical approval audit trail to query.",
  ),
})

export type ReviewGetApprovedHeadInput = z.infer<
  typeof ReviewGetApprovedHeadInputSchema
>

export const ReviewGetApprovedHeadOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  artifactId: SafeIdSchema,
  status: z.enum(["approved", "unapproved-reference"]),
  approvedHead: ArtifactRefSchema.nullable(),
  approvedRecord: ApprovedHeadRecordSchema.nullable(),
  latestRevision: z.number().int().min(1),
  policy: ReviewPolicySchema,
  approvalHistory: z.array(ReviewApprovalHistoryEntrySchema),
  localApprovalStatus: ProjectImportLocalApprovalStatusSchema.optional(),
  sourceApprovedReference:
    ProjectImportSourceReferenceRevisionSchema.nullable().optional(),
})

export type ReviewGetApprovedHeadOutput = z.infer<
  typeof ReviewGetApprovedHeadOutputSchema
>

// --- Operation Contracts: review.setPolicy (MS-35 / REV-01.b) ---

export const ReviewSetPolicyInputSchema = z.looseObject({
  mode: ReviewModeSchema.describe(
    "Target project review policy mode: 'multi-reviewer' (default, self-review forbidden) or 'solo-research' (author with review.approve may self-approve with explicitSelfReview=true).",
  ),
})

export type ReviewSetPolicyInput = z.infer<typeof ReviewSetPolicyInputSchema>

export const ReviewSetPolicyOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  policy: ReviewPolicySchema,
})

export type ReviewSetPolicyOutput = z.infer<typeof ReviewSetPolicyOutputSchema>

// --- Operation Contracts: review.submitAsIs (MS-55 / PROJ-02.b, Plan §5.5 & §5.6 #5) ---

export const ReviewSubmitAsIsInputSchema = z.looseObject({
  candidate: ArtifactRefSchema.describe(
    "Pinned local reference segmentation revision ({ id, revision }) to validate and submit for local review as-is without requiring artificial edits.",
  ),
  draftId: SafeIdSchema.optional().describe(
    "Optional explicit draft identifier to allocate for the as-is submission.",
  ),
  reviewId: SafeIdSchema.optional().describe(
    "Optional explicit review request identifier.",
  ),
  note: SafePublicStringSchema.optional().describe(
    "Optional human-readable submission note recorded with the as-is review request.",
  ),
})
export type ReviewSubmitAsIsInput = z.infer<typeof ReviewSubmitAsIsInputSchema>

export const ReviewSubmitAsIsOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  draftId: SafeIdSchema,
  reviewId: SafeIdSchema,
  validationId: SafeIdSchema,
  candidate: ArtifactRefSchema,
  comparisonBaseline: ArtifactRefSchema,
  draft: DraftRecordSchema,
  review: ReviewRequestRecordSchema,
  currentApprovedHead: ArtifactRefSchema.nullable(),
  isBaselineStale: z.boolean(),
  events: z.array(ReviewEventRecordSchema),
})
export type ReviewSubmitAsIsOutput = z.infer<
  typeof ReviewSubmitAsIsOutputSchema
>
