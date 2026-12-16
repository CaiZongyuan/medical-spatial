import { existsSync } from "node:fs"
import { resolve } from "node:path"
import {
  type ApiError,
  type ArtifactRef,
  type AssetRef,
  type AuthPrincipal,
  BOOLEAN_GRID_CORNER_TOLERANCE_MM,
  BOOLEAN_GRID_ORIGIN_TOLERANCE_MM,
  type BooleanGridDiff,
  BooleanGridDiffSchema,
  type BooleanOperationKind,
  CONNECTIVITY_RULE_DESCRIPTIONS,
  ComponentsMeasurementPayloadSchema,
  type ConnectivityRule,
  type RegularGrid,
  SCHEMA_VERSION,
  SEGMENTATION_BOOLEAN_ALGORITHM_ID,
  SEGMENTATION_BOOLEAN_ALGORITHM_VERSION,
  SEGMENTATION_COMPONENTS_ALGORITHM_ID,
  SEGMENTATION_COMPONENTS_ALGORITHM_VERSION,
  SERVICE_PERMISSIONS,
  SafeIdSchema,
  type SegmentationBooleanInput,
  SegmentationBooleanInputSchema,
  type SegmentationBooleanOutput,
  SegmentationBooleanOutputSchema,
  type SegmentationComponentsInput,
  SegmentationComponentsInputSchema,
  type SegmentationComponentsOutput,
  SegmentationComponentsOutputSchema,
  type SegmentationOverlapEntry,
  SegmentationPayloadSchema,
  type SegmentationSegmentRecord,
  SegmentationSegmentRecordSchema,
  type WorkerBooleanExistingSegmentInput,
  type WorkerBooleanSegmentInput,
  type WorkerProgressMessage,
  type WorkerResourceLimits,
  type WorkerSegmentationBooleanData,
  type WorkerSegmentationComponentsData,
  type WorkerStagedSegmentResult,
} from "@medical-spatial/contracts"
import { sha256CanonicalJson } from "./canonical.js"
import { CoreStoreError } from "./errors.js"
import {
  type CoreResourceBudget,
  type OperationRegistry,
  evaluateHeavyMemoryBudget,
  resolveCoreResourceBudget,
} from "./operation-registry.js"
import { assetDiskPath } from "./paths.js"
import {
  type NormalizedSegmentationPayload,
  loadPinnedSegmentationForProject,
} from "./seg-operations.js"
import { inspectRawSegmentationPayloadGuards } from "./spatial-operations.js"
import type {
  StagedCasFileInput,
  StagedDraftAdvanceSpec,
  StagedDraftCreateSpec,
  StagedMultiArtifactEntry,
  StoreFaultHooks,
  WorkspaceStore,
} from "./store.js"

// --- Worker Adapter Contracts ---

export interface SegmentationBooleanWorkerRequest {
  readonly operation: BooleanOperationKind
  readonly leftGrid: RegularGrid
  readonly rightGrid: RegularGrid
  readonly leftSegment: WorkerBooleanSegmentInput
  readonly rightSegment: WorkerBooleanSegmentInput
  readonly outputSegmentId: string
  readonly outputSegmentNumber: number
  readonly outputSegmentLabel: string
  readonly existingDraftSegments?: readonly WorkerBooleanExistingSegmentInput[]
  readonly outputDir: string
  readonly allowedRoot?: string
  readonly allowedInputRoot?: string
  readonly allowedOutputRoot?: string
  readonly limits?: WorkerResourceLimits
}

export type SegmentationBooleanWorkerResult =
  | { readonly ok: true; readonly result: WorkerSegmentationBooleanData }
  | { readonly ok: false; readonly error: ApiError }

export interface SegmentationComponentsWorkerRequest {
  readonly sourceSegmentation: ArtifactRef
  readonly grid: RegularGrid
  readonly segment: WorkerBooleanSegmentInput
  readonly connectivity: ConnectivityRule
  readonly minVoxels: number
  readonly extractComponentRank?: number
  readonly extractSegmentId?: string
  readonly extractSegmentNumber?: number
  readonly extractSegmentLabel?: string
  readonly existingDraftSegments?: readonly WorkerBooleanExistingSegmentInput[]
  readonly outputDir: string
  readonly allowedRoot?: string
  readonly allowedInputRoot?: string
  readonly allowedOutputRoot?: string
  readonly limits?: WorkerResourceLimits
}

export type SegmentationComponentsWorkerResult =
  | { readonly ok: true; readonly result: WorkerSegmentationComponentsData }
  | { readonly ok: false; readonly error: ApiError }

