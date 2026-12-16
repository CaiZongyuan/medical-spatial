import { z } from "zod"
import {
  PatchEncodingSchema,
  SegmentationPatchRecordSchema,
} from "./annotation.js"
import {
  SafeRelativePathSchema,
  Sha256HexSchema,
} from "./dicom-decode.js"
import {
  DicomCodedEntrySchema,
  SegmentationFrameReferenceSchema,
  SegmentationOverlapEntrySchema,
} from "./io-seg.js"
import {
  MaskBboxXYZHalfOpenSchema,
  MaskCheckpointManifestSchema,
  SafePublicStringSchema,
} from "./mask-checkpoint.js"
import {
  ArtifactRefSchema,
  AssetRefSchema,
  RegularGridSchema,
  SCHEMA_VERSION,
} from "./spatial.js"
import { SafeIdSchema } from "./store.js"

// --- History & Checkpoint Policy Constants ---

export const DEFAULT_CHECKPOINT_MAX_STROKES = 64 as const
export const DEFAULT_CHECKPOINT_MIN_PATCH_BYTES = 1024 * 1024 // 1 MiB
export const DEFAULT_CHECKPOINT_BYTES_RATIO = 0.25 as const
export const DEFAULT_CHECKPOINT_MAX_REPLAY_MS = 100 as const

export const HistoryActionSchema = z.enum(["stroke", "undo", "redo", "restore"])
export type HistoryAction = z.infer<typeof HistoryActionSchema>

export const CheckpointTriggerReasonSchema = z.enum([
  "stroke_count",
  "patch_bytes",
  "replay_latency",
  "explicit",
])
export type CheckpointTriggerReason = z.infer<
  typeof CheckpointTriggerReasonSchema
>

export const CheckpointFaultModeSchema = z.enum([
  "none",
  "interrupt",
  "corrupt-chunk",
])
export type CheckpointFaultMode = z.infer<typeof CheckpointFaultModeSchema>

export const CheckpointPolicyConfigSchema = z.looseObject({
  maxStrokes: z.number().int().min(1).default(DEFAULT_CHECKPOINT_MAX_STROKES),
  minPatchBytes: z
    .number()
    .int()
    .min(1)
    .default(DEFAULT_CHECKPOINT_MIN_PATCH_BYTES),
  checkpointBytesRatio: z
    .number()
    .finite()
    .positive()
    .max(10)
    .default(DEFAULT_CHECKPOINT_BYTES_RATIO),
  maxReplayMs: z
    .number()
    .finite()
    .positive()
    .default(DEFAULT_CHECKPOINT_MAX_REPLAY_MS),
})

export type CheckpointPolicyConfig = z.infer<
  typeof CheckpointPolicyConfigSchema
>

// --- Recovery & Checkpoint Diagnostics ---

export const DraftCheckpointDiagnosticSchema = z.looseObject({
  code: SafePublicStringSchema,
  reason: SafePublicStringSchema,
  message: SafePublicStringSchema,
  segmentId: SafeIdSchema.optional(),
  chunkIndex: z.number().int().nonnegative().optional(),
  corruptedAssetId: SafeIdSchema.optional(),
  recoveredFromOldChain: z.boolean(),
  fallbackAnchorRevision: z.number().int().min(1).nullable().optional(),
  occurredAt: z.iso.datetime(),
})

export type DraftCheckpointDiagnostic = z.infer<
  typeof DraftCheckpointDiagnosticSchema
>

export const DraftCheckpointStatusSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  draftId: SafeIdSchema,
  checkpointAnchorRevision: z.number().int().min(1),
  lastCheckpointBytes: z.number().int().nonnegative(),
  patchesSinceCheckpoint: z.number().int().nonnegative(),
  patchBytesSinceCheckpoint: z.number().int().nonnegative(),
  patchBytesThreshold: z.number().int().min(1),
  lastReplayMs: z.number().finite().nonnegative(),
  activeCheckpointJobId: SafeIdSchema.nullable(),
  pendingTargetRevision: z.number().int().min(1).nullable(),
  compactionCount: z.number().int().nonnegative(),
  lastCompactedAt: z.iso.datetime().nullable(),
  lastTriggerReasons: z.array(CheckpointTriggerReasonSchema),
  lastError: DraftCheckpointDiagnosticSchema.nullable(),
})

