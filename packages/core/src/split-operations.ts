import { existsSync } from "node:fs"
import { resolve } from "node:path"
import {
  type ApiError,
  type ArtifactRef,
  type AssetRef,
  type AuthPrincipal,
  PLANE_NORMAL_ZERO_EPSILON,
  PLANE_UNIT_NORMAL_TOLERANCE,
  type RegularGrid,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
  SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
  SafeIdSchema,
  type SegmentationOverlapEntry,
  SegmentationPayloadSchema,
  type SegmentationSegmentRecord,
  SegmentationSegmentRecordSchema,
  type SpatialSplitByPlaneInput,
  SpatialSplitByPlaneInputSchema,
  type SpatialSplitByPlaneOutput,
  SpatialSplitByPlaneOutputSchema,
  SplitByPlaneMeasurementPayloadSchema,
  SplitHalfOutputRefSchema,
  SplitHalfSummarySchema,
  type WorkerBooleanExistingSegmentInput,
  type WorkerBooleanSegmentInput,
  type WorkerProgressMessage,
  type WorkerResourceLimits,
  type WorkerSpatialSplitByPlaneData,
  type WorkerStagedSegmentResult,
} from "@medical-spatial/contracts"
import { assertGridsMatchForBoolean } from "./boolean-operations.js"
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
  StagedMultiArtifactEntry,
  StoreFaultHooks,
  WorkspaceStore,
} from "./store.js"

const SPLIT_BY_PLANE_OP_ID = "spatial.splitByPlane" as const
const SPLIT_BY_PLANE_OP_VERSION = "1.0.0" as const

// --- Worker Adapter Contracts ---

export interface SpatialSplitByPlaneWorkerRequest {
  readonly sourceSegmentation: ArtifactRef
  readonly grid: RegularGrid
  readonly sourceSegment: WorkerBooleanSegmentInput
  readonly planeOriginLPS: [number, number, number]
  readonly planeNormalLPS: [number, number, number]
  readonly frameId?: string
  readonly planeCoordinateSystem: string
  readonly planeUnit: string
  readonly planeToleranceMm: number
  readonly onPlaneSide: "positive" | "negative"
  readonly positiveSegmentId: string
  readonly positiveSegmentNumber: number
  readonly positiveSegmentLabel: string
  readonly negativeSegmentId: string
  readonly negativeSegmentNumber: number
  readonly negativeSegmentLabel: string
  readonly existingDraftSegments?: readonly WorkerBooleanExistingSegmentInput[]
  readonly outputDir: string
  readonly allowedRoot?: string
  readonly allowedInputRoot?: string
  readonly allowedOutputRoot?: string
  readonly limits?: WorkerResourceLimits
}

export type SpatialSplitByPlaneWorkerResult =
  | { readonly ok: true; readonly result: WorkerSpatialSplitByPlaneData }
  | { readonly ok: false; readonly error: ApiError }

export interface SpatialSplitWorkerAdapter {
  executeSpatialSplitByPlane(
    request: SpatialSplitByPlaneWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SpatialSplitByPlaneWorkerResult>
}

export interface SpatialSplitOperationsOptions {
  readonly spatialSplitWorkerAdapter?: SpatialSplitWorkerAdapter
  readonly getFaultHooks?: () => StoreFaultHooks | undefined
  readonly resourceBudget?: Partial<CoreResourceBudget>
}

// --- Shared Auth, Validation & Digest Helpers ---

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
      `Draft "${parsed.data}" is scoped to comment grant "${draft.commentGrantId}"; spatial.splitByPlane cannot mutate a grant-scoped draft outside per-voxel ROI enforcement.`,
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
    allowedRaw.filter(
      (s): s is string => typeof s === "string" && s.trim().length > 0,
    ),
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
            "Ensure the principal's allowedSegments scope includes the source segmentId and both complementary output segmentIds.",
          ],
        },
      )
    }
  }
}