export interface SpatialBooleanWorkerAdapter {
  executeSegmentationBoolean(
    request: SegmentationBooleanWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SegmentationBooleanWorkerResult>
  executeSegmentationComponents(
    request: SegmentationComponentsWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SegmentationComponentsWorkerResult>
}

export interface SpatialBooleanOperationsOptions {
  readonly spatialBooleanWorkerAdapter?: SpatialBooleanWorkerAdapter
  readonly getFaultHooks?: () => StoreFaultHooks | undefined
  readonly resourceBudget?: Partial<CoreResourceBudget>
}

// --- Shared Validation & Digest Helpers ---

function round6(value: number): number {
  const r = Math.round(value * 1e6) / 1e6
  return Object.is(r, -0) ? 0 : r
}

function affineOrigin(m: readonly number[]): [number, number, number] {
  return [m[3], m[7], m[11]]
}

function affineSpacing(m: readonly number[]): [number, number, number] {
  return [
    Math.hypot(m[0], m[4], m[8]),
    Math.hypot(m[1], m[5], m[9]),
    Math.hypot(m[2], m[6], m[10]),
  ]
}

function applyAffine(
  m: readonly number[],
  x: number,
  y: number,
  z: number,
): [number, number, number] {
  return [
    m[0] * x + m[1] * y + m[2] * z + m[3],
    m[4] * x + m[5] * y + m[6] * z + m[7],
    m[8] * x + m[9] * y + m[10] * z + m[11],
  ]
}

export function compareRegularGridsForBoolean(
  left: RegularGrid,
  right: RegularGrid,
): { readonly matches: boolean; readonly reason?: string; readonly diff: BooleanGridDiff } {
  const frameIdMatch = left.spatial.frameId === right.spatial.frameId
  const dimensionsMatch =
    left.dimensionsXYZ[0] === right.dimensionsXYZ[0] &&
    left.dimensionsXYZ[1] === right.dimensionsXYZ[1] &&
    left.dimensionsXYZ[2] === right.dimensionsXYZ[2]
  const storageOrderMatch = left.storageOrder === right.storageOrder

  const lOrig = affineOrigin(left.voxelToWorld)
  const rOrig = affineOrigin(right.voxelToWorld)
  const originDeltaMm = Math.hypot(
    lOrig[0] - rOrig[0],
    lOrig[1] - rOrig[1],
    lOrig[2] - rOrig[2],
  )

  const lSp = affineSpacing(left.voxelToWorld)
  const rSp = affineSpacing(right.voxelToWorld)
  const maxSpacingDeltaMm = Math.max(
    Math.abs(lSp[0] - rSp[0]),
    Math.abs(lSp[1] - rSp[1]),
    Math.abs(lSp[2] - rSp[2]),
  )

  let maxAffineElementDelta = 0
  for (let i = 0; i < 16; i += 1) {
    const d = Math.abs(left.voxelToWorld[i] - right.voxelToWorld[i])
    if (d > maxAffineElementDelta) {
      maxAffineElementDelta = d
    }
  }

  let maxCornerDeltaMm = 0
  for (const cx of [0, 1]) {
    for (const cy of [0, 1]) {
      for (const cz of [0, 1]) {
        const lp = applyAffine(
          left.voxelToWorld,
          cx * (left.dimensionsXYZ[0] - 1),
          cy * (left.dimensionsXYZ[1] - 1),
          cz * (left.dimensionsXYZ[2] - 1),
        )
        const rp = applyAffine(
          right.voxelToWorld,
          cx * (right.dimensionsXYZ[0] - 1),
          cy * (right.dimensionsXYZ[1] - 1),
          cz * (right.dimensionsXYZ[2] - 1),
        )
        const d = Math.hypot(lp[0] - rp[0], lp[1] - rp[1], lp[2] - rp[2])
        if (d > maxCornerDeltaMm) {
          maxCornerDeltaMm = d
        }
      }
    }
  }

  const diff = BooleanGridDiffSchema.parse({
    frameIdMatch,
    leftFrameId: left.spatial.frameId,
    rightFrameId: right.spatial.frameId,
    dimensionsMatch,
    leftDimensionsXYZ: left.dimensionsXYZ,
    rightDimensionsXYZ: right.dimensionsXYZ,
    storageOrderMatch,
    leftStorageOrder: left.storageOrder,
    rightStorageOrder: right.storageOrder,
    leftOriginLPS: [round6(lOrig[0]), round6(lOrig[1]), round6(lOrig[2])],
    rightOriginLPS: [round6(rOrig[0]), round6(rOrig[1]), round6(rOrig[2])],
    originDeltaMm: round6(originDeltaMm),
    leftSpacingMm: [round6(lSp[0]), round6(lSp[1]), round6(lSp[2])],
    rightSpacingMm: [round6(rSp[0]), round6(rSp[1]), round6(rSp[2])],
    maxSpacingDeltaMm: round6(maxSpacingDeltaMm),
    maxAffineElementDelta: round6(maxAffineElementDelta),
    maxCornerDeltaMm: round6(maxCornerDeltaMm),
    originToleranceMm: BOOLEAN_GRID_ORIGIN_TOLERANCE_MM,
    cornerToleranceMm: BOOLEAN_GRID_CORNER_TOLERANCE_MM,
  })

  if (!frameIdMatch) {
    return { matches: false, reason: "FRAME_ID_MISMATCH", diff }
  }
  if (!dimensionsMatch) {
    return { matches: false, reason: "GRID_DIMENSIONS_MISMATCH", diff }
  }
  if (!storageOrderMatch) {
    return { matches: false, reason: "GRID_STORAGE_ORDER_MISMATCH", diff }
  }
  if (
    originDeltaMm > BOOLEAN_GRID_ORIGIN_TOLERANCE_MM ||
    maxAffineElementDelta > BOOLEAN_GRID_ORIGIN_TOLERANCE_MM ||
    maxCornerDeltaMm > BOOLEAN_GRID_CORNER_TOLERANCE_MM
  ) {
    return { matches: false, reason: "GRID_AFFINE_MISMATCH", diff }
  }
  return { matches: true, diff }
}

export function assertGridsMatchForBoolean(
  left: RegularGrid,
  right: RegularGrid,
  contextLabel = "boolean operands",
): void {
  const cmp = compareRegularGridsForBoolean(left, right)
  if (cmp.matches) return

  const d = cmp.diff
  let message: string
  if (cmp.reason === "FRAME_ID_MISMATCH") {
    message = `${contextLabel} do not share the same spatial frameId ("${d.leftFrameId}" vs "${d.rightFrameId}").`
  } else if (cmp.reason === "GRID_DIMENSIONS_MISMATCH") {
    message = `${contextLabel} do not share identical regular grid dimensions ([${d.leftDimensionsXYZ.join(", ")}] vs [${d.rightDimensionsXYZ.join(", ")}]).`
  } else if (cmp.reason === "GRID_STORAGE_ORDER_MISMATCH") {
    message = `${contextLabel} have mismatched storageOrder ("${d.leftStorageOrder}" vs "${d.rightStorageOrder}").`
  } else {
    message = `${contextLabel} do not share the same regular sampling grid (originDeltaMm=${d.originDeltaMm}, maxSpacingDeltaMm=${d.maxSpacingDeltaMm}, maxCornerDeltaMm=${d.maxCornerDeltaMm}).`
  }

  throw new CoreStoreError("SPATIAL_MISMATCH", message, {
    details: {
      reason: cmp.reason,
      gridDiff: d,
    },
    suggestions: [
      "Verify both operands share the same spatial frameId, dimensionsXYZ, origin, spacing, and orientation, or explicitly resample onto a common RegularGrid first.",
    ],
  })
}

function assertSegRefProjectOwnedInAuthHook(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly rawRef: unknown
  readonly label: string
}): void {
  if (params.rawRef === null || typeof params.rawRef !== "object") return
  const refObj = params.rawRef as { id?: unknown; revision?: unknown }
  if (typeof refObj.id !== "string" || refObj.id.trim().length === 0) return
  const segId = refObj.id.trim()

  if (
    typeof refObj.revision === "number" &&
    Number.isInteger(refObj.revision) &&
    refObj.revision >= 1
  ) {
    const rev = params.store.getRevision({ id: segId, revision: refObj.revision })
    if (rev && rev.projectId !== params.projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `${params.label} ${segId}@${refObj.revision} does not belong to project "${params.projectId}".`,
        {
          details: {
            projectId: params.projectId,
            artifactId: segId,
            revision: refObj.revision,
          },
        },
      )
    }
  }

  const art = params.store.getArtifact(segId)
  if (art && art.projectId !== params.projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${params.label} "${segId}" does not belong to project "${params.projectId}".`,
      {
        details: {
          projectId: params.projectId,
          artifactId: segId,
        },
      },
    )
  }
}

function assertArtifactIdProjectOwnedInAuthHook(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly rawArtifactId: unknown
  readonly label: string
}): void {
  if (
    typeof params.rawArtifactId !== "string" ||
    params.rawArtifactId.trim().length === 0
  ) {
    return
  }
  const artId = params.rawArtifactId.trim()
  const art = params.store.getArtifact(artId)
  if (art && art.projectId !== params.projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${params.label} "${artId}" does not belong to project "${params.projectId}".`,
      {
        details: {
          projectId: params.projectId,
          artifactId: artId,
        },
      },
    )
  }
}

function assertDraftIdProjectOwnedInAuthHook(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly rawDraftId: unknown
}): void {
  const parsed = SafeIdSchema.safeParse(params.rawDraftId)
  if (!parsed.success) return
  const draft = params.store.getDraft(parsed.data)
  if (draft && draft.projectId !== params.projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Draft "${parsed.data}" does not belong to project "${params.projectId}".`,
      {
        details: {
          projectId: params.projectId,
          draftId: parsed.data,
        },
      },
    )
  }
  if (draft && draft.commentGrantId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Draft "${parsed.data}" is scoped to comment grant "${draft.commentGrantId}"; boolean and component draft-segment writes cannot mutate a grant-scoped draft outside per-voxel ROI enforcement.`,
      {
        details: {
          reason: "COMMENT_GRANT_OPERATION_FORBIDDEN",
          draftId: parsed.data,
          commentGrantId: draft.commentGrantId,
        },
      },
    )
  }
}

function assertPrincipalSegmentsAllowed(
  principal: AuthPrincipal,
  segmentIds: readonly (string | undefined)[],
): void {
  const allowedRaw = (principal as { allowedSegments?: unknown }).allowedSegments
  if (!Array.isArray(allowedRaw)) return
  const allowed = new Set(
    allowedRaw.filter((s): s is string => typeof s === "string" && s.trim().length > 0),
  )
  for (const rawSegId of segmentIds) {
    if (!rawSegId) continue
    const segId = rawSegId.trim()
    if (!segId) continue
    if (!allowed.has(segId)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" is not authorized to access segment "${segId}".`,
        {
          details: {
            reason: "SEGMENT_NOT_AUTHORIZED",
            segmentId: segId,
          },
          suggestions: [
            "Ensure the principal's allowedSegments scope includes all referenced segments.",
          ],
        },
      )
    }
  }
}