export type DraftCheckpointStatus = z.infer<typeof DraftCheckpointStatusSchema>

export const DraftHistoryStateSummarySchema = z.looseObject({
  undoDepth: z.number().int().nonnegative(),
  redoDepth: z.number().int().nonnegative(),
  redoInvalidated: z.boolean(),
  invalidatedAtRevision: z.number().int().min(1).nullable(),
  invalidatedRedoRevisions: z.array(z.number().int().min(1)),
  checkpointStatus: DraftCheckpointStatusSchema,
})

export type DraftHistoryStateSummary = z.infer<
  typeof DraftHistoryStateSummarySchema
>

// --- Operation Contracts: draft.undo ---

export const DraftUndoInputSchema = z.looseObject({
  draftId: SafeIdSchema.describe("Target open draft identifier."),
  expectedHead: ArtifactRefSchema.describe(
    "Expected current draft head ({ id, revision }); mismatch returns REVISION_CONFLICT.",
  ),
  commandId: SafeIdSchema.optional().describe(
    "Optional client command identifier (auto-generated if omitted).",
  ),
  commentGrantId: SafeIdSchema.optional().describe(
    "Optional active spatial comment grant identifier enforcing edit scope.",
  ),
})

export type DraftUndoInput = z.infer<typeof DraftUndoInputSchema>

export const DraftUndoOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  draftId: SafeIdSchema,
  commandId: SafeIdSchema,
  authorId: SafeIdSchema,
  historyAction: z.literal("undo"),
  changed: z.boolean(),
  noChange: z.boolean(),
  reason: z.enum(["APPLIED", "NOTHING_TO_UNDO"]),
  previousHead: ArtifactRefSchema,
  head: ArtifactRefSchema,
  approvedHead: ArtifactRefSchema.nullable(),
  revertedRevision: ArtifactRefSchema.nullable(),
  revertedAction: HistoryActionSchema.nullable(),
  preValueVerified: z.boolean(),
  affectedSegmentIds: z.array(SafeIdSchema),
  patches: z.array(SegmentationPatchRecordSchema),
  addedVoxels: z.number().int().nonnegative(),
  removedVoxels: z.number().int().nonnegative(),
  netDeltaVoxels: z.number().int(),
  undoDepthRemaining: z.number().int().nonnegative(),
  redoDepthAvailable: z.number().int().nonnegative(),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
  replayDurationMs: z.number().finite().nonnegative(),
  recoveryDiagnostics: z.array(DraftCheckpointDiagnosticSchema),
})

export type DraftUndoOutput = z.infer<typeof DraftUndoOutputSchema>

// --- Operation Contracts: draft.redo ---

export const DraftRedoInputSchema = z.looseObject({
  draftId: SafeIdSchema.describe("Target open draft identifier."),
  expectedHead: ArtifactRefSchema.describe(
    "Expected current draft head ({ id, revision }); mismatch returns REVISION_CONFLICT.",
  ),
  commandId: SafeIdSchema.optional().describe(
    "Optional client command identifier (auto-generated if omitted).",
  ),
  commentGrantId: SafeIdSchema.optional().describe(
    "Optional active spatial comment grant identifier enforcing edit scope.",
  ),
})

export type DraftRedoInput = z.infer<typeof DraftRedoInputSchema>

export const DraftRedoOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  draftId: SafeIdSchema,
  commandId: SafeIdSchema,
  authorId: SafeIdSchema,
  historyAction: z.literal("redo"),
  changed: z.boolean(),
  noChange: z.boolean(),
  previousHead: ArtifactRefSchema,
  head: ArtifactRefSchema,
  approvedHead: ArtifactRefSchema.nullable(),
  reappliedRevision: ArtifactRefSchema,
  reappliedAction: HistoryActionSchema,
  preValueVerified: z.boolean(),
  affectedSegmentIds: z.array(SafeIdSchema),
  patches: z.array(SegmentationPatchRecordSchema),
  addedVoxels: z.number().int().nonnegative(),
  removedVoxels: z.number().int().nonnegative(),
  netDeltaVoxels: z.number().int(),
  undoDepthRemaining: z.number().int().nonnegative(),
  redoDepthAvailable: z.number().int().nonnegative(),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
  replayDurationMs: z.number().finite().nonnegative(),
  recoveryDiagnostics: z.array(DraftCheckpointDiagnosticSchema),
})