export function validateSplitPlaneParameters(
  input: Pick<
    SpatialSplitByPlaneInput,
    | "planeOriginLPS"
    | "planeNormalLPS"
    | "planeCoordinateSystem"
    | "planeUnit"
    | "frameId"
  >,
  sourceFrameId?: string,
): { readonly norm: number } {
  if (input.planeCoordinateSystem !== "LPS") {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Plane coordinate system must be "LPS" (received "${input.planeCoordinateSystem}").`,
      {
        details: {
          reason: "PLANE_COORDINATE_SYSTEM_MISMATCH",
          expectedCoordinateSystem: "LPS",
          receivedCoordinateSystem: input.planeCoordinateSystem,
        },
        suggestions: [
          "Convert the plane origin and unit normal into patient LPS millimeters before calling spatial.splitByPlane.",
        ],
      },
    )
  }
  if (input.planeUnit !== "mm") {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Plane unit must be "mm" (received "${input.planeUnit}").`,
      {
        details: {
          reason: "PLANE_UNIT_MISMATCH",
          expectedUnit: "mm",
          receivedUnit: input.planeUnit,
        },
        suggestions: [
          'Provide planeOriginLPS in millimeters ("mm") matching patient LPS coordinates.',
        ],
      },
    )
  }

  const [nx, ny, nz] = input.planeNormalLPS
  const norm = Math.hypot(nx, ny, nz)
  if (!Number.isFinite(norm) || norm <= PLANE_NORMAL_ZERO_EPSILON) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      "planeNormalLPS must be a non-zero unit vector (received zero or near-zero normal).",
      {
        details: {
          reason: "ZERO_PLANE_NORMAL",
          field: "planeNormalLPS",
          norm: Number.isFinite(norm) ? norm : null,
          zeroNormalEpsilon: PLANE_NORMAL_ZERO_EPSILON,
        },
        suggestions: [
          "Provide a finite unit normal vector in patient LPS coordinates (e.g. [1, 0, 0]).",
        ],
      },
    )
  }
  if (Math.abs(norm - 1.0) > PLANE_UNIT_NORMAL_TOLERANCE) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `planeNormalLPS must be a unit vector (||n||=${norm.toFixed(6)}, tolerance=${PLANE_UNIT_NORMAL_TOLERANCE}).`,
      {
        details: {
          reason: "NON_UNIT_PLANE_NORMAL",
          field: "planeNormalLPS",
          norm,
          unitNormalTolerance: PLANE_UNIT_NORMAL_TOLERANCE,
        },
        suggestions: [
          "Normalize planeNormalLPS to unit length (n / ||n||) before calling spatial.splitByPlane.",
        ],
      },
    )
  }

  if (
    sourceFrameId !== undefined &&
    input.frameId !== undefined &&
    input.frameId.trim() !== sourceFrameId
  ) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Plane frameId "${input.frameId.trim()}" does not match source segmentation spatial frameId "${sourceFrameId}".`,
      {
        details: {
          reason: "FRAME_ID_MISMATCH",
          expectedFrameId: input.frameId.trim(),
          sourceFrameId,
        },
        suggestions: [
          "Ensure the splitting plane is defined in the exact patient spatial frameId of the source segmentation, or transform the plane explicitly first.",
        ],
      },
    )
  }

  return { norm }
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
        (seg.checkpointAssetId
          ? store.getAssetMetadata(seg.checkpointAssetId)
          : null)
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
  return (cleaned || "segment").slice(0, 32).replace(/-+$/g, "") || "segment"
}

function makeUniqueSegmentId(baseId: string, usedIds: Set<string>): string {
  if (!usedIds.has(baseId)) {
    usedIds.add(baseId)
    return baseId
  }
  let suffix = 2
  while (usedIds.has(`${baseId}-${suffix}`)) {
    suffix += 1
  }
  const unique = `${baseId}-${suffix}`
  usedIds.add(unique)
  return unique
}

interface SplitOutputSegmentResolution {
  readonly positiveSegmentId: string
  readonly positiveSegmentNumber: number
  readonly negativeSegmentId: string
  readonly negativeSegmentNumber: number
}

function resolveSplitOutputSegments(params: {
  readonly outputMode: "derived-segmentation" | "draft-segment"
  readonly sourceLabel: string
  readonly explicitPositiveSegmentId?: string
  readonly explicitNegativeSegmentId?: string
  readonly existingDraftSegments?: readonly Pick<
    SegmentationSegmentRecord,
    "segmentId" | "segmentNumber"
  >[]
}): SplitOutputSegmentResolution {
  const posExplicit = params.explicitPositiveSegmentId?.trim() || undefined
  const negExplicit = params.explicitNegativeSegmentId?.trim() || undefined

  if (params.outputMode === "draft-segment") {
    const existingSegs = params.existingDraftSegments ?? []
    const usedIds = new Set(existingSegs.map((s) => s.segmentId))
    let nextNum =
      existingSegs.reduce((acc, s) => Math.max(acc, s.segmentNumber), 0) + 1

    const posMatch = posExplicit
      ? existingSegs.find((s) => s.segmentId === posExplicit)
      : undefined
    let positiveSegmentId: string
    let positiveSegmentNumber: number
    if (posMatch) {
      positiveSegmentId = posMatch.segmentId
      positiveSegmentNumber = posMatch.segmentNumber
    } else {
      positiveSegmentNumber = nextNum
      nextNum += 1
      positiveSegmentId = posExplicit
        ? posExplicit
        : makeUniqueSegmentId(
            `seg-${positiveSegmentNumber}-${makeSlug(params.sourceLabel)}-positive`,
            usedIds,
          )
      usedIds.add(positiveSegmentId)
    }

    const negMatch = negExplicit
      ? existingSegs.find((s) => s.segmentId === negExplicit)
      : undefined
    let negativeSegmentId: string
    let negativeSegmentNumber: number
    if (negMatch) {
      negativeSegmentId = negMatch.segmentId
      negativeSegmentNumber = negMatch.segmentNumber
    } else {
      negativeSegmentNumber = nextNum
      nextNum += 1
      negativeSegmentId = negExplicit
        ? negExplicit
        : makeUniqueSegmentId(
            `seg-${negativeSegmentNumber}-${makeSlug(params.sourceLabel)}-negative`,
            usedIds,
          )
      usedIds.add(negativeSegmentId)
    }

    return {
      positiveSegmentId,
      positiveSegmentNumber,
      negativeSegmentId,
      negativeSegmentNumber,
    }
  }

  const usedIds = new Set<string>()
  const positiveSegmentNumber = 1
  const negativeSegmentNumber = 2
  const positiveSegmentId = posExplicit
    ? posExplicit
    : `seg-1-${makeSlug(params.sourceLabel)}-positive`
  usedIds.add(positiveSegmentId)
  const negativeSegmentId = negExplicit
    ? negExplicit
    : makeUniqueSegmentId(
        `seg-2-${makeSlug(params.sourceLabel)}-negative`,
        usedIds,
      )

  return {
    positiveSegmentId,
    positiveSegmentNumber,
    negativeSegmentId,
    negativeSegmentNumber,
  }
}

function tryParseArtifactRef(rawRef: unknown): ArtifactRef | null {
  if (rawRef === null || typeof rawRef !== "object") return null
  const refObj = rawRef as { id?: unknown; revision?: unknown }
  if (
    typeof refObj.id !== "string" ||
    refObj.id.trim().length === 0 ||
    typeof refObj.revision !== "number" ||
    !Number.isInteger(refObj.revision) ||
    refObj.revision < 1
  ) {
    return null
  }
  return { id: refObj.id.trim(), revision: refObj.revision }
}

function tryLoadProjectSegmentationForAuth(
  store: WorkspaceStore,
  projectId: string,
  ref: ArtifactRef | null,
): NormalizedSegmentationPayload | null {
  if (!ref) return null
  try {
    return loadPinnedSegmentationForProject(store, projectId, ref).segPayload
  } catch {
    return null
  }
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
  const sorted = [...segments].sort((a, b) =>
    a.segmentId.localeCompare(b.segmentId),
  )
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
      `Draft "${draft.draftId}" is scoped to comment grant "${draft.commentGrantId}"; spatial.splitByPlane cannot mutate a grant-scoped draft outside per-voxel ROI enforcement.`,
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

export function estimateSplitByPlaneMemoryBytes(
  grid: RegularGrid,
  sourceSeg: SegmentationSegmentRecord,
): number {
  const [nx, ny] = grid.dimensionsXYZ
  const bbox = sourceSeg.checkpointIndex.bboxXYZ
  if (!bbox || sourceSeg.checkpointIndex.empty) {
    return 4096
  }
  const lx = bbox[1] - bbox[0]
  const ly = bbox[3] - bbox[2]
  const lz = bbox[5] - bbox[4]
  return Math.max(4096, 2 * lx * ly * lz + 32 * lx * ly + nx * ny)
}

// --- Operation Registration ---

export function registerBuiltinSplitOperations(
  registry: OperationRegistry,
  options?: SpatialSplitOperationsOptions,
): OperationRegistry {
  registry.register<SpatialSplitByPlaneInput, SpatialSplitByPlaneOutput>({
    id: SPLIT_BY_PLANE_OP_ID,
    version: SPLIT_BY_PLANE_OP_VERSION,
    description:
      "Splits a pinned BINARY segmentation object into two complementary disjoint binary masks along an explicit patient-LPS plane evaluated strictly at 0-based voxel centers, verifying exact partition conservation (intersection=0, union==source, voxel & volume conservation) and committing both halves plus a conservation measurement atomically.",
    inputSchema: SpatialSplitByPlaneInputSchema,
    outputSchema: SpatialSplitByPlaneOutputSchema,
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
        segmentation?: unknown
        segmentId?: unknown
        outputMode?: unknown
        positiveSegmentId?: unknown
        negativeSegmentId?: unknown
        segmentationArtifactId?: unknown
        measurementArtifactId?: unknown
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
        rawArtifactId: body.segmentationArtifactId,
        label: "Target segmentation artifact",
      })
      assertArtifactIdProjectOwnedInAuthHook({
        store,
        projectId,
        rawArtifactId: body.measurementArtifactId,
        label: "Measurement artifact",
      })
      assertDraftIdProjectOwnedInAuthHook({
        store,
        projectId,
        rawDraftId: body.draftId,
      })

      const explicitSourceSegId =
        typeof body.segmentId === "string" && body.segmentId.trim().length > 0
          ? body.segmentId.trim()
          : undefined
      const explicitPosSegId =
        typeof body.positiveSegmentId === "string" &&
        body.positiveSegmentId.trim().length > 0
          ? body.positiveSegmentId.trim()
          : undefined
      const explicitNegSegId =
        typeof body.negativeSegmentId === "string" &&
        body.negativeSegmentId.trim().length > 0
          ? body.negativeSegmentId.trim()
          : undefined

      assertPrincipalSegmentsAllowed(principal, [
        explicitSourceSegId,
        explicitPosSegId,
        explicitNegSegId,
      ])

      // When principal.allowedSegments is restricted and output segment IDs are omitted,
      // deterministically resolve the exact default output segment IDs BEFORE Step 2 idempotency!
      const allowedSegmentsRaw = (principal as { allowedSegments?: unknown })
        .allowedSegments
      if (
        Array.isArray(allowedSegmentsRaw) &&
        (!explicitPosSegId || !explicitNegSegId) &&
        explicitSourceSegId
      ) {
        const srcPayload = tryLoadProjectSegmentationForAuth(
          store,
          projectId,
          tryParseArtifactRef(body.segmentation),
        )
        const sourceSeg = srcPayload?.segments.find(
          (s) => s.segmentId === explicitSourceSegId,
        )
        if (sourceSeg) {
          const outputMode =
            body.outputMode === "draft-segment"
              ? "draft-segment"
              : "derived-segmentation"

          if (outputMode === "draft-segment") {
            const expectedRef = tryParseArtifactRef(body.expectedHead)
            const expectedPayload = tryLoadProjectSegmentationForAuth(
              store,
              projectId,
              expectedRef,
            )
            if (expectedPayload) {
              const resolved = resolveSplitOutputSegments({
                outputMode: "draft-segment",
                sourceLabel: sourceSeg.label,
                explicitPositiveSegmentId: explicitPosSegId,
                explicitNegativeSegmentId: explicitNegSegId,
                existingDraftSegments: expectedPayload.segments,
              })
              assertPrincipalSegmentsAllowed(principal, [
                resolved.positiveSegmentId,
                resolved.negativeSegmentId,
              ])
            }

            const parsedDraftId = SafeIdSchema.safeParse(body.draftId)
            const draft = parsedDraftId.success
              ? store.getDraft(parsedDraftId.data)
              : null
            if (draft && draft.projectId === projectId) {
              const differsFromExpected =
                !expectedRef ||
                draft.head.id !== expectedRef.id ||
                draft.head.revision !== expectedRef.revision
              if (!expectedPayload || differsFromExpected) {
                const headPayload = tryLoadProjectSegmentationForAuth(
                  store,
                  projectId,
                  draft.head,
                )
                if (headPayload) {
                  const resolved = resolveSplitOutputSegments({
                    outputMode: "draft-segment",
                    sourceLabel: sourceSeg.label,
                    explicitPositiveSegmentId: explicitPosSegId,
                    explicitNegativeSegmentId: explicitNegSegId,
                    existingDraftSegments: headPayload.segments,
                  })
                  assertPrincipalSegmentsAllowed(principal, [
                    resolved.positiveSegmentId,
                    resolved.negativeSegmentId,
                  ])
                }
              }
            }
          } else {
            const resolved = resolveSplitOutputSegments({
              outputMode: "derived-segmentation",
              sourceLabel: sourceSeg.label,
              explicitPositiveSegmentId: explicitPosSegId,
              explicitNegativeSegmentId: explicitNegSegId,
            })
            assertPrincipalSegmentsAllowed(principal, [
              resolved.positiveSegmentId,
              resolved.negativeSegmentId,
            ])
          }
        }
      }
    },
    validateBeforeEnqueue: (input, ctx) => {
      // Validate plane geometry before inspecting storage so zero/non-unit normals fail fast
      validateSplitPlaneParameters(input)

      inspectRawSegmentationPayloadGuards(
        ctx.store,
        ctx.projectId,
        input.segmentation,
        SPLIT_BY_PLANE_OP_ID,
      )
      const { segPayload } = loadPinnedSegmentationForProject(
        ctx.store,
        ctx.projectId,
        input.segmentation,
      )
      findSegmentOrThrow(segPayload, input.segmentation, input.segmentId)

      // Validate plane frameId against source segmentation spatial frameId
      validateSplitPlaneParameters(input, segPayload.regularGrid.spatial.frameId)

      if (input.outputMode === "draft-segment") {
        validateOpenDraftForWrite({
          store: ctx.store,
          projectId: ctx.projectId,
          draftId: input.draftId!,
          expectedHead: input.expectedHead!,
          requiredGrid: segPayload.regularGrid,
          contextLabel: `${SPLIT_BY_PLANE_OP_ID} target draft`,
        })
      }
    },
    async execute(input, ctx) {
      if (!options?.spatialSplitWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          `Spatial split worker adapter is not configured for ${SPLIT_BY_PLANE_OP_ID}.`,
          { retryable: true },
        )
      }
      if (!ctx.stagingDir || !ctx.projectId) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          `Missing job staging directory or projectId for ${SPLIT_BY_PLANE_OP_ID}.`,
        )
      }

      const projectId = ctx.projectId
      validateSplitPlaneParameters(input)

      inspectRawSegmentationPayloadGuards(
        ctx.store,
        projectId,
        input.segmentation,
        SPLIT_BY_PLANE_OP_ID,
      )
      const { revision: srcRev, segPayload: srcPayload } =
        loadPinnedSegmentationForProject(
          ctx.store,
          projectId,
          input.segmentation,
        )
      const sourceSeg = findSegmentOrThrow(
        srcPayload,
        input.segmentation,
        input.segmentId,
      )
      validateSplitPlaneParameters(
        input,
        srcPayload.regularGrid.spatial.frameId,
      )

      const pinnedAssetIds: string[] = []
      const workerSourceSeg = resolveWorkerSegmentInput(
        ctx.store,
        input.segmentation,
        srcPayload,
        sourceSeg,
        pinnedAssetIds,
      )

      const positiveSegmentLabel =
        input.positiveSegmentLabel?.trim() || `${sourceSeg.label} (+)`
      const negativeSegmentLabel =
        input.negativeSegmentLabel?.trim() || `${sourceSeg.label} (-)`

      let draftInfo: ReturnType<typeof validateOpenDraftForWrite> | null = null
      let existingDraftWorkerSegs:
        | WorkerBooleanExistingSegmentInput[]
        | undefined
      if (input.outputMode === "draft-segment") {
        draftInfo = validateOpenDraftForWrite({
          store: ctx.store,
          projectId,
          draftId: input.draftId!,
          expectedHead: input.expectedHead!,
          requiredGrid: srcPayload.regularGrid,
          contextLabel: `${SPLIT_BY_PLANE_OP_ID} target draft`,
        })
        existingDraftWorkerSegs = resolveExistingDraftWorkerSegments(
          ctx.store,
          input.expectedHead!,
          draftInfo.draftPayload,
          pinnedAssetIds,
        )
      }

      const resolvedOutputs = resolveSplitOutputSegments({
        outputMode: input.outputMode,
        sourceLabel: sourceSeg.label,
        explicitPositiveSegmentId: input.positiveSegmentId,
        explicitNegativeSegmentId: input.negativeSegmentId,
        existingDraftSegments: draftInfo?.draftPayload.segments,
      })
      const {
        positiveSegmentId,
        positiveSegmentNumber,
        negativeSegmentId,
        negativeSegmentNumber,
      } = resolvedOutputs

      if (positiveSegmentId === negativeSegmentId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          "positiveSegmentId and negativeSegmentId must be distinct.",
          { details: { field: "negativeSegmentId" } },
        )
      }

      // Enforce allowedSegments against final resolved output segmentIds as well
      assertPrincipalSegmentsAllowed(ctx.principal, [
        sourceSeg.segmentId,
        positiveSegmentId,
        negativeSegmentId,
      ])

      if (ctx.jobId && pinnedAssetIds.length > 0) {
        ctx.store.pinJobAssets(ctx.jobId, pinnedAssetIds)
      }

      // Pre-allocation resource budget guard (plan §8.3): Core-side check BEFORE invoking worker!
      const resolvedBudget = resolveCoreResourceBudget(options?.resourceBudget)
      const estimatedBytes = estimateSplitByPlaneMemoryBytes(
        srcPayload.regularGrid,
        sourceSeg,
      )
      const budgetPlan = evaluateHeavyMemoryBudget({
        estimatedBytes,
        budget: resolvedBudget,
        contextLabel: `${SPLIT_BY_PLANE_OP_ID} (${sourceSeg.segmentId})`,
        details: {
          sourceSegmentId: sourceSeg.segmentId,
          sourceVoxelCount: sourceSeg.voxelCount,
        },
        suggestions: [
          "Increase worker memory budget (maxWorkerBytes) or reduce reservedInteractiveBytes.",
          "Crop or narrow the source segmentation region before running spatial.splitByPlane.",
        ],
      })

      const workerResult =
        await options.spatialSplitWorkerAdapter.executeSpatialSplitByPlane(
          {
            sourceSegmentation: input.segmentation,
            grid: srcPayload.regularGrid,
            sourceSegment: workerSourceSeg,
            planeOriginLPS: input.planeOriginLPS,
            planeNormalLPS: input.planeNormalLPS,
            ...(input.frameId !== undefined ? { frameId: input.frameId } : {}),
            planeCoordinateSystem: input.planeCoordinateSystem,
            planeUnit: input.planeUnit,
            planeToleranceMm: input.planeToleranceMm,
            onPlaneSide: input.onPlaneSide,
            positiveSegmentId,
            positiveSegmentNumber,
            positiveSegmentLabel,
            negativeSegmentId,
            negativeSegmentNumber,
            negativeSegmentLabel,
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
      const posStaged = computed.positiveSegment
      const negStaged = computed.negativeSegment

      const files: StagedCasFileInput[] = [
        {
          key: "split-plane-report",
          sourcePath: resolve(ctx.stagingDir, computed.stagedReportFileName),
          expectedSha256: computed.stagedReportSha256,
          expectedByteLength: computed.stagedReportByteLength,
          mediaType: "application/json",
          role: "split-plane-report",
          moveSource: true,
        },
      ]
      const segAssetKeys: string[] = []
      if (
        posStaged.stagedCheckpointFileName &&
        posStaged.stagedCheckpointSha256 &&
        posStaged.stagedCheckpointByteLength > 0
      ) {
        files.push({
          key: "positive-checkpoint",
          sourcePath: resolve(
            ctx.stagingDir,
            posStaged.stagedCheckpointFileName,
          ),
          expectedSha256: posStaged.stagedCheckpointSha256,
          expectedByteLength: posStaged.stagedCheckpointByteLength,
          mediaType: "application/octet-stream",
          role: `segment-${posStaged.segmentNumber}-checkpoint`,
          moveSource: true,
        })
        segAssetKeys.push("positive-checkpoint")
      }
      if (
        negStaged.stagedCheckpointFileName &&
        negStaged.stagedCheckpointSha256 &&
        negStaged.stagedCheckpointByteLength > 0
      ) {
        files.push({
          key: "negative-checkpoint",
          sourcePath: resolve(
            ctx.stagingDir,
            negStaged.stagedCheckpointFileName,
          ),
          expectedSha256: negStaged.stagedCheckpointSha256,
          expectedByteLength: negStaged.stagedCheckpointByteLength,
          mediaType: "application/octet-stream",
          role: `segment-${negStaged.segmentNumber}-checkpoint`,
          moveSource: true,
        })
        segAssetKeys.push("negative-checkpoint")
      }

      const sourceSummary = {
        segmentation: input.segmentation,
        segmentId: sourceSeg.segmentId,
        segmentNumber: sourceSeg.segmentNumber,
        label: sourceSeg.label,
        voxelCount: computed.sourceVoxelCount,
        logicalMaskSha256: sourceSeg.logicalMaskSha256,
        contentSha256: srcRev.contentSha256,
      }

      const isDraftMode =
        input.outputMode === "draft-segment" && draftInfo !== null
      const sourceRefs = dedupArtifactRefs([
        ...(isDraftMode && input.expectedHead ? [input.expectedHead] : []),
        input.segmentation,
      ])

      const liveApprovedHead = isDraftMode
        ? ctx.store.getApprovedHead(draftInfo!.draft.artifactId)
        : null

      const unchangedDraftSegments = isDraftMode
        ? draftInfo!.draftPayload.segments.filter(
            (s) =>
              s.segmentId !== posStaged.segmentId &&
              s.segmentId !== negStaged.segmentId,
          )
        : []
      const preservedOverlaps: SegmentationOverlapEntry[] = isDraftMode
        ? draftInfo!.draftPayload.overlapSummary.filter(
            (ov) =>
              ov.segmentIds[0] !== posStaged.segmentId &&
              ov.segmentIds[1] !== posStaged.segmentId &&
              ov.segmentIds[0] !== negStaged.segmentId &&
              ov.segmentIds[1] !== negStaged.segmentId,
          )
        : []

      const segArtifactName = isDraftMode
        ? draftInfo!.draftHeadRev.name
        : input.name?.trim() || `${SPLIT_BY_PLANE_OP_ID}: ${sourceSeg.label}`

      const draftAdvance: StagedDraftAdvanceSpec | undefined = isDraftMode
        ? {
            draftId: draftInfo!.draft.draftId,
            expectedHead: input.expectedHead!,
            artifactKey: "segmentation",
          }
        : undefined

      const segmentationEntry: StagedMultiArtifactEntry = {
        key: "segmentation",
        artifactId: isDraftMode
          ? draftInfo!.draft.artifactId
          : input.segmentationArtifactId,
        kind: "segmentation",
        name: segArtifactName,
        spatial: srcPayload.regularGrid.spatial,
        ...(isDraftMode
          ? { parentRevisionOverride: input.expectedHead!.revision }
          : {}),
        externalSources: sourceRefs,
        assetKeys: segAssetKeys,
        ...(isDraftMode
          ? {
              existingAssets: collectPreservedSegmentAssets(
                unchangedDraftSegments,
              ),
            }
          : {}),
        buildPayload: ({ assetsByKey }) => {
          const posAsset = assetsByKey["positive-checkpoint"] ?? null
          const negAsset = assetsByKey["negative-checkpoint"] ?? null
          const posRecord = buildSegmentRecordFromStaged(posStaged, posAsset)
          const negRecord = buildSegmentRecordFromStaged(negStaged, negAsset)
          const allSegments = [
            ...unchangedDraftSegments,
            posRecord,
            negRecord,
          ].sort((a, b) => a.segmentNumber - b.segmentNumber)
          const allOverlaps = [
            ...preservedOverlaps,
            ...computed.newSegmentOverlaps,
          ]
          const digests = computeCollectionDigests(
            srcPayload.regularGrid,
            allSegments,
          )
          return SegmentationPayloadSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            kind: "segmentation",
            targetVolume: isDraftMode
              ? draftInfo!.draftPayload.targetVolume
              : srcPayload.targetVolume,
            grid: srcPayload.regularGrid,
            regularGrid: srcPayload.regularGrid,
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
              operationId: SPLIT_BY_PLANE_OP_ID,
              operationVersion: SPLIT_BY_PLANE_OP_VERSION,
              outputMode: input.outputMode,
              source: sourceSummary,
              plane: computed.plane,
              semantics: computed.semantics,
              conservation: computed.conservation,
              positiveSegmentId: posStaged.segmentId,
              negativeSegmentId: negStaged.segmentId,
              algorithmId: SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
              algorithmVersion: SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
              computedAt: computed.computedAt,
            },
          })
        },
      }

      const measurementEntry: StagedMultiArtifactEntry = {
        key: "measurement",
        artifactId: input.measurementArtifactId,
        kind: "measurement",
        name:
          input.name?.trim()
            ? `${input.name.trim()} (Split Conservation Report)`
            : `Plane Split Report (${sourceSeg.label})`,
        spatial: srcPayload.regularGrid.spatial,
        externalSources: [input.segmentation],
        sourceKeys: ["segmentation"],
        assetKeys: ["split-plane-report"],
        buildPayload: ({ refsByKey }) => {
          const outSegRef = refsByKey.segmentation
          return SplitByPlaneMeasurementPayloadSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            kind: "measurement",
            measurementKind: SPLIT_BY_PLANE_OP_ID,
            operationId: SPLIT_BY_PLANE_OP_ID,
            operationVersion: SPLIT_BY_PLANE_OP_VERSION,
            algorithmId: SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
            algorithmVersion: SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
            sourceSegmentation: input.segmentation,
            sourceSegmentationContentSha256: srcRev.contentSha256,
            sourceSegmentId: sourceSeg.segmentId,
            sourceSegmentNumber: sourceSeg.segmentNumber,
            sourceSegmentLabel: sourceSeg.label,
            sourceLogicalMaskSha256: sourceSeg.logicalMaskSha256,
            outputSegmentation: outSegRef,
            positiveOutput: SplitHalfOutputRefSchema.parse({
              side: "positive",
              segmentation: outSegRef,
              segmentId: posStaged.segmentId,
              segmentNumber: posStaged.segmentNumber,
              label: posStaged.label,
              voxelCount: posStaged.voxelCount,
              volumeMm3: posStaged.volumeMm3,
              volumeMl: posStaged.volumeMl,
              geometricRatio: computed.conservation.positiveGeometricRatio,
              geometricPercent: computed.conservation.positiveGeometricPercent,
              bboxIjk: posStaged.bboxIjk,
              logicalMaskSha256: posStaged.logicalMaskSha256,
              isEmpty: posStaged.voxelCount === 0,
            }),
            negativeOutput: SplitHalfOutputRefSchema.parse({
              side: "negative",
              segmentation: outSegRef,
              segmentId: negStaged.segmentId,
              segmentNumber: negStaged.segmentNumber,
              label: negStaged.label,
              voxelCount: negStaged.voxelCount,
              volumeMm3: negStaged.volumeMm3,
              volumeMl: negStaged.volumeMl,
              geometricRatio: computed.conservation.negativeGeometricRatio,
              geometricPercent: computed.conservation.negativeGeometricPercent,
              bboxIjk: negStaged.bboxIjk,
              logicalMaskSha256: negStaged.logicalMaskSha256,
              isEmpty: negStaged.voxelCount === 0,
            }),
            grid: srcPayload.regularGrid,
            affineDeterminant: computed.affineDeterminant,
            voxelVolumeMm3: computed.voxelVolumeMm3,
            plane: computed.plane,
            semantics: computed.semantics,
            conservation: computed.conservation,
            computedAt: computed.computedAt,
          })
        },
      }

      return {
        kind: "staged-artifacts",
        files,
        artifacts: [segmentationEntry, measurementEntry],
        primaryArtifactKey: "segmentation",
        expectedRevisionArtifactKey: "segmentation",
        draftAdvance,
        faults: options.getFaultHooks?.(),
        buildOutput: ({ refsByKey, assetsByKey, draft }) => {
          const outSegRef = refsByKey.segmentation
          const posAsset = assetsByKey["positive-checkpoint"] ?? null
          const negAsset = assetsByKey["negative-checkpoint"] ?? null
          const posRecord = buildSegmentRecordFromStaged(posStaged, posAsset)
          const negRecord = buildSegmentRecordFromStaged(negStaged, negAsset)

          return SpatialSplitByPlaneOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            outputMode: input.outputMode,
            segmentation: outSegRef,
            measurement: refsByKey.measurement,
            measurementAsset: assetsByKey["split-plane-report"],
            approvedHead: liveApprovedHead,
            draft: draft ?? null,
            source: sourceSummary,
            sources: sourceRefs,
            positive: SplitHalfSummarySchema.parse({
              side: "positive",
              segmentation: outSegRef,
              segmentId: posRecord.segmentId,
              segmentNumber: posRecord.segmentNumber,
              label: posRecord.label,
              voxelCount: posRecord.voxelCount,
              volumeMm3: posRecord.volumeMm3,
              volumeMl: posRecord.volumeMl,
              geometricRatio: computed.conservation.positiveGeometricRatio,
              geometricPercent: computed.conservation.positiveGeometricPercent,
              bboxIjk: posRecord.bboxIjk,
              logicalMaskSha256: posRecord.logicalMaskSha256,
              isEmpty: posRecord.voxelCount === 0,
              nonEmptySliceCount: posRecord.nonEmptySliceCount,
              checkpointAssetId: posRecord.checkpointAssetId,
            }),
            negative: SplitHalfSummarySchema.parse({
              side: "negative",
              segmentation: outSegRef,
              segmentId: negRecord.segmentId,
              segmentNumber: negRecord.segmentNumber,
              label: negRecord.label,
              voxelCount: negRecord.voxelCount,
              volumeMm3: negRecord.volumeMm3,
              volumeMl: negRecord.volumeMl,
              geometricRatio: computed.conservation.negativeGeometricRatio,
              geometricPercent: computed.conservation.negativeGeometricPercent,
              bboxIjk: negRecord.bboxIjk,
              logicalMaskSha256: negRecord.logicalMaskSha256,
              isEmpty: negRecord.voxelCount === 0,
              nonEmptySliceCount: negRecord.nonEmptySliceCount,
              checkpointAssetId: negRecord.checkpointAssetId,
            }),
            plane: computed.plane,
            semantics: computed.semantics,
            conservation: computed.conservation,
            grid: srcPayload.regularGrid,
            affineDeterminant: computed.affineDeterminant,
            voxelVolumeMm3: computed.voxelVolumeMm3,
            operationId: SPLIT_BY_PLANE_OP_ID,
            operationVersion: SPLIT_BY_PLANE_OP_VERSION,
            algorithmId: computed.algorithmId,
            algorithmVersion: computed.algorithmVersion,
            displayStateIgnored: true,
            computedAt: computed.computedAt,
          })
        },
      }
    },
  })

  return registry
}