function findSegmentOrThrow(
  segPayload: NormalizedSegmentationPayload,
  segRef: ArtifactRef,
  segmentId: string,
): SegmentationSegmentRecord {
  const found = segPayload.segments.find((s) => s.segmentId === segmentId)
  if (!found) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Segment "${segmentId}" does not exist in segmentation ${segRef.id}@${segRef.revision}.`,
      {
        details: {
          reason: "SEGMENT_NOT_FOUND",
          artifactId: segRef.id,
          revision: segRef.revision,
          segmentId,
          availableSegmentIds: segPayload.segments.map((s) => s.segmentId),
        },
        suggestions: [
          "Inspect the segmentation via segmentation.inspect to list valid segmentIds.",
        ],
      },
    )
  }
  return found
}

function resolveWorkerSegmentInput(
  store: WorkspaceStore,
  segRef: ArtifactRef,
  segPayload: NormalizedSegmentationPayload,
  seg: SegmentationSegmentRecord,
  pinnedAssetIds: string[],
): WorkerBooleanSegmentInput {
  let checkpointPayloadPath: string | null = null
  if (!seg.checkpointIndex.empty) {
    const ckptAsset =
      seg.checkpointAsset ??
      (seg.checkpointAssetId ? store.getAssetMetadata(seg.checkpointAssetId) : null)
    if (!ckptAsset) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Non-empty segment "${seg.segmentId}" in ${segRef.id}@${segRef.revision} is missing its checkpoint asset.`,
        {
          details: {
            artifactId: segRef.id,
            revision: segRef.revision,
            segmentId: seg.segmentId,
          },
        },
      )
    }
    const diskPath = assetDiskPath(store.paths.rootDir, ckptAsset.sha256)
    if (!existsSync(diskPath)) {
      throw new CoreStoreError(
        "CORRUPT_ASSET",
        `Checkpoint asset "${ckptAsset.assetId}" for segment "${seg.segmentId}" is missing from immutable storage.`,
        {
          details: {
            artifactId: segRef.id,
            revision: segRef.revision,
            segmentId: seg.segmentId,
            assetId: ckptAsset.assetId,
          },
        },
      )
    }
    checkpointPayloadPath = diskPath
    pinnedAssetIds.push(ckptAsset.assetId)
  }

  return {
    segmentId: seg.segmentId,
    segmentNumber: seg.segmentNumber,
    label: seg.label,
    segmentationType: segPayload.sourceSeg?.segmentationType ?? "BINARY",
    checkpointAssetId: seg.checkpointAssetId,
    checkpointPayloadPath,
    checkpointManifest: seg.checkpointIndex,
    sourceLogicalMaskSha256: seg.logicalMaskSha256,
  }
}

function resolveExistingDraftWorkerSegments(
  store: WorkspaceStore,
  draftSegRef: ArtifactRef,
  draftPayload: NormalizedSegmentationPayload,
  pinnedAssetIds: string[],
): WorkerBooleanExistingSegmentInput[] {
  return draftPayload.segments.map((seg) => {
    let checkpointPayloadPath: string | null = null
    if (!seg.checkpointIndex.empty) {
      const ckptAsset =
        seg.checkpointAsset ??
        (seg.checkpointAssetId ? store.getAssetMetadata(seg.checkpointAssetId) : null)
      if (!ckptAsset) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Non-empty draft segment "${seg.segmentId}" in ${draftSegRef.id}@${draftSegRef.revision} is missing its checkpoint asset.`,
        )
      }
      const diskPath = assetDiskPath(store.paths.rootDir, ckptAsset.sha256)
      if (!existsSync(diskPath)) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Draft checkpoint asset "${ckptAsset.assetId}" for segment "${seg.segmentId}" is missing from storage.`,
        )
      }
      checkpointPayloadPath = diskPath
      pinnedAssetIds.push(ckptAsset.assetId)
    }
    return {
      segmentId: seg.segmentId,
      segmentNumber: seg.segmentNumber,
      label: seg.label,
      voxelCount: seg.voxelCount,
      bboxIjk: seg.bboxIjk,
      checkpointPayloadPath,
      checkpointManifest: seg.checkpointIndex,
    }
  })
}

function makeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return (cleaned || "segment").slice(0, 40).replace(/-+$/g, "") || "segment"
}

function makeUniqueSegmentId(baseId: string, existingIds: Set<string>): string {
  if (!existingIds.has(baseId)) return baseId
  let suffix = 2
  while (existingIds.has(`${baseId}-${suffix}`)) {
    suffix += 1
  }
  return `${baseId}-${suffix}`
}

function dedupArtifactRefs(refs: readonly ArtifactRef[]): ArtifactRef[] {
  const seen = new Set<string>()
  const out: ArtifactRef[] = []
  for (const ref of refs) {
    const key = `${ref.id}@${ref.revision}`
    if (!seen.has(key)) {
      seen.add(key)
      out.push(ref)
    }
  }
  return out
}

function buildSegmentRecordFromStaged(
  staged: WorkerStagedSegmentResult,
  ckptAsset: AssetRef | null,
): SegmentationSegmentRecord {
  return SegmentationSegmentRecordSchema.parse({
    segmentId: staged.segmentId,
    segmentNumber: staged.segmentNumber,
    label: staged.label,
    voxelCount: staged.voxelCount,
    volumeMm3: staged.volumeMm3,
    volumeMl: staged.volumeMl,
    bboxIjk: staged.bboxIjk,
    nonEmptySlices: staged.nonEmptySlices,
    nonEmptySliceCount: staged.nonEmptySliceCount,
    referencedFrameCount: 0,
    zeroFilledSliceCount: 0,
    sliceDigestsSha256: staged.sliceDigestsSha256,
    logicalMaskSha256: staged.logicalMaskSha256,
    objectDigestSha256: staged.objectDigestSha256,
    checkpointAssetId: ckptAsset?.assetId ?? null,
    checkpointAsset: ckptAsset,
    checkpointIndex: staged.checkpointManifest,
    sourceFrameCount: 0,
    sourceSopReferences: [],
  })
}

function computeCollectionDigests(
  regularGrid: RegularGrid,
  segments: readonly SegmentationSegmentRecord[],
): { contentDigestSha256: string; segmentationLogicalDigestSha256: string } {
  const sorted = [...segments].sort((a, b) => a.segmentId.localeCompare(b.segmentId))
  const contentDigestSha256 = sha256CanonicalJson({
    version: 1,
    grid: regularGrid,
    segments: sorted.map((s) => ({
      segmentId: s.segmentId,
      objectDigestSha256: s.objectDigestSha256,
    })),
  })
  const segmentationLogicalDigestSha256 = sha256CanonicalJson({
    version: 1,
    grid: regularGrid,
    segments: sorted.map((s) => ({
      segmentId: s.segmentId,
      logicalMaskSha256: s.logicalMaskSha256,
    })),
  })
  return { contentDigestSha256, segmentationLogicalDigestSha256 }
}