export type DraftRedoOutput = z.infer<typeof DraftRedoOutputSchema>

// --- Operation Contracts: history.diff ---

export const HistoryDiffInputSchema = z.looseObject({
  from: ArtifactRefSchema.describe(
    "Pinned source segmentation revision ({ id, revision }).",
  ),
  to: ArtifactRefSchema.describe(
    "Pinned target segmentation revision ({ id, revision }) of the same artifact.",
  ),
  segmentIds: z
    .array(SafeIdSchema)
    .min(1)
    .optional()
    .describe("Optional subset of segmentIds to compare."),
})

export type HistoryDiffInput = z.infer<typeof HistoryDiffInputSchema>

export const HistoryDiffSliceEntrySchema = z.looseObject({
  zIndex: z.number().int().nonnegative(),
  addedVoxels: z.number().int().nonnegative(),
  removedVoxels: z.number().int().nonnegative(),
  netDeltaVoxels: z.number().int(),
  voxelCountBefore: z.number().int().nonnegative(),
  voxelCountAfter: z.number().int().nonnegative(),
  changedBbox2d: z
    .tuple([
      z.number().int().nonnegative(),
      z.number().int().min(1),
      z.number().int().nonnegative(),
      z.number().int().min(1),
    ])
    .nullable(),
})

export type HistoryDiffSliceEntry = z.infer<typeof HistoryDiffSliceEntrySchema>

export const HistoryDiffSegmentEntrySchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  unchanged: z.boolean(),
  addedVoxels: z.number().int().nonnegative(),
  removedVoxels: z.number().int().nonnegative(),
  netDeltaVoxels: z.number().int(),
  voxelCountBefore: z.number().int().nonnegative(),
  voxelCountAfter: z.number().int().nonnegative(),
  volumeBeforeMm3: z.number().finite().nonnegative(),
  volumeAfterMm3: z.number().finite().nonnegative(),
  volumeDeltaMm3: z.number().finite(),
  volumeDeltaMl: z.number().finite(),
  changedSlices: z.array(z.number().int().nonnegative()),
  changedBboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  beforeDigestSha256: Sha256HexSchema,
  afterDigestSha256: Sha256HexSchema,
  beforeObjectDigestSha256: Sha256HexSchema,
  afterObjectDigestSha256: Sha256HexSchema,
  perSliceDiffs: z.array(HistoryDiffSliceEntrySchema).optional(),
})

export type HistoryDiffSegmentEntry = z.infer<
  typeof HistoryDiffSegmentEntrySchema
>

export const HistoryDiffOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  from: ArtifactRefSchema,
  to: ArtifactRefSchema,
  unchanged: z.boolean(),
  fromContentDigestSha256: Sha256HexSchema,
  toContentDigestSha256: Sha256HexSchema,
  totals: z.looseObject({
    changedSegmentCount: z.number().int().nonnegative(),
    addedVoxels: z.number().int().nonnegative(),
    removedVoxels: z.number().int().nonnegative(),
    netDeltaVoxels: z.number().int(),
    volumeDeltaMm3: z.number().finite(),
    volumeDeltaMl: z.number().finite(),
  }),
  segments: z.array(HistoryDiffSegmentEntrySchema),
  recoveryDiagnostics: z.array(DraftCheckpointDiagnosticSchema),
})

export type HistoryDiffOutput = z.infer<typeof HistoryDiffOutputSchema>

// --- Operation Contracts: history.restore ---

export const HistoryRestoreInputSchema = z.looseObject({
  draftId: SafeIdSchema.describe("Target open draft identifier."),
  expectedHead: ArtifactRefSchema.describe(
    "Expected current draft head ({ id, revision }); mismatch returns REVISION_CONFLICT.",
  ),
  restoreFrom: ArtifactRefSchema.describe(
    "Pinned historical revision ({ id, revision }) of the same segmentation artifact to restore.",
  ),
  commandId: SafeIdSchema.optional().describe(
    "Optional client command identifier (auto-generated if omitted).",
  ),
  commentGrantId: SafeIdSchema.optional().describe(
    "Optional active spatial comment grant identifier enforcing edit scope.",
  ),
})

export type HistoryRestoreInput = z.infer<typeof HistoryRestoreInputSchema>

export const HistoryRestoreOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  draftId: SafeIdSchema,
  commandId: SafeIdSchema,
  authorId: SafeIdSchema,
  historyAction: z.literal("restore"),
  changed: z.boolean(),
  noChange: z.boolean(),
  reason: z.enum(["RESTORED", "CONTENT_IDENTICAL"]),
  previousHead: ArtifactRefSchema,
  head: ArtifactRefSchema,
  restoredFrom: ArtifactRefSchema,
  approvedHead: ArtifactRefSchema.nullable(),
  affectedSegmentIds: z.array(SafeIdSchema),
  diff: HistoryDiffOutputSchema,
  patches: z.array(SegmentationPatchRecordSchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
  recoveryDiagnostics: z.array(DraftCheckpointDiagnosticSchema),
})

export type HistoryRestoreOutput = z.infer<typeof HistoryRestoreOutputSchema>

// --- Operation Contracts: checkpoint.compact ---

export const CheckpointCompactInputSchema = z.looseObject({
  draftId: SafeIdSchema.describe("Target draft identifier to compact."),
  targetRevision: ArtifactRefSchema.optional().describe(
    "Optional pinned revision in the draft to compact (defaults to current draft head at enqueue time).",
  ),
  triggerReasons: z
    .array(CheckpointTriggerReasonSchema)
    .optional()
    .describe("Optional trigger reasons recorded with the compaction job."),
})

export type CheckpointCompactInput = z.infer<
  typeof CheckpointCompactInputSchema
>

export const CheckpointCompactSegmentResultSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  patchesReplayed: z.number().int().nonnegative(),
  patchBytesReplayed: z.number().int().nonnegative(),
  checkpointByteLength: z.number().int().nonnegative(),
  checkpointAssetId: SafeIdSchema.nullable(),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
  sliceDigestsVerified: z.boolean(),
  recoveredFromOldChain: z.boolean(),
})

export type CheckpointCompactSegmentResult = z.infer<
  typeof CheckpointCompactSegmentResultSchema
>

export const CheckpointCompactOutputSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  workspaceId: SafeIdSchema,
  projectId: SafeIdSchema,
  draftId: SafeIdSchema,
  anchorRevision: ArtifactRefSchema,
  compactedRevision: ArtifactRefSchema,
  triggerReasons: z.array(CheckpointTriggerReasonSchema),
  totalPatchesReplayed: z.number().int().nonnegative(),
  totalPatchBytesReplayed: z.number().int().nonnegative(),
  previousCheckpointBytes: z.number().int().nonnegative(),
  newCheckpointBytes: z.number().int().nonnegative(),
  replayDurationMs: z.number().finite().nonnegative(),
  encodeDurationMs: z.number().finite().nonnegative(),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
  segments: z.array(CheckpointCompactSegmentResultSchema),
  recoveryDiagnostics: z.array(DraftCheckpointDiagnosticSchema),
  checkpointStatus: DraftCheckpointStatusSchema,
})

export type CheckpointCompactOutput = z.infer<
  typeof CheckpointCompactOutputSchema
>

// --- Python Worker Protocol Contracts: history.applyPatch, history.diff, history.compactCheckpoint ---

export const WorkerHistoryPatchStepInputSchema = z.looseObject({
  revision: z.number().int().min(1),
  segmentId: SafeIdSchema,
  bboxIjk: MaskBboxXYZHalfOpenSchema,
  beforeDigestSha256: Sha256HexSchema,
  afterDigestSha256: Sha256HexSchema,
  beforeObjectDigestSha256: Sha256HexSchema,
  afterObjectDigestSha256: Sha256HexSchema,
  encoding: PatchEncodingSchema,
  patchByteLength: z.number().int().min(1),
  patchSha256: Sha256HexSchema,
  patchPayloadPath: z.string().min(1),
})