function validateOpenDraftForWrite(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly draftId: string
  readonly expectedHead: ArtifactRef
  readonly requiredGrid: RegularGrid
  readonly contextLabel: string
}) {
  const draft = params.store.getDraft(params.draftId)
  if (!draft) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Draft "${params.draftId}" does not exist.`,
      { details: { draftId: params.draftId } },
    )
  }
  if (draft.projectId !== params.projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Draft "${params.draftId}" does not belong to project "${params.projectId}".`,
      { details: { draftId: params.draftId, projectId: params.projectId } },
    )
  }
  if (draft.commentGrantId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Draft "${draft.draftId}" is scoped to comment grant "${draft.commentGrantId}"; boolean and component draft-segment writes cannot mutate a grant-scoped draft outside per-voxel ROI enforcement.`,
      {
        details: {
          reason: "COMMENT_GRANT_OPERATION_FORBIDDEN",
          draftId: draft.draftId,
          commentGrantId: draft.commentGrantId,
        },
      },
    )
  }
  if (draft.status !== "open") {
    throw new CoreStoreError(
      "REVISION_CONFLICT",
      `Draft "${draft.draftId}" has status "${draft.status}" and is no longer open for edits.`,
      {
        details: {
          reason: "DRAFT_NOT_OPEN",
          draftId: draft.draftId,
          status: draft.status,
        },
      },
    )
  }
  if (
    draft.artifactId !== params.expectedHead.id ||
    draft.head.revision !== params.expectedHead.revision
  ) {
    throw new CoreStoreError(
      "REVISION_CONFLICT",
      `Draft "${draft.draftId}" head is ${draft.head.id}@${draft.head.revision}, expected ${params.expectedHead.id}@${params.expectedHead.revision}.`,
      {
        details: {
          reason: "STALE_DRAFT_HEAD",
          draftId: draft.draftId,
          artifactId: draft.artifactId,
          expectedRevision: params.expectedHead.revision,
          currentHeadRevision: draft.head.revision,
        },
        suggestions: [
          "Inspect the current draft head via draft.inspect and re-submit against the latest revision, or open a new draft.",
        ],
      },
    )
  }
  const { revision: draftHeadRev, segPayload: draftPayload } =
    loadPinnedSegmentationForProject(
      params.store,
      params.projectId,
      params.expectedHead,
    )
  assertGridsMatchForBoolean(
    params.requiredGrid,
    draftPayload.regularGrid,
    params.contextLabel,
  )
  return { draft, draftHeadRev, draftPayload }
}

function collectPreservedSegmentAssets(
  segments: readonly SegmentationSegmentRecord[],
): Array<{ readonly role: string; readonly asset: AssetRef }> {
  const out: Array<{ readonly role: string; readonly asset: AssetRef }> = []
  for (const seg of segments) {
    if (seg.checkpointAsset) {
      out.push({
        role: `segment-${seg.segmentNumber}-checkpoint`,
        asset: seg.checkpointAsset,
      })
    }
  }
  return out
}

function opSymbol(op: BooleanOperationKind): string {
  if (op === "union") return "union"
  if (op === "intersect") return "intersect"
  return "minus"
}

export function estimateBooleanMemoryBytes(
  operation: BooleanOperationKind,
  grid: RegularGrid,
  leftSeg: SegmentationSegmentRecord,
  rightSeg: SegmentationSegmentRecord,
): number {
  const [nx, ny] = grid.dimensionsXYZ
  const lb = leftSeg.checkpointIndex.bboxXYZ
  const rb = rightSeg.checkpointIndex.bboxXYZ
  let candLx = 0
  let candLy = 0
  let candLz = 0

  if (operation === "union") {
    if (lb && rb) {
      candLx = Math.max(lb[1], rb[1]) - Math.min(lb[0], rb[0])
      candLy = Math.max(lb[3], rb[3]) - Math.min(lb[2], rb[2])
      candLz = Math.max(lb[5], rb[5]) - Math.min(lb[4], rb[4])
    } else if (lb) {
      candLx = lb[1] - lb[0]
      candLy = lb[3] - lb[2]
      candLz = lb[5] - lb[4]
    } else if (rb) {
      candLx = rb[1] - rb[0]
      candLy = rb[3] - rb[2]
      candLz = rb[5] - rb[4]
    }
  } else if (operation === "intersect") {
    if (lb && rb) {
      candLx = Math.max(0, Math.min(lb[1], rb[1]) - Math.max(lb[0], rb[0]))
      candLy = Math.max(0, Math.min(lb[3], rb[3]) - Math.max(lb[2], rb[2]))
      candLz = Math.max(0, Math.min(lb[5], rb[5]) - Math.max(lb[4], rb[4]))
    }
  } else if (lb) {
    candLx = lb[1] - lb[0]
    candLy = lb[3] - lb[2]
    candLz = lb[5] - lb[4]
  }

  return Math.max(4096, candLx * candLy * candLz + 3 * candLx * candLy + nx * ny)
}

export function estimateComponentsMemoryBytes(
  grid: RegularGrid,
  seg: SegmentationSegmentRecord,
  connectivity: ConnectivityRule,
): number {
  const [nx, ny] = grid.dimensionsXYZ
  const bbox = seg.checkpointIndex.bboxXYZ
  if (!bbox || seg.checkpointIndex.empty) {
    return 4096
  }
  const lx = bbox[1] - bbox[0]
  const ly = bbox[3] - bbox[2]
  const lz = bbox[5] - bbox[4]
  const cropVoxels = lx * ly * lz
  const mult = connectivity === "18-edge" ? 10 : 6
  return Math.max(4096, cropVoxels * mult + seg.voxelCount * 32 + nx * ny)
}

// --- Operation Registration ---

function registerSingleBooleanOperation(
  registry: OperationRegistry,
  operation: BooleanOperationKind,
  options?: SpatialBooleanOperationsOptions,
): void {
  const opId = `segmentation.${operation}`
  const descriptionByOp: Record<BooleanOperationKind, string> = {
    union:
      "Computes deterministic binary set union (left U right) on two pinned same-grid BINARY segmentation objects, publishing an immutable derived segmentation or appending a segment into an open draft without mutating sources.",
    intersect:
      "Computes deterministic binary set intersection (left n right) on two pinned same-grid BINARY segmentation objects, publishing an immutable derived segmentation or appending a segment into an open draft without mutating sources.",
    subtract:
      "Computes deterministic ordered binary set difference (left \\ right) on two pinned same-grid BINARY segmentation objects, publishing an immutable derived segmentation or appending a segment into an open draft without mutating sources.",
  }

  registry.register<SegmentationBooleanInput, SegmentationBooleanOutput>({
    id: opId,
    version: "1.0.0",
    description: descriptionByOp[operation],
    inputSchema: SegmentationBooleanInputSchema,
    outputSchema: SegmentationBooleanOutputSchema,
    mode: "job",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) =>
      input.outputMode === "draft-segment"
        ? input.expectedHead?.id
        : input.segmentationArtifactId,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      // D03 Step 1: enforce cross-project ownership & segment authorization BEFORE idempotency!
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as {
        left?: { segmentation?: unknown; segmentId?: unknown }
        right?: { segmentation?: unknown; segmentId?: unknown }
        segmentationArtifactId?: unknown
        draftId?: unknown
        expectedHead?: unknown
        outputMode?: unknown
        outputSegmentId?: unknown
      }

      assertSegRefProjectOwnedInAuthHook({
        store,
        projectId,
        rawRef: body.left?.segmentation,
        label: "Left segmentation",
      })
      assertSegRefProjectOwnedInAuthHook({
        store,
        projectId,
        rawRef: body.right?.segmentation,
        label: "Right segmentation",
      })
      assertSegRefProjectOwnedInAuthHook({
        store,
        projectId,
        rawRef: body.expectedHead,
        label: "Expected head segmentation",
      })
      assertArtifactIdProjectOwnedInAuthHook({
        store,
        projectId,
        rawArtifactId: body.segmentationArtifactId,
        label: "Target segmentation artifact",
      })
      assertDraftIdProjectOwnedInAuthHook({
        store,
        projectId,
        rawDraftId: body.draftId,
      })

      assertPrincipalSegmentsAllowed(principal, [
        typeof body.left?.segmentId === "string" ? body.left.segmentId : undefined,
        typeof body.right?.segmentId === "string" ? body.right.segmentId : undefined,
        typeof body.outputSegmentId === "string" ? body.outputSegmentId : undefined,
      ])
    },
    validateBeforeEnqueue: (input, ctx) => {
      inspectRawSegmentationPayloadGuards(
        ctx.store,
        ctx.projectId,
        input.left.segmentation,
        opId,
      )
      inspectRawSegmentationPayloadGuards(
        ctx.store,
        ctx.projectId,
        input.right.segmentation,
        opId,
      )
      const { segPayload: leftPayload } = loadPinnedSegmentationForProject(
        ctx.store,
        ctx.projectId,
        input.left.segmentation,
      )
      const { segPayload: rightPayload } = loadPinnedSegmentationForProject(
        ctx.store,
        ctx.projectId,
        input.right.segmentation,
      )
      findSegmentOrThrow(leftPayload, input.left.segmentation, input.left.segmentId)
      findSegmentOrThrow(
        rightPayload,
        input.right.segmentation,
        input.right.segmentId,
      )
      assertGridsMatchForBoolean(
        leftPayload.regularGrid,
        rightPayload.regularGrid,
        `${opId} operands`,
      )

      if (input.outputMode === "draft-segment") {
        validateOpenDraftForWrite({
          store: ctx.store,
          projectId: ctx.projectId,
          draftId: input.draftId!,
          expectedHead: input.expectedHead!,
          requiredGrid: leftPayload.regularGrid,
          contextLabel: `${opId} target draft`,
        })
      }
    },
    async execute(input, ctx) {
      if (!options?.spatialBooleanWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          `Spatial boolean worker adapter is not configured for ${opId}.`,
          { retryable: true },
        )
      }
      if (!ctx.stagingDir || !ctx.projectId) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          `Missing job staging directory or projectId for ${opId}.`,
        )
      }

      const projectId = ctx.projectId
      inspectRawSegmentationPayloadGuards(
        ctx.store,
        projectId,
        input.left.segmentation,
        opId,
      )
      inspectRawSegmentationPayloadGuards(
        ctx.store,
        projectId,
        input.right.segmentation,
        opId,
      )

      const { revision: leftRev, segPayload: leftPayload } =
        loadPinnedSegmentationForProject(
          ctx.store,
          projectId,
          input.left.segmentation,
        )
      const { revision: rightRev, segPayload: rightPayload } =
        loadPinnedSegmentationForProject(
          ctx.store,
          projectId,
          input.right.segmentation,
        )

      const leftSeg = findSegmentOrThrow(
        leftPayload,
        input.left.segmentation,
        input.left.segmentId,
      )
      const rightSeg = findSegmentOrThrow(
        rightPayload,
        input.right.segmentation,
        input.right.segmentId,
      )
      assertGridsMatchForBoolean(
        leftPayload.regularGrid,
        rightPayload.regularGrid,
        `${opId} operands`,
      )

      const pinnedAssetIds: string[] = []
      const leftWorkerSeg = resolveWorkerSegmentInput(
        ctx.store,
        input.left.segmentation,
        leftPayload,
        leftSeg,
        pinnedAssetIds,
      )
      const rightWorkerSeg = resolveWorkerSegmentInput(
        ctx.store,
        input.right.segmentation,
        rightPayload,
        rightSeg,
        pinnedAssetIds,
      )

      let draftInfo: ReturnType<typeof validateOpenDraftForWrite> | null = null
      let existingDraftWorkerSegs: WorkerBooleanExistingSegmentInput[] | undefined
      let outputSegmentNumber = 1
      let outputSegmentId: string
      const outputSegmentLabel =
        input.outputSegmentLabel?.trim() ||
        `${leftSeg.label} ${opSymbol(operation)} ${rightSeg.label}`

      if (input.outputMode === "draft-segment") {
        draftInfo = validateOpenDraftForWrite({
          store: ctx.store,
          projectId,
          draftId: input.draftId!,
          expectedHead: input.expectedHead!,
          requiredGrid: leftPayload.regularGrid,
          contextLabel: `${opId} target draft`,
        })
        const existingIds = new Set(
          draftInfo.draftPayload.segments.map((s) => s.segmentId),
        )
        const existingMatch = input.outputSegmentId
          ? draftInfo.draftPayload.segments.find(
              (s) => s.segmentId === input.outputSegmentId,
            )
          : undefined
        if (existingMatch) {
          outputSegmentId = existingMatch.segmentId
          outputSegmentNumber = existingMatch.segmentNumber
        } else {
          const maxNum = draftInfo.draftPayload.segments.reduce(
            (acc, s) => Math.max(acc, s.segmentNumber),
            0,
          )
          outputSegmentNumber = maxNum + 1
          const baseSlug = `seg-${outputSegmentNumber}-${makeSlug(outputSegmentLabel)}`
          outputSegmentId =
            input.outputSegmentId?.trim() ||
            makeUniqueSegmentId(baseSlug, existingIds)
        }
        existingDraftWorkerSegs = resolveExistingDraftWorkerSegments(
          ctx.store,
          input.expectedHead!,
          draftInfo.draftPayload,
          pinnedAssetIds,
        )
      } else {
        outputSegmentId =
          input.outputSegmentId?.trim() ||
          `seg-1-${makeSlug(outputSegmentLabel)}`
      }

      if (ctx.jobId && pinnedAssetIds.length > 0) {
        ctx.store.pinJobAssets(ctx.jobId, pinnedAssetIds)
      }

      // Pre-allocation resource budget guard (plan §8.3)
      const resolvedBudget = resolveCoreResourceBudget(options?.resourceBudget)
      const estimatedBytes = estimateBooleanMemoryBytes(
        operation,
        leftPayload.regularGrid,
        leftSeg,
        rightSeg,
      )
      const budgetPlan = evaluateHeavyMemoryBudget({
        estimatedBytes,
        budget: resolvedBudget,
        contextLabel: `${opId} (${leftSeg.segmentId}, ${rightSeg.segmentId})`,
        details: {
          operation,
          leftVoxelCount: leftSeg.voxelCount,
          rightVoxelCount: rightSeg.voxelCount,
        },
        suggestions: [
          "Increase worker memory budget (maxWorkerBytes) or reduce reservedInteractiveBytes.",
          "Operate on smaller regions or crop masks before running heavy boolean set operations.",
        ],
      })

      const workerResult =
        await options.spatialBooleanWorkerAdapter.executeSegmentationBoolean(
          {
            operation,
            leftGrid: leftPayload.regularGrid,
            rightGrid: rightPayload.regularGrid,
            leftSegment: leftWorkerSeg,
            rightSegment: rightWorkerSeg,
            outputSegmentId,
            outputSegmentNumber,
            outputSegmentLabel,
            ...(existingDraftWorkerSegs
              ? { existingDraftSegments: existingDraftWorkerSegs }
              : {}),
            outputDir: ctx.stagingDir,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            allowedOutputRoot: ctx.stagingDir,
            limits: {
              maxMemoryBytes: resolvedBudget.maxWorkerBytes,
              reservedInteractiveBytes: resolvedBudget.reservedInteractiveBytes,
              chunkBatchSize: budgetPlan.effectiveBatchSize,
            },
          },
          {
            signal: ctx.signal,
            onProgress: (msg) => {
              ctx.reportProgress({
                percent: msg.progress,
                phase: msg.phase,
                ...(msg.message ? { message: msg.message } : {}),
              })
            },
          },
        )

      if (!workerResult.ok) {
        throw new CoreStoreError(
          workerResult.error.code,
          workerResult.error.message,
          {
            retryable: workerResult.error.retryable,
            details: workerResult.error.details,
            suggestions: workerResult.error.suggestions,
          },
        )
      }

      const computed = workerResult.result
      const resSeg = computed.resultSegment
      const files: StagedCasFileInput[] = []
      const assetKeys: string[] = []
      if (
        resSeg.stagedCheckpointFileName &&
        resSeg.stagedCheckpointSha256 &&
        resSeg.stagedCheckpointByteLength > 0
      ) {
        files.push({
          key: "result-checkpoint",
          sourcePath: resolve(ctx.stagingDir, resSeg.stagedCheckpointFileName),
          expectedSha256: resSeg.stagedCheckpointSha256,
          expectedByteLength: resSeg.stagedCheckpointByteLength,
          mediaType: "application/octet-stream",
          role: `segment-${resSeg.segmentNumber}-checkpoint`,
          moveSource: true,
        })
        assetKeys.push("result-checkpoint")
      }

      const leftSummary = {
        segmentation: input.left.segmentation,
        segmentId: leftSeg.segmentId,
        segmentNumber: leftSeg.segmentNumber,
        label: leftSeg.label,
        voxelCount: computed.leftVoxelCount,
        logicalMaskSha256: leftSeg.logicalMaskSha256,
        contentSha256: leftRev.contentSha256,
      }
      const rightSummary = {
        segmentation: input.right.segmentation,
        segmentId: rightSeg.segmentId,
        segmentNumber: rightSeg.segmentNumber,
        label: rightSeg.label,
        voxelCount: computed.rightVoxelCount,
        logicalMaskSha256: rightSeg.logicalMaskSha256,
        contentSha256: rightRev.contentSha256,
      }

      const isDraftMode = input.outputMode === "draft-segment" && draftInfo !== null
      const sourceRefs = dedupArtifactRefs([
        ...(isDraftMode && input.expectedHead ? [input.expectedHead] : []),
        input.left.segmentation,
        input.right.segmentation,
      ])

      const liveApprovedHead = isDraftMode
        ? ctx.store.getApprovedHead(draftInfo!.draft.artifactId)
        : null

      const unchangedDraftSegments = isDraftMode
        ? draftInfo!.draftPayload.segments.filter(
            (s) => s.segmentId !== resSeg.segmentId,
          )
        : []
      const preservedOverlaps: SegmentationOverlapEntry[] = isDraftMode
        ? draftInfo!.draftPayload.overlapSummary.filter(
            (ov) =>
              ov.segmentIds[0] !== resSeg.segmentId &&
              ov.segmentIds[1] !== resSeg.segmentId,
          )
        : []

      const artifactName = isDraftMode
        ? draftInfo!.draftHeadRev.name
        : input.name?.trim() || `${opId}: ${outputSegmentLabel}`

      const draftAdvance: StagedDraftAdvanceSpec | undefined = isDraftMode
        ? {
            draftId: draftInfo!.draft.draftId,
            expectedHead: input.expectedHead!,
            artifactKey: "segmentation",
          }
        : undefined

      const artifactEntry: StagedMultiArtifactEntry = {
        key: "segmentation",
        artifactId: isDraftMode
          ? draftInfo!.draft.artifactId
          : input.segmentationArtifactId,
        kind: "segmentation",
        name: artifactName,
        spatial: leftPayload.regularGrid.spatial,
        ...(isDraftMode
          ? { parentRevisionOverride: input.expectedHead!.revision }
          : {}),
        externalSources: sourceRefs,
        assetKeys,
        ...(isDraftMode
          ? {
              existingAssets: collectPreservedSegmentAssets(
                unchangedDraftSegments,
              ),
            }
          : {}),
        buildPayload: ({ assetsByKey }) => {
          const ckptAsset = assetsByKey["result-checkpoint"] ?? null
          const newRecord = buildSegmentRecordFromStaged(resSeg, ckptAsset)
          const allSegments = [...unchangedDraftSegments, newRecord].sort(
            (a, b) => a.segmentNumber - b.segmentNumber,
          )
          const allOverlaps = [
            ...preservedOverlaps,
            ...computed.newSegmentOverlaps,
          ]
          const digests = computeCollectionDigests(
            leftPayload.regularGrid,
            allSegments,
          )
          return SegmentationPayloadSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            kind: "segmentation",
            targetVolume: isDraftMode
              ? draftInfo!.draftPayload.targetVolume
              : leftPayload.targetVolume,
            grid: leftPayload.regularGrid,
            regularGrid: leftPayload.regularGrid,
            overlapPolicy: "allow-overlap",
            approvedHead: liveApprovedHead,
            referenceStatus: "unapproved-reference",
            sourceSeg: isDraftMode ? draftInfo!.draftPayload.sourceSeg : null,
            segmentCount: allSegments.length,
            segments: allSegments,
            overlapSummary: allOverlaps,
            contentDigestSha256: digests.contentDigestSha256,
            segmentationLogicalDigestSha256:
              digests.segmentationLogicalDigestSha256,
            derivation: {
              operationId: opId,
              operation,
              outputMode: input.outputMode,
              operandOrder: ["left", "right"],
              left: leftSummary,
              right: rightSummary,
              algorithmId: SEGMENTATION_BOOLEAN_ALGORITHM_ID,
              algorithmVersion: SEGMENTATION_BOOLEAN_ALGORITHM_VERSION,
              computedAt: computed.computedAt,
            },
          })
        },
      }

      return {
        kind: "staged-artifacts",
        files,
        artifacts: [artifactEntry],
        primaryArtifactKey: "segmentation",
        expectedRevisionArtifactKey: "segmentation",
        draftAdvance,
        faults: options.getFaultHooks?.(),
        buildOutput: ({ refsByKey, assetsByKey, draft }) => {
          const ckptAsset = assetsByKey["result-checkpoint"] ?? null
          const outRecord = buildSegmentRecordFromStaged(resSeg, ckptAsset)
          return SegmentationBooleanOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            operation,
            outputMode: input.outputMode,
            segmentation: refsByKey.segmentation,
            approvedHead: liveApprovedHead,
            draft: draft ?? null,
            left: leftSummary,
            right: rightSummary,
            operandOrder: ["left", "right"],
            sources: sourceRefs,
            outputSegment: outRecord,
            leftVoxelCount: computed.leftVoxelCount,
            rightVoxelCount: computed.rightVoxelCount,
            resultVoxelCount: resSeg.voxelCount,
            resultVolumeMm3: resSeg.volumeMm3,
            resultVolumeMl: resSeg.volumeMl,
            resultBboxIjk: resSeg.bboxIjk,
            resultLogicalMaskSha256: resSeg.logicalMaskSha256,
            isEmpty: resSeg.voxelCount === 0,
            grid: leftPayload.regularGrid,
            algorithmId: computed.algorithmId,
            algorithmVersion: computed.algorithmVersion,
            displayStateIgnored: true,
            computedAt: computed.computedAt,
          })
        },
      }
    },
  })
}

export function registerBuiltinSpatialBooleanOperations(
  registry: OperationRegistry,
  options?: SpatialBooleanOperationsOptions,
): OperationRegistry {
  registerSingleBooleanOperation(registry, "union", options)
  registerSingleBooleanOperation(registry, "intersect", options)
  registerSingleBooleanOperation(registry, "subtract", options)

  // --- segmentation.components ---
  registry.register<SegmentationComponentsInput, SegmentationComponentsOutput>({
    id: "segmentation.components",
    version: "1.0.0",
    description:
      "Labels 3D connected components of a pinned BINARY segmentation object with explicit 6-face, 18-edge, or 26-corner connectivity, returning voxel counts, physical volumes (mm^3, mL), bboxIjk, centroids, guaranteed-interior clickable LPS anchors, and optional promotion of a selected component rank into an editable draft.",
    inputSchema: SegmentationComponentsInputSchema,
    outputSchema: SegmentationComponentsOutputSchema,
    mode: "job",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => input.measurementArtifactId,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      // D03 Step 1: enforce cross-project ownership & segment authorization BEFORE idempotency!
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as {
        segmentation?: unknown
        segmentId?: unknown
        measurementArtifactId?: unknown
        componentArtifactId?: unknown
        componentSegmentId?: unknown
        draftId?: unknown
        expectedHead?: unknown
      }

      assertSegRefProjectOwnedInAuthHook({
        store,
        projectId,
        rawRef: body.segmentation,
        label: "Source segmentation",
      })
      assertSegRefProjectOwnedInAuthHook({
        store,
        projectId,
        rawRef: body.expectedHead,
        label: "Expected head segmentation",
      })
      assertArtifactIdProjectOwnedInAuthHook({
        store,
        projectId,
        rawArtifactId: body.measurementArtifactId,
        label: "Measurement artifact",
      })
      assertArtifactIdProjectOwnedInAuthHook({
        store,
        projectId,
        rawArtifactId: body.componentArtifactId,
        label: "Component segmentation artifact",
      })
      assertDraftIdProjectOwnedInAuthHook({
        store,
        projectId,
        rawDraftId: body.draftId,
      })

      assertPrincipalSegmentsAllowed(principal, [
        typeof body.segmentId === "string" ? body.segmentId : undefined,
        typeof body.componentSegmentId === "string"
          ? body.componentSegmentId
          : undefined,
      ])
    },
    validateBeforeEnqueue: (input, ctx) => {
      inspectRawSegmentationPayloadGuards(
        ctx.store,
        ctx.projectId,
        input.segmentation,
        "segmentation.components",
      )
      const { segPayload } = loadPinnedSegmentationForProject(
        ctx.store,
        ctx.projectId,
        input.segmentation,
      )
      findSegmentOrThrow(segPayload, input.segmentation, input.segmentId)

      if (input.createDraftFromComponentRank !== undefined) {
        if (input.draftId !== undefined) {
          const existingDraft = ctx.store.getDraft(input.draftId)
          if (existingDraft) {
            if (!input.expectedHead) {
              throw new CoreStoreError(
                "REVISION_CONFLICT",
                `Draft "${input.draftId}" already exists; provide expectedHead to append the component into an open draft or choose a new draftId.`,
                {
                  details: {
                    reason: "DRAFT_ALREADY_EXISTS",
                    draftId: input.draftId,
                  },
                },
              )
            }
            validateOpenDraftForWrite({
              store: ctx.store,
              projectId: ctx.projectId,
              draftId: input.draftId,
              expectedHead: input.expectedHead,
              requiredGrid: segPayload.regularGrid,
              contextLabel: "segmentation.components target draft",
            })
          } else if (input.expectedHead !== undefined) {
            // New draft creation with explicit expectedHead check against source segmentation
            if (
              input.expectedHead.id !== input.segmentation.id ||
              input.expectedHead.revision !== input.segmentation.revision
            ) {
              throw new CoreStoreError(
                "REVISION_CONFLICT",
                `Expected head ${input.expectedHead.id}@${input.expectedHead.revision} does not match source segmentation ${input.segmentation.id}@${input.segmentation.revision}.`,
                {
                  details: {
                    reason: "STALE_DRAFT_HEAD",
                    expectedHead: input.expectedHead,
                    actualHead: input.segmentation,
                  },
                },
              )
            }
          }
        } else if (input.expectedHead !== undefined) {
          if (
            input.expectedHead.id !== input.segmentation.id ||
            input.expectedHead.revision !== input.segmentation.revision
          ) {
            throw new CoreStoreError(
              "REVISION_CONFLICT",
              `Expected head ${input.expectedHead.id}@${input.expectedHead.revision} does not match source segmentation ${input.segmentation.id}@${input.segmentation.revision}.`,
              {
                details: {
                  reason: "STALE_DRAFT_HEAD",
                  expectedHead: input.expectedHead,
                  actualHead: input.segmentation,
                },
              },
            )
          }
        }
      }
    },
    async execute(input, ctx) {
      if (!options?.spatialBooleanWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial boolean worker adapter is not configured for segmentation.components.",
          { retryable: true },
        )
      }
      if (!ctx.stagingDir || !ctx.projectId) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Missing job staging directory or projectId for segmentation.components.",
        )
      }

      const projectId = ctx.projectId
      inspectRawSegmentationPayloadGuards(
        ctx.store,
        projectId,
        input.segmentation,
        "segmentation.components",
      )
      const { revision: segRevision, segPayload } =
        loadPinnedSegmentationForProject(
          ctx.store,
          projectId,
          input.segmentation,
        )
      const targetSeg = findSegmentOrThrow(
        segPayload,
        input.segmentation,
        input.segmentId,
      )

      const pinnedAssetIds: string[] = []
      const workerSeg = resolveWorkerSegmentInput(
        ctx.store,
        input.segmentation,
        segPayload,
        targetSeg,
        pinnedAssetIds,
      )

      // Determine whether promoting a component into an existing open draft OR creating a brand-new draft
      let existingDraftInfo: ReturnType<typeof validateOpenDraftForWrite> | null =
        null
      let existingDraftWorkerSegs: WorkerBooleanExistingSegmentInput[] | undefined
      let extractSegmentId: string | undefined
      let extractSegmentNumber: number | undefined
      let extractSegmentLabel: string | undefined

      if (input.createDraftFromComponentRank !== undefined) {
        const rank = input.createDraftFromComponentRank
        const compTag =
          rank < 1000 ? `comp-${String(rank).padStart(3, "0")}` : `comp-${rank}`
        extractSegmentLabel =
          input.componentSegmentLabel?.trim() || `${targetSeg.label} ${compTag}`

        if (input.draftId !== undefined && ctx.store.getDraft(input.draftId)) {
          if (!input.expectedHead) {
            throw new CoreStoreError(
              "REVISION_CONFLICT",
              `Draft "${input.draftId}" already exists; provide expectedHead to append the component into an open draft.`,
              { details: { reason: "DRAFT_ALREADY_EXISTS", draftId: input.draftId } },
            )
          }
          existingDraftInfo = validateOpenDraftForWrite({
            store: ctx.store,
            projectId,
            draftId: input.draftId,
            expectedHead: input.expectedHead,
            requiredGrid: segPayload.regularGrid,
            contextLabel: "segmentation.components target draft",
          })
          const existingIds = new Set(
            existingDraftInfo.draftPayload.segments.map((s) => s.segmentId),
          )
          const existingMatch = input.componentSegmentId
            ? existingDraftInfo.draftPayload.segments.find(
                (s) => s.segmentId === input.componentSegmentId,
              )
            : undefined
          if (existingMatch) {
            extractSegmentId = existingMatch.segmentId
            extractSegmentNumber = existingMatch.segmentNumber
          } else {
            const maxNum = existingDraftInfo.draftPayload.segments.reduce(
              (acc, s) => Math.max(acc, s.segmentNumber),
              0,
            )
            extractSegmentNumber = maxNum + 1
            extractSegmentId =
              input.componentSegmentId?.trim() ||
              makeUniqueSegmentId(
                `seg-${extractSegmentNumber}-${makeSlug(extractSegmentLabel)}`,
                existingIds,
              )
          }
          existingDraftWorkerSegs = resolveExistingDraftWorkerSegments(
            ctx.store,
            input.expectedHead,
            existingDraftInfo.draftPayload,
            pinnedAssetIds,
          )
        } else {
          if (
            input.expectedHead !== undefined &&
            (input.expectedHead.id !== input.segmentation.id ||
              input.expectedHead.revision !== input.segmentation.revision)
          ) {
            throw new CoreStoreError(
              "REVISION_CONFLICT",
              `Expected head ${input.expectedHead.id}@${input.expectedHead.revision} does not match source segmentation ${input.segmentation.id}@${input.segmentation.revision}.`,
              {
                details: {
                  reason: "STALE_DRAFT_HEAD",
                  expectedHead: input.expectedHead,
                  actualHead: input.segmentation,
                },
              },
            )
          }
          extractSegmentNumber = 1
          extractSegmentId =
            input.componentSegmentId?.trim() ||
            `seg-1-${makeSlug(extractSegmentLabel)}`
        }
      }

      if (ctx.jobId && pinnedAssetIds.length > 0) {
        ctx.store.pinJobAssets(ctx.jobId, pinnedAssetIds)
      }

      // Pre-allocation resource budget guard (plan §8.3)
      const resolvedBudget = resolveCoreResourceBudget(options?.resourceBudget)
      const estimatedBytes = estimateComponentsMemoryBytes(
        segPayload.regularGrid,
        targetSeg,
        input.connectivity,
      )
      const budgetPlan = evaluateHeavyMemoryBudget({
        estimatedBytes,
        budget: resolvedBudget,
        contextLabel: `segmentation.components (${targetSeg.segmentId}, ${input.connectivity})`,
        details: {
          connectivity: input.connectivity,
          voxelCount: targetSeg.voxelCount,
        },
        suggestions: [
          "Increase worker memory budget (maxWorkerBytes) or reduce reservedInteractiveBytes.",
          "Use 6-face connectivity or crop the target mask before labeling connected components.",
        ],
      })

      const workerResult =
        await options.spatialBooleanWorkerAdapter.executeSegmentationComponents(
          {
            sourceSegmentation: input.segmentation,
            grid: segPayload.regularGrid,
            segment: workerSeg,
            connectivity: input.connectivity,
            minVoxels: input.minVoxels,
            ...(input.createDraftFromComponentRank !== undefined
              ? {
                  extractComponentRank: input.createDraftFromComponentRank,
                  extractSegmentId,
                  extractSegmentNumber,
                  extractSegmentLabel,
                }
              : {}),
            ...(existingDraftWorkerSegs
              ? { existingDraftSegments: existingDraftWorkerSegs }
              : {}),
            outputDir: ctx.stagingDir,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            allowedOutputRoot: ctx.stagingDir,
            limits: {
              maxMemoryBytes: resolvedBudget.maxWorkerBytes,
              reservedInteractiveBytes: resolvedBudget.reservedInteractiveBytes,
              chunkBatchSize: budgetPlan.effectiveBatchSize,
            },
          },
          {
            signal: ctx.signal,
            onProgress: (msg) => {
              ctx.reportProgress({
                percent: msg.progress,
                phase: msg.phase,
                ...(msg.message ? { message: msg.message } : {}),
              })
            },
          },
        )

      if (!workerResult.ok) {
        throw new CoreStoreError(
          workerResult.error.code,
          workerResult.error.message,
          {
            retryable: workerResult.error.retryable,
            details: workerResult.error.details,
            suggestions: workerResult.error.suggestions,
          },
        )
      }

      const computed = workerResult.result
      const files: StagedCasFileInput[] = [
        {
          key: "components-report",
          sourcePath: resolve(ctx.stagingDir, computed.stagedReportFileName),
          expectedSha256: computed.stagedReportSha256,
          expectedByteLength: computed.stagedReportByteLength,
          mediaType: "application/json",
          role: "components-report",
          moveSource: true,
        },
      ]

      const artifacts: StagedMultiArtifactEntry[] = [
        {
          key: "measurement",
          artifactId: input.measurementArtifactId,
          kind: "measurement",
          name:
            input.name?.trim() ||
            `Connected Components (${targetSeg.label}, ${input.connectivity})`,
          spatial: segPayload.regularGrid.spatial,
          externalSources: [input.segmentation],
          assetKeys: ["components-report"],
          buildPayload: () =>
            ComponentsMeasurementPayloadSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              kind: "measurement",
              measurementKind: "segmentation.components",
              sourceSegmentation: input.segmentation,
              sourceSegmentationContentSha256: segRevision.contentSha256,
              sourceSegmentId: targetSeg.segmentId,
              sourceSegmentNumber: targetSeg.segmentNumber,
              sourceSegmentLabel: targetSeg.label,
              sourceLogicalMaskSha256: targetSeg.logicalMaskSha256,
              grid: segPayload.regularGrid,
              connectivity: computed.connectivity,
              connectivityDescription:
                computed.connectivityDescription ||
                CONNECTIVITY_RULE_DESCRIPTIONS[computed.connectivity],
              minVoxels: computed.minVoxels,
              algorithmId: SEGMENTATION_COMPONENTS_ALGORITHM_ID,
              algorithmVersion: SEGMENTATION_COMPONENTS_ALGORITHM_VERSION,
              affineDeterminant: computed.affineDeterminant,
              voxelVolumeMm3: computed.voxelVolumeMm3,
              totalSourceVoxels: computed.totalSourceVoxels,
              totalSourceVolumeMm3: computed.totalSourceVolumeMm3,
              totalSourceVolumeMl: computed.totalSourceVolumeMl,
              totalComponentCount: computed.totalComponentCount,
              filteredComponentCount: computed.filteredComponentCount,
              excludedComponentCount: computed.excludedComponentCount,
              components: computed.components,
              computedAt: computed.computedAt,
            }),
        },
      ]

      let draftAdvance: StagedDraftAdvanceSpec | undefined
      let draftCreate: StagedDraftCreateSpec | undefined

      if (computed.extractedSegment) {
        const ext = computed.extractedSegment
        const extAssetKeys: string[] = []
        if (
          ext.stagedCheckpointFileName &&
          ext.stagedCheckpointSha256 &&
          ext.stagedCheckpointByteLength > 0
        ) {
          files.push({
            key: "component-checkpoint",
            sourcePath: resolve(ctx.stagingDir, ext.stagedCheckpointFileName),
            expectedSha256: ext.stagedCheckpointSha256,
            expectedByteLength: ext.stagedCheckpointByteLength,
            mediaType: "application/octet-stream",
            role: `segment-${ext.segmentNumber}-checkpoint`,
            moveSource: true,
          })
          extAssetKeys.push("component-checkpoint")
        }

        if (existingDraftInfo) {
          const unchanged = existingDraftInfo.draftPayload.segments.filter(
            (s) => s.segmentId !== ext.segmentId,
          )
          const preservedOverlaps =
            existingDraftInfo.draftPayload.overlapSummary.filter(
              (ov) =>
                ov.segmentIds[0] !== ext.segmentId &&
                ov.segmentIds[1] !== ext.segmentId,
            )
          const liveApproved = ctx.store.getApprovedHead(
            existingDraftInfo.draft.artifactId,
          )
          const extSources = dedupArtifactRefs([
            input.expectedHead!,
            input.segmentation,
          ])
          draftAdvance = {
            draftId: existingDraftInfo.draft.draftId,
            expectedHead: input.expectedHead!,
            artifactKey: "component-segmentation",
          }
          artifacts.push({
            key: "component-segmentation",
            artifactId: existingDraftInfo.draft.artifactId,
            kind: "segmentation",
            name: existingDraftInfo.draftHeadRev.name,
            spatial: segPayload.regularGrid.spatial,
            parentRevisionOverride: input.expectedHead!.revision,
            externalSources: extSources,
            assetKeys: extAssetKeys,
            existingAssets: collectPreservedSegmentAssets(unchanged),
            buildPayload: ({ assetsByKey }) => {
              const ckptAsset = assetsByKey["component-checkpoint"] ?? null
              const newRecord = buildSegmentRecordFromStaged(ext, ckptAsset)
              const allSegments = [...unchanged, newRecord].sort(
                (a, b) => a.segmentNumber - b.segmentNumber,
              )
              const allOverlaps = [
                ...preservedOverlaps,
                ...computed.extractedSegmentOverlaps,
              ]
              const digests = computeCollectionDigests(
                segPayload.regularGrid,
                allSegments,
              )
              return SegmentationPayloadSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                kind: "segmentation",
                targetVolume: existingDraftInfo!.draftPayload.targetVolume,
                grid: segPayload.regularGrid,
                regularGrid: segPayload.regularGrid,
                overlapPolicy: "allow-overlap",
                approvedHead: liveApproved,
                referenceStatus: "unapproved-reference",
                sourceSeg: existingDraftInfo!.draftPayload.sourceSeg,
                segmentCount: allSegments.length,
                segments: allSegments,
                overlapSummary: allOverlaps,
                contentDigestSha256: digests.contentDigestSha256,
                segmentationLogicalDigestSha256:
                  digests.segmentationLogicalDigestSha256,
                derivation: {
                  operationId: "segmentation.components",
                  sourceSegmentation: input.segmentation,
                  sourceSegmentId: targetSeg.segmentId,
                  connectivity: computed.connectivity,
                  extractedComponentRank: computed.extractedComponentRank,
                  extractedComponentId: computed.extractedComponentId,
                  computedAt: computed.computedAt,
                },
              })
            },
          })
        } else {
          draftCreate = {
            artifactKey: "component-segmentation",
            ...(input.draftId ? { draftId: input.draftId } : {}),
          }
          artifacts.push({
            key: "component-segmentation",
            artifactId: input.componentArtifactId,
            kind: "segmentation",
            name: `Component ${computed.extractedComponentId ?? ""} (${targetSeg.label})`.trim(),
            spatial: segPayload.regularGrid.spatial,
            externalSources: [input.segmentation],
            assetKeys: extAssetKeys,
            buildPayload: ({ assetsByKey }) => {
              const ckptAsset = assetsByKey["component-checkpoint"] ?? null
              const newRecord = buildSegmentRecordFromStaged(ext, ckptAsset)
              const digests = computeCollectionDigests(segPayload.regularGrid, [
                newRecord,
              ])
              return SegmentationPayloadSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                kind: "segmentation",
                targetVolume: segPayload.targetVolume,
                grid: segPayload.regularGrid,
                regularGrid: segPayload.regularGrid,
                overlapPolicy: "allow-overlap",
                approvedHead: null,
                referenceStatus: "unapproved-reference",
                sourceSeg: null,
                segmentCount: 1,
                segments: [newRecord],
                overlapSummary: [],
                contentDigestSha256: digests.contentDigestSha256,
                segmentationLogicalDigestSha256:
                  digests.segmentationLogicalDigestSha256,
                derivation: {
                  operationId: "segmentation.components",
                  sourceSegmentation: input.segmentation,
                  sourceSegmentId: targetSeg.segmentId,
                  connectivity: computed.connectivity,
                  extractedComponentRank: computed.extractedComponentRank,
                  extractedComponentId: computed.extractedComponentId,
                  computedAt: computed.computedAt,
                },
              })
            },
          })
        }
      }

      return {
        kind: "staged-artifacts",
        files,
        artifacts,
        primaryArtifactKey: "measurement",
        expectedRevisionArtifactKey: "measurement",
        draftAdvance,
        draftCreate,
        faults: options.getFaultHooks?.(),
        buildOutput: ({ refsByKey, assetsByKey, draft }) =>
          SegmentationComponentsOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            measurement: refsByKey.measurement,
            measurementAsset: assetsByKey["components-report"],
            sourceSegmentation: input.segmentation,
            sourceSegmentationContentSha256: segRevision.contentSha256,
            sourceSegmentId: targetSeg.segmentId,
            sourceSegmentNumber: targetSeg.segmentNumber,
            sourceSegmentLabel: targetSeg.label,
            sourceLogicalMaskSha256: targetSeg.logicalMaskSha256,
            grid: segPayload.regularGrid,
            connectivity: computed.connectivity,
            connectivityDescription: computed.connectivityDescription,
            minVoxels: computed.minVoxels,
            algorithmId: computed.algorithmId,
            algorithmVersion: computed.algorithmVersion,
            affineDeterminant: computed.affineDeterminant,
            voxelVolumeMm3: computed.voxelVolumeMm3,
            totalSourceVoxels: computed.totalSourceVoxels,
            totalSourceVolumeMm3: computed.totalSourceVolumeMm3,
            totalSourceVolumeMl: computed.totalSourceVolumeMl,
            totalComponentCount: computed.totalComponentCount,
            filteredComponentCount: computed.filteredComponentCount,
            excludedComponentCount: computed.excludedComponentCount,
            components: computed.components,
            extractedComponentRank: computed.extractedComponentRank,
            extractedComponentId: computed.extractedComponentId,
            componentSegmentation: refsByKey["component-segmentation"] ?? null,
            draft: draft ?? null,
            displayStateIgnored: true,
            computedAt: computed.computedAt,
          }),
      }
    },
  })

  return registry
}