export type WorkerHistoryPatchStepInput = z.infer<
  typeof WorkerHistoryPatchStepInputSchema
>

export const WorkerHistoryFallbackChainSchema = z.looseObject({
  anchorRevision: z.number().int().min(1),
  anchorCheckpointAssetId: SafeIdSchema.nullable(),
  anchorCheckpointIndex: MaskCheckpointManifestSchema,
  anchorCheckpointPayloadPath: z.string().min(1).nullable(),
  anchorSliceDigestsSha256: z.array(Sha256HexSchema),
  anchorLogicalMaskSha256: Sha256HexSchema,
  anchorObjectDigestSha256: Sha256HexSchema,
  patches: z.array(WorkerHistoryPatchStepInputSchema),
})

export type WorkerHistoryFallbackChain = z.infer<
  typeof WorkerHistoryFallbackChainSchema
>

export const WorkerHistorySegmentInputSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  description: SafePublicStringSchema.optional(),
  algorithmType: SafePublicStringSchema.optional(),
  algorithmName: SafePublicStringSchema.optional(),
  segmentedPropertyCategory: DicomCodedEntrySchema.optional(),
  segmentedPropertyType: DicomCodedEntrySchema.optional(),
  voxelCount: z.number().int().nonnegative(),
  sliceDigestsSha256: z.array(Sha256HexSchema),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
  checkpointAssetId: SafeIdSchema.nullable().optional(),
  checkpointIndex: MaskCheckpointManifestSchema,
  checkpointPayloadPath: z.string().min(1).nullable(),
  referencedFrameCount: z.number().int().nonnegative().optional(),
  zeroFilledSliceCount: z.number().int().nonnegative().optional(),
  sourceFrameCount: z.number().int().nonnegative().optional(),
  sourceSopReferences: z.array(SegmentationFrameReferenceSchema).optional(),
  fallbackChains: z.array(WorkerHistoryFallbackChainSchema).optional(),
})

export type WorkerHistorySegmentInput = z.infer<
  typeof WorkerHistorySegmentInputSchema
>

export const WorkerHistoryApplyPatchItemSchema = z.looseObject({
  segmentId: SafeIdSchema,
  bboxIjk: MaskBboxXYZHalfOpenSchema,
  expectedBeforeDigestSha256: Sha256HexSchema,
  expectedAfterDigestSha256: Sha256HexSchema,
  expectedBeforeObjectDigestSha256: Sha256HexSchema,
  expectedAfterObjectDigestSha256: Sha256HexSchema,
  encoding: PatchEncodingSchema,
  patchByteLength: z.number().int().min(1),
  rleXorByteLength: z.number().int().nonnegative(),
  bitmapXorByteLength: z.number().int().nonnegative(),
  patchSha256: Sha256HexSchema,
  patchPayloadPath: z.string().min(1),
})

export type WorkerHistoryApplyPatchItem = z.infer<
  typeof WorkerHistoryApplyPatchItemSchema
>

export const WorkerHistoryApplyPatchPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  action: z.enum(["undo", "redo"]),
  regularGrid: RegularGridSchema,
  segments: z.array(WorkerHistorySegmentInputSchema).min(1),
  existingOverlapSummary: z.array(SegmentationOverlapEntrySchema),
  patches: z.array(WorkerHistoryApplyPatchItemSchema).min(1),
  outputDir: z.string().min(1),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
})

export type WorkerHistoryApplyPatchPayload = z.infer<
  typeof WorkerHistoryApplyPatchPayloadSchema
>

export const WorkerHistoryUpdatedSegmentDataSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  voxelCountBefore: z.number().int().nonnegative(),
  voxelCountAfter: z.number().int().nonnegative(),
  addedVoxels: z.number().int().nonnegative(),
  removedVoxels: z.number().int().nonnegative(),
  netDeltaVoxels: z.number().int(),
  volumeMm3After: z.number().finite().nonnegative(),
  volumeMlAfter: z.number().finite().nonnegative(),
  patchBboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  beforeDigestSha256: Sha256HexSchema,
  afterDigestSha256: Sha256HexSchema,
  beforeObjectDigestSha256: Sha256HexSchema,
  afterObjectDigestSha256: Sha256HexSchema,
  changedSlices: z.array(z.number().int().nonnegative()),
  recomputedSlices: z.array(z.number().int().nonnegative()),
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  nonEmptySlices: z.array(z.number().int().nonnegative()),
  nonEmptySliceCount: z.number().int().nonnegative(),
  sliceDigestsSha256: z.array(Sha256HexSchema),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
  checkpointIndex: MaskCheckpointManifestSchema,
  stagedCheckpointFileName: SafeRelativePathSchema.nullable(),
  checkpointFileSha256: Sha256HexSchema.nullable(),
  checkpointFileByteLength: z.number().int().nonnegative(),
})

export type WorkerHistoryUpdatedSegmentData = z.infer<
  typeof WorkerHistoryUpdatedSegmentDataSchema
>

export const WorkerHistoryApplyPatchDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  preValueVerified: z.boolean(),
  replayDurationMs: z.number().finite().nonnegative(),
  updatedSegments: z.array(WorkerHistoryUpdatedSegmentDataSchema),
  overlapSummary: z.array(SegmentationOverlapEntrySchema),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
  recoveryDiagnostics: z.array(DraftCheckpointDiagnosticSchema),
})

export type WorkerHistoryApplyPatchData = z.infer<
  typeof WorkerHistoryApplyPatchDataSchema
>

export const WorkerHistoryApplyPatchRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("history.applyPatch"),
  payload: WorkerHistoryApplyPatchPayloadSchema,
})

export const WorkerHistoryApplyPatchResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("history.applyPatch"),
  result: WorkerHistoryApplyPatchDataSchema,
})

// --- Worker: history.diff (also emits restore patches when emitPatches=true) ---

export const WorkerHistoryDiffPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  regularGrid: RegularGridSchema,
  fromSegments: z.array(WorkerHistorySegmentInputSchema).min(1),
  toSegments: z.array(WorkerHistorySegmentInputSchema).min(1),
  segmentIds: z.array(SafeIdSchema).min(1).optional(),
  emitPatches: z.boolean().optional().default(false),
  verifyMasks: z.boolean().optional(),
  outputDir: z.string().min(1).optional(),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
})

export type WorkerHistoryDiffPayload = z.infer<
  typeof WorkerHistoryDiffPayloadSchema
>

export const WorkerHistoryDiffSegmentPatchSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  patchBboxIjk: MaskBboxXYZHalfOpenSchema,
  encoding: PatchEncodingSchema,
  patchByteLength: z.number().int().min(1),
  rleXorByteLength: z.number().int().nonnegative(),
  bitmapXorByteLength: z.number().int().nonnegative(),
  stagedPatchFileName: SafeRelativePathSchema,
  patchFileSha256: Sha256HexSchema,
  updatedSegment: WorkerHistoryUpdatedSegmentDataSchema,
})

export type WorkerHistoryDiffSegmentPatch = z.infer<
  typeof WorkerHistoryDiffSegmentPatchSchema
>

export const WorkerHistoryDiffDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  unchanged: z.boolean(),
  totals: z.looseObject({
    changedSegmentCount: z.number().int().nonnegative(),
    addedVoxels: z.number().int().nonnegative(),
    removedVoxels: z.number().int().nonnegative(),
    netDeltaVoxels: z.number().int(),
    volumeDeltaMm3: z.number().finite(),
    volumeDeltaMl: z.number().finite(),
  }),
  segments: z.array(HistoryDiffSegmentEntrySchema),
  emittedPatches: z.array(WorkerHistoryDiffSegmentPatchSchema),
  overlapSummary: z.array(SegmentationOverlapEntrySchema).optional(),
  contentDigestSha256: Sha256HexSchema.optional(),
  segmentationLogicalDigestSha256: Sha256HexSchema.optional(),
  recoveryDiagnostics: z.array(DraftCheckpointDiagnosticSchema),
})

export type WorkerHistoryDiffData = z.infer<typeof WorkerHistoryDiffDataSchema>

export const WorkerHistoryDiffRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("history.diff"),
  payload: WorkerHistoryDiffPayloadSchema,
})

export const WorkerHistoryDiffResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("history.diff"),
  result: WorkerHistoryDiffDataSchema,
})

// --- Worker: history.compactCheckpoint ---

export const WorkerHistoryCompactSegmentTaskSchema = z.looseObject({
  anchorSegment: WorkerHistorySegmentInputSchema,
  patches: z.array(WorkerHistoryPatchStepInputSchema),
  expectedTargetSegment: z.looseObject({
    segmentId: SafeIdSchema,
    segmentNumber: z.number().int().min(1),
    label: SafePublicStringSchema,
    voxelCount: z.number().int().nonnegative(),
    bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
    sliceDigestsSha256: z.array(Sha256HexSchema),
    logicalMaskSha256: Sha256HexSchema,
    objectDigestSha256: Sha256HexSchema,
  }),
  fallbackChains: z.array(WorkerHistoryFallbackChainSchema).optional(),
})

export type WorkerHistoryCompactSegmentTask = z.infer<
  typeof WorkerHistoryCompactSegmentTaskSchema
>

export const WorkerHistoryCompactPayloadSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  regularGrid: RegularGridSchema,
  anchorRevision: z.number().int().min(1),
  targetRevision: z.number().int().min(1),
  segments: z.array(WorkerHistoryCompactSegmentTaskSchema).min(1),
  outputDir: z.string().min(1),
  delayMs: z.number().int().nonnegative().max(10_000).optional().default(0),
  faultMode: CheckpointFaultModeSchema.optional().default("none"),
  allowedRoot: z.string().min(1).optional(),
  allowedInputRoot: z.string().min(1).optional(),
  allowedOutputRoot: z.string().min(1).optional(),
})

export type WorkerHistoryCompactPayload = z.infer<
  typeof WorkerHistoryCompactPayloadSchema
>

export const WorkerHistoryCompactSegmentDataSchema = z.looseObject({
  segmentId: SafeIdSchema,
  segmentNumber: z.number().int().min(1),
  label: SafePublicStringSchema,
  patchesReplayed: z.number().int().nonnegative(),
  patchBytesReplayed: z.number().int().nonnegative(),
  replayDurationMs: z.number().finite().nonnegative(),
  encodeDurationMs: z.number().finite().nonnegative(),
  voxelCount: z.number().int().nonnegative(),
  bboxIjk: MaskBboxXYZHalfOpenSchema.nullable(),
  sliceDigestsSha256: z.array(Sha256HexSchema),
  logicalMaskSha256: Sha256HexSchema,
  objectDigestSha256: Sha256HexSchema,
  sliceDigestsVerified: z.boolean(),
  recoveredFromOldChain: z.boolean(),
  checkpointIndex: MaskCheckpointManifestSchema,
  stagedCheckpointFileName: SafeRelativePathSchema.nullable(),
  checkpointFileSha256: Sha256HexSchema.nullable(),
  checkpointFileByteLength: z.number().int().nonnegative(),
})

export type WorkerHistoryCompactSegmentData = z.infer<
  typeof WorkerHistoryCompactSegmentDataSchema
>

export const WorkerHistoryCompactDataSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.literal("ok"),
  totalPatchesReplayed: z.number().int().nonnegative(),
  totalPatchBytesReplayed: z.number().int().nonnegative(),
  replayDurationMs: z.number().finite().nonnegative(),
  encodeDurationMs: z.number().finite().nonnegative(),
  newCheckpointBytes: z.number().int().nonnegative(),
  contentDigestSha256: Sha256HexSchema,
  segmentationLogicalDigestSha256: Sha256HexSchema,
  segments: z.array(WorkerHistoryCompactSegmentDataSchema),
  recoveryDiagnostics: z.array(DraftCheckpointDiagnosticSchema),
})

export type WorkerHistoryCompactData = z.infer<
  typeof WorkerHistoryCompactDataSchema
>

export const WorkerHistoryCompactRequestSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  type: z.literal("operation"),
  operation: z.literal("history.compactCheckpoint"),
  payload: WorkerHistoryCompactPayloadSchema,
})

export const WorkerHistoryCompactResponseSchema = z.looseObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  ok: z.literal(true),
  operation: z.literal("history.compactCheckpoint"),
  result: WorkerHistoryCompactDataSchema,
})

export { AssetRefSchema }
