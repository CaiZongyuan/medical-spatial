import { createHash, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import {
  type ArtifactRef,
  ArtifactRefSchema,
  type AuthPrincipal,
  type DraftSubmitReviewInput,
  DraftSubmitReviewInputSchema,
  type DraftSubmitReviewOutput,
  DraftSubmitReviewOutputSchema,
  type RegularGrid,
  type ReviewAdoptToDraftInput,
  ReviewAdoptToDraftInputSchema,
  type ReviewAdoptToDraftOutput,
  ReviewAdoptToDraftOutputSchema,
  type ReviewApproveInput,
  ReviewApproveInputSchema,
  type ReviewApproveOutput,
  ReviewApproveOutputSchema,
  type ReviewDiffSummary,
  ReviewDiffSummarySchema,
  type ReviewGetApprovedHeadInput,
  ReviewGetApprovedHeadInputSchema,
  type ReviewGetApprovedHeadOutput,
  ReviewGetApprovedHeadOutputSchema,
  type ReviewInspectInput,
  ReviewInspectInputSchema,
  type ReviewInspectOutput,
  ReviewInspectOutputSchema,
  type ReviewListInput,
  ReviewListInputSchema,
  type ReviewListOutput,
  ReviewListOutputSchema,
  type ReviewRejectInput,
  ReviewRejectInputSchema,
  type ReviewRejectOutput,
  ReviewRejectOutputSchema,
  type ReviewRequestRecord,
  type ReviewSegmentDiffEntry,
  ReviewSegmentDiffEntrySchema,
  type ReviewSetPolicyInput,
  ReviewSetPolicyInputSchema,
  type ReviewSetPolicyOutput,
  ReviewSetPolicyOutputSchema,
  type ReviewSubmitAsIsInput,
  ReviewSubmitAsIsInputSchema,
  type ReviewSubmitAsIsOutput,
  ReviewSubmitAsIsOutputSchema,
  type ReviewValidateCandidateInput,
  ReviewValidateCandidateInputSchema,
  type ReviewValidateCandidateOutput,
  ReviewValidateCandidateOutputSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SafeIdSchema,
  type SegmentationSegmentRecord,
  type ValidationCheckItem,
  ValidationReportSchema,
  VERIFICATION_PILLAR_NAMES,
  type VerificationEvidenceBundle,
  type WorkerHistorySegmentInput,
  evaluateVerificationEvidenceGate,
  isHumanPrincipal,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import { validateRegularGrid } from "@medical-spatial/spatial"
import { sha256CanonicalJson } from "./canonical.js"
import { CoreStoreError } from "./errors.js"
import {
  assertCommentGrantAuthorizedInAuthHook,
  resolveAndEnforceEditGrantScope,
} from "./comment-operations.js"
import type { HistoryWorkerAdapter } from "./history-operations.js"
import type { OperationRegistry } from "./operation-registry.js"
import { loadPinnedSegmentationForProject } from "./seg-operations.js"
import { CORE_ENGINE_VERSION, type WorkspaceStore } from "./store.js"
import { hashFileStreamingSync } from "./uploads.js"

const GRID_MATRIX_TOLERANCE = 1e-5
const AFFINE_SINGULARITY_EPSILON = 1e-12
const PYTHON_FLOAT_ARRAY_KEYS = new Set(["voxelToWorld"])

export interface ReviewOperationsOptions {
  readonly historyWorkerAdapter?: HistoryWorkerAdapter
  readonly now?: () => string
}

function formatPythonFloat(value: number): string {
  if (!Number.isFinite(value)) {
    throw new TypeError("Canonical JSON cannot encode non-finite numbers.")
  }
  const norm = Object.is(value, -0) ? 0 : value
  const str = String(norm)
  if (
    Number.isInteger(norm) &&
    !str.includes(".") &&
    !str.includes("e") &&
    !str.includes("E")
  ) {
    return `${str}.0`
  }
  return str
}

function stringifyPythonCanonicalJson(
  value: unknown,
  forceFloat = false,
): string {
  if (value === null || value === undefined) {
    return "null"
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false"
  }
  if (typeof value === "number") {
    if (forceFloat) {
      return formatPythonFloat(value)
    }
    if (!Number.isFinite(value)) {
      throw new TypeError("Canonical JSON cannot encode non-finite numbers.")
    }
    return String(Object.is(value, -0) ? 0 : value)
  }
  if (typeof value === "string") {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stringifyPythonCanonicalJson(item, forceFloat)).join(",")}]`
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>
    const keys = Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort()
    const entries = keys.map(
      (k) =>
        `${JSON.stringify(k)}:${stringifyPythonCanonicalJson(
          rec[k],
          PYTHON_FLOAT_ARRAY_KEYS.has(k),
        )}`,
    )
    return `{${entries.join(",")}}`
  }
  throw new TypeError(`Unsupported value type in canonical JSON: ${typeof value}`)
}

function sha256PythonCanonicalJson(value: unknown): string {
  return createHash("sha256")
    .update(stringifyPythonCanonicalJson(value), "utf8")
    .digest("hex")
}

function normZero(value: number): number {
  return Object.is(value, -0) ? 0 : value
}

function computeAffineDeterminant(voxelToWorld: readonly number[]): number {
  const a00 = voxelToWorld[0]
  const a01 = voxelToWorld[1]
  const a02 = voxelToWorld[2]
  const a10 = voxelToWorld[4]
  const a11 = voxelToWorld[5]
  const a12 = voxelToWorld[6]
  const a20 = voxelToWorld[8]
  const a21 = voxelToWorld[9]
  const a22 = voxelToWorld[10]
  return (
    a00 * (a11 * a22 - a12 * a21) -
    a01 * (a10 * a22 - a12 * a20) +
    a02 * (a10 * a21 - a11 * a20)
  )
}

function assertHumanReviewerPrincipal(
  principal: AuthPrincipal,
  operationId: string,
): void {
  if (!isHumanPrincipal(principal)) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Operation "${operationId}" requires an authenticated human principal (actorType="${principal.actorType ?? "unspecified"}"). Agents and service principals are never permitted to adjudicate reviews or weaken review policy.`,
      {
        details: {
          reason: "HUMAN_REVIEWER_REQUIRED",
          actorId: principal.actorId,
          actorType: principal.actorType ?? "unspecified",
          operationId,
        },
        suggestions: [
          "Authenticate as an authorized human reviewer (actorType='human') with the required review permission.",
        ],
      },
    )
  }
}

function getPrincipalAllowedSegments(
  principal: AuthPrincipal,
): string[] | null {
  const raw = (principal as { allowedSegments?: unknown }).allowedSegments
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string")
  }
  return null
}

function assertPrincipalSegmentsAuthorized(
  principal: AuthPrincipal,
  segmentIds: readonly string[],
): void {
  const allowed = getPrincipalAllowedSegments(principal)
  if (allowed === null) return
  for (const segId of segmentIds) {
    if (!allowed.includes(segId)) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Principal "${principal.actorId}" is not authorized to access or submit segment "${segId}".`,
        {
          details: {
            reason: "SEGMENT_NOT_AUTHORIZED",
            segmentId: segId,
          },
        },
      )
    }
  }
}

function assertCandidateSegmentsAuthorized(
  principal: AuthPrincipal,
  store: WorkspaceStore,
  projectId: string | undefined,
  candidateRef: ArtifactRef,
): void {
  if (projectId === undefined || getPrincipalAllowedSegments(principal) === null) {
    return
  }
  const rev = store.getRevision(candidateRef)
  if (!rev || rev.kind !== "segmentation" || rev.projectId !== projectId) {
    return
  }
  const loaded = loadPinnedSegmentationForProject(store, projectId, candidateRef)
  assertPrincipalSegmentsAuthorized(
    principal,
    loaded.segPayload.segments.map((s) => s.segmentId),
  )
}

function assertRevisionOwnedByProject(
  resolveStore: (workspaceId: string) => WorkspaceStore,
  workspaceId: string,
  projectId: string | undefined,
  rawRef: unknown,
  label: string,
): void {
  if (projectId === undefined) return
  const parsed = ArtifactRefSchema.safeParse(rawRef)
  if (!parsed.success) return
  const store = resolveStore(workspaceId)
  const rev = store.getRevision(parsed.data)
  if (rev && rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${label} ${parsed.data.id}@${parsed.data.revision} does not belong to project "${projectId}".`,
      {
        details: {
          projectId,
          artifactId: parsed.data.id,
          revision: parsed.data.revision,
        },
      },
    )
  }
}

/**
 * Computes the canonical whole-collection contentHash for a pinned segmentation.
 * Covers RegularGrid + label semantics + ALL per-object mask digests (including
 * hidden & overlapping segments), sorted by stable segmentId.
 * Pure display state (layer visibility, opacity, W/L, selected segment) is never included.
 */
export function computeSegmentationContentHash(
  segPayload: ReturnType<typeof loadPinnedSegmentationForProject>["segPayload"],
): {
  readonly contentHash: string
  readonly recomputedObjectDigests: ReadonlyMap<string, string>
  readonly recomputedLogicalDigests: ReadonlyMap<string, string | null>
} {
  const grid = segPayload.regularGrid
  const nz = grid.dimensionsXYZ[2]
  const recomputedObjectDigests = new Map<string, string>()
  const recomputedLogicalDigests = new Map<string, string | null>()

  const segmentDigestEntries: Array<{
    segmentId: string
    objectDigestSha256: string
  }> = []

  for (const seg of segPayload.segments) {
    const hasFullSliceDigests = seg.sliceDigestsSha256.length === nz
    let recomputedLogical: string | null = null
    if (hasFullSliceDigests) {
      recomputedLogical = sha256PythonCanonicalJson({
        version: 1,
        dimensionsXYZ: grid.dimensionsXYZ,
        sliceDigests: seg.sliceDigestsSha256,
      })
    }
    recomputedLogicalDigests.set(seg.segmentId, recomputedLogical)

    const objectDigest = hasFullSliceDigests
      ? sha256PythonCanonicalJson({
          version: 1,
          grid,
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
          segmentedPropertyCategory: seg.segmentedPropertyCategory ?? null,
          segmentedPropertyType: seg.segmentedPropertyType ?? null,
          sliceDigestsSha256: seg.sliceDigestsSha256,
        })
      : sha256PythonCanonicalJson({
          version: 1,
          grid,
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
          segmentedPropertyCategory: seg.segmentedPropertyCategory ?? null,
          segmentedPropertyType: seg.segmentedPropertyType ?? null,
          logicalMaskSha256: seg.logicalMaskSha256,
        })

    recomputedObjectDigests.set(seg.segmentId, objectDigest)
    segmentDigestEntries.push({
      segmentId: seg.segmentId,
      objectDigestSha256: objectDigest,
    })
  }

  segmentDigestEntries.sort((a, b) =>
    a.segmentId < b.segmentId ? -1 : a.segmentId > b.segmentId ? 1 : 0,
  )

  const contentHash = sha256PythonCanonicalJson({
    version: 1,
    grid,
    segments: segmentDigestEntries,
  })

  return {
    contentHash,
    recomputedObjectDigests,
    recomputedLogicalDigests,
  }
}

function buildReviewWorkerSegmentInput(
  store: WorkspaceStore,
  seg: SegmentationSegmentRecord,
): WorkerHistorySegmentInput {
  const ckptPath =
    seg.checkpointIndex.empty || !seg.checkpointAssetId
      ? null
      : (store.getAssetDiskPath(seg.checkpointAssetId)?.diskPath ?? null)

  return {
    segmentId: seg.segmentId,
    segmentNumber: seg.segmentNumber,
    label: seg.label,
    ...(seg.description ? { description: seg.description } : {}),
    ...(seg.algorithmType ? { algorithmType: seg.algorithmType } : {}),
    ...(seg.algorithmName ? { algorithmName: seg.algorithmName } : {}),
    ...(seg.segmentedPropertyCategory
      ? { segmentedPropertyCategory: seg.segmentedPropertyCategory }
      : {}),
    ...(seg.segmentedPropertyType
      ? { segmentedPropertyType: seg.segmentedPropertyType }
      : {}),
    voxelCount: seg.voxelCount,
    sliceDigestsSha256: seg.sliceDigestsSha256,
    logicalMaskSha256: seg.logicalMaskSha256,
    objectDigestSha256: seg.objectDigestSha256,
    checkpointAssetId: seg.checkpointAssetId,
    checkpointIndex: seg.checkpointIndex,
    checkpointPayloadPath: ckptPath,
    referencedFrameCount: seg.referencedFrameCount,
    zeroFilledSliceCount: seg.zeroFilledSliceCount,
    sourceFrameCount: seg.sourceFrameCount,
    sourceSopReferences: seg.sourceSopReferences,
  }
}

function gridsMatchWithinTolerance(a: RegularGrid, b: RegularGrid): boolean {
  if (a.spatial.frameId !== b.spatial.frameId) return false
  if (a.storageOrder !== b.storageOrder) return false
  if (
    a.dimensionsXYZ[0] !== b.dimensionsXYZ[0] ||
    a.dimensionsXYZ[1] !== b.dimensionsXYZ[1] ||
    a.dimensionsXYZ[2] !== b.dimensionsXYZ[2]
  ) {
    return false
  }
  for (let i = 0; i < 16; i += 1) {
    if (Math.abs(a.voxelToWorld[i] - b.voxelToWorld[i]) > GRID_MATRIX_TOLERANCE) {
      return false
    }
  }
  return true
}

function buildEmptySegmentDiffs(
  segments: readonly SegmentationSegmentRecord[],
  voxelVolumeMm3: number,
): {
  readonly perSegmentDiffs: ReviewSegmentDiffEntry[]
  readonly summary: ReviewDiffSummary
} {
  const ordered = [...segments].sort(
    (a, b) => a.segmentNumber - b.segmentNumber,
  )
  const perSegmentDiffs: ReviewSegmentDiffEntry[] = ordered.map((seg) => {
    const volMm3 = normZero(Number((seg.voxelCount * voxelVolumeMm3).toFixed(6)))
    return ReviewSegmentDiffEntrySchema.parse({
      segmentId: seg.segmentId,
      segmentNumber: seg.segmentNumber,
      label: seg.label,
      unchanged: true,
      addedVoxels: 0,
      removedVoxels: 0,
      netDeltaVoxels: 0,
      voxelCountBefore: seg.voxelCount,
      voxelCountAfter: seg.voxelCount,
      volumeBeforeMm3: volMm3,
      volumeAfterMm3: volMm3,
      volumeDeltaMm3: 0,
      volumeDeltaMl: 0,
      changedSlices: [],
      changedBboxIjk: null,
      beforeDigestSha256: seg.logicalMaskSha256,
      afterDigestSha256: seg.logicalMaskSha256,
      beforeObjectDigestSha256: seg.objectDigestSha256,
      afterObjectDigestSha256: seg.objectDigestSha256,
      perSliceDiffs: [],
    })
  })

  const summary = ReviewDiffSummarySchema.parse({
    changedSegmentCount: 0,
    totalSegmentCount: perSegmentDiffs.length,
    totalAddedVoxels: 0,
    totalRemovedVoxels: 0,
    netDeltaVoxels: 0,
    netVolumeDeltaMm3: 0,
    netVolumeDeltaMl: 0,
    changedSlices: [],
    isEmptyDiff: true,
  })

  return { perSegmentDiffs, summary }
}

function summarizeSegmentDiffs(
  entries: readonly ReviewSegmentDiffEntry[],
): ReviewDiffSummary {
  let changedSegmentCount = 0
  let totalAddedVoxels = 0
  let totalRemovedVoxels = 0
  let netVolumeDeltaMm3 = 0
  const changedSliceSet = new Set<number>()

  for (const seg of entries) {
    if (!seg.unchanged) {
      changedSegmentCount += 1
    }
    totalAddedVoxels += seg.addedVoxels
    totalRemovedVoxels += seg.removedVoxels
    netVolumeDeltaMm3 += seg.volumeDeltaMm3
    for (const z of seg.changedSlices) {
      changedSliceSet.add(z)
    }
  }

  const netDeltaVoxels = totalAddedVoxels - totalRemovedVoxels
  const roundedMm3 = normZero(Number(netVolumeDeltaMm3.toFixed(6)))
  const roundedMl = normZero(Number((netVolumeDeltaMm3 / 1000).toFixed(6)))
  const changedSlices = [...changedSliceSet].sort((a, b) => a - b)

  return ReviewDiffSummarySchema.parse({
    changedSegmentCount,
    totalSegmentCount: entries.length,
    totalAddedVoxels,
    totalRemovedVoxels,
    netDeltaVoxels,
    netVolumeDeltaMm3: roundedMm3,
    netVolumeDeltaMl: roundedMl,
    changedSlices,
    isEmptyDiff:
      changedSegmentCount === 0 &&
      totalAddedVoxels === 0 &&
      totalRemovedVoxels === 0,
  })
}

function computeIsBaselineStale(
  baseApproved: ArtifactRef | null,
  currentApprovedHead: ArtifactRef | null,
): boolean {
  if (baseApproved === null) {
    return currentApprovedHead !== null
  }
  if (currentApprovedHead === null) {
    return true
  }
  return (
    currentApprovedHead.id !== baseApproved.id ||
    currentApprovedHead.revision !== baseApproved.revision
  )
}

function projectReviewSliceBreakdown(
  review: ReviewRequestRecord,
  includeSliceBreakdown: boolean,
): ReviewRequestRecord {
  if (includeSliceBreakdown) {
    return review
  }
  return {
    ...review,
    perSegmentDiffs: review.perSegmentDiffs.map((seg) => {
      const copy = { ...seg }
      delete copy.perSliceDiffs
      return copy
    }),
  }
}

export function registerBuiltinReviewOperations(
  registry: OperationRegistry,
  options?: ReviewOperationsOptions,
): OperationRegistry {
  const nowFn = options?.now ?? (() => new Date().toISOString())

  async function runAndPersistCandidateValidation(params: {
    readonly store: WorkspaceStore
    readonly workspaceId: string
    readonly projectId: string
    readonly candidate: ArtifactRef
    readonly draftId?: string
    readonly signal: AbortSignal
  }) {
    const { store, workspaceId, projectId, candidate, draftId, signal } = params
    const loaded = loadPinnedSegmentationForProject(store, projectId, candidate)
    const { segPayload } = loaded
    const grid = segPayload.regularGrid
    const [nx, ny, nz] = grid.dimensionsXYZ
    const checks: ValidationCheckItem[] = []

    // 1. spatial-grid check
    let voxelVolumeMm3 = 0
    let gridValid = true
    let gridMessage = "RegularGrid and target volume spatial alignment verified."
    const gridDetails: Record<string, unknown> = {
      dimensionsXYZ: grid.dimensionsXYZ,
      frameId: grid.spatial.frameId,
      storageOrder: grid.storageOrder,
    }
    try {
      validateRegularGrid(grid)
      const det = computeAffineDeterminant(grid.voxelToWorld)
      if (!Number.isFinite(det) || Math.abs(det) <= AFFINE_SINGULARITY_EPSILON) {
        gridValid = false
        gridMessage = "RegularGrid affine matrix is singular."
        gridDetails.reason = "SINGULAR_AFFINE"
      } else {
        voxelVolumeMm3 = Math.abs(det)
        gridDetails.voxelVolumeMm3 = Number(voxelVolumeMm3.toFixed(6))
        const targetVolRev = store.getRevision(segPayload.targetVolume)
        if (targetVolRev) {
          if (targetVolRev.projectId !== projectId) {
            gridValid = false
            gridMessage = `Target volume ${segPayload.targetVolume.id}@${segPayload.targetVolume.revision} belongs to a different project.`
            gridDetails.reason = "TARGET_VOLUME_PROJECT_MISMATCH"
          } else {
            const volGrid =
              (
                targetVolRev.payload as {
                  regularGrid?: RegularGrid
                  grid?: RegularGrid
                }
              ).regularGrid ??
              (targetVolRev.payload as { grid?: RegularGrid }).grid
            if (volGrid && !gridsMatchWithinTolerance(grid, volGrid)) {
              gridValid = false
              gridMessage =
                "Segmentation RegularGrid does not match target volume RegularGrid."
              gridDetails.reason = "TARGET_VOLUME_GRID_MISMATCH"
            }
          }
        }
      }
    } catch (err) {
      gridValid = false
      gridMessage = sanitizePublicMessage(
        err instanceof Error
          ? err.message
          : "RegularGrid failed spatial validation.",
        "RegularGrid failed spatial validation.",
      )
      gridDetails.reason = "INVALID_REGULAR_GRID"
    }
    checks.push({
      checkId: "chk-spatial-grid",
      kind: "spatial-grid",
      passed: gridValid,
      message: gridMessage,
      details: gridDetails,
    })

    // 2. asset-integrity check
    const assetIssues: Array<Record<string, unknown>> = []
    let verifiedAssetCount = 0
    for (const seg of segPayload.segments) {
      if (seg.checkpointIndex.empty) {
        if (seg.voxelCount !== 0 || seg.bboxIjk !== null) {
          assetIssues.push({
            segmentId: seg.segmentId,
            reason: "EMPTY_CHECKPOINT_WITH_NONZERO_METADATA",
            voxelCount: seg.voxelCount,
          })
        }
        continue
      }
      if (!seg.checkpointAssetId || !seg.checkpointAsset) {
        assetIssues.push({
          segmentId: seg.segmentId,
          reason: "MISSING_CHECKPOINT_ASSET_REF",
        })
        continue
      }
      const diskInfo = store.getAssetDiskPath(seg.checkpointAssetId)
      if (!diskInfo || !existsSync(diskInfo.diskPath)) {
        assetIssues.push({
          segmentId: seg.segmentId,
          assetId: seg.checkpointAssetId,
          reason: "MISSING_CAS_ASSET_FILE",
        })
        continue
      }
      try {
        const hashed = hashFileStreamingSync(diskInfo.diskPath)
        if (
          hashed.sha256 !== seg.checkpointAsset.sha256 ||
          hashed.byteLength !== seg.checkpointAsset.byteLength
        ) {
          assetIssues.push({
            segmentId: seg.segmentId,
            assetId: seg.checkpointAssetId,
            reason: "CAS_CHECKSUM_MISMATCH",
            expectedSha256: seg.checkpointAsset.sha256,
            actualSha256: hashed.sha256,
            expectedByteLength: seg.checkpointAsset.byteLength,
            actualByteLength: hashed.byteLength,
          })
          continue
        }
        if (hashed.byteLength < seg.checkpointIndex.payloadByteLength) {
          assetIssues.push({
            segmentId: seg.segmentId,
            assetId: seg.checkpointAssetId,
            reason: "CAS_PAYLOAD_TRUNCATED",
            expectedMinBytes: seg.checkpointIndex.payloadByteLength,
            actualByteLength: hashed.byteLength,
          })
          continue
        }
        verifiedAssetCount += 1
      } catch {
        assetIssues.push({
          segmentId: seg.segmentId,
          assetId: seg.checkpointAssetId,
          reason: "CAS_READ_FAILED",
        })
      }
    }
    const assetIntegrityPassed = assetIssues.length === 0
    checks.push({
      checkId: "chk-asset-integrity",
      kind: "asset-integrity",
      passed: assetIntegrityPassed,
      message: assetIntegrityPassed
        ? `All ${segPayload.segments.length} segment checkpoint assets verified (${verifiedAssetCount} non-empty CAS files hashed).`
        : `Asset integrity check failed for ${assetIssues.length} segment(s).`,
      details: {
        segmentCount: segPayload.segments.length,
        verifiedAssetCount,
        ...(assetIssues.length > 0 ? { issues: assetIssues } : {}),
      },
    })

    // 3. bounds check
    const boundsIssues: Array<Record<string, unknown>> = []
    for (const seg of segPayload.segments) {
      if (seg.voxelCount === 0) {
        if (seg.bboxIjk !== null) {
          boundsIssues.push({
            segmentId: seg.segmentId,
            reason: "ZERO_VOXEL_WITH_BBOX",
          })
        }
      } else {
        if (seg.bboxIjk === null) {
          boundsIssues.push({
            segmentId: seg.segmentId,
            reason: "NONZERO_VOXEL_MISSING_BBOX",
            voxelCount: seg.voxelCount,
          })
        } else {
          const [x0, x1, y0, y1, z0, z1] = seg.bboxIjk
          if (
            !(
              0 <= x0 &&
              x0 < x1 &&
              x1 <= nx &&
              0 <= y0 &&
              y0 < y1 &&
              y1 <= ny &&
              0 <= z0 &&
              z0 < z1 &&
              z1 <= nz
            )
          ) {
            boundsIssues.push({
              segmentId: seg.segmentId,
              reason: "BBOX_OUT_OF_GRID_BOUNDS",
              bboxIjk: seg.bboxIjk,
              dimensionsXYZ: grid.dimensionsXYZ,
            })
          } else {
            const maxBoxVoxels = (x1 - x0) * (y1 - y0) * (z1 - z0)
            if (seg.voxelCount > maxBoxVoxels) {
              boundsIssues.push({
                segmentId: seg.segmentId,
                reason: "VOXEL_COUNT_EXCEEDS_BBOX",
                voxelCount: seg.voxelCount,
                maxBoxVoxels,
              })
            }
          }
        }
      }
      for (const z of seg.nonEmptySlices) {
        if (z < 0 || z >= nz) {
          boundsIssues.push({
            segmentId: seg.segmentId,
            reason: "SLICE_INDEX_OUT_OF_BOUNDS",
            zIndex: z,
            nz,
          })
          break
        }
      }
      if (voxelVolumeMm3 > 0) {
        const expectedMm3 = seg.voxelCount * voxelVolumeMm3
        const tolMm3 = Math.max(1e-2, expectedMm3 * 1e-4)
        if (Math.abs(seg.volumeMm3 - expectedMm3) > tolMm3) {
          boundsIssues.push({
            segmentId: seg.segmentId,
            reason: "VOLUME_MM3_MISMATCH",
            declaredVolumeMm3: seg.volumeMm3,
            expectedVolumeMm3: Number(expectedMm3.toFixed(6)),
          })
        }
      }
    }
    const boundsPassed = boundsIssues.length === 0
    checks.push({
      checkId: "chk-bounds",
      kind: "bounds",
      passed: boundsPassed,
      message: boundsPassed
        ? `All ${segPayload.segments.length} segment bounding boxes, slices, and voxel-to-volume ratios are within grid bounds.`
        : `Bounds check failed with ${boundsIssues.length} issue(s).`,
      details: {
        segmentCount: segPayload.segments.length,
        ...(boundsIssues.length > 0 ? { issues: boundsIssues } : {}),
      },
    })

    // 4. overlap-consistency check
    const segById = new Map(segPayload.segments.map((s) => [s.segmentId, s]))
    const overlapIssues: Array<Record<string, unknown>> = []
    for (const ov of segPayload.overlapSummary) {
      const segA = segById.get(ov.segmentIds[0])
      const segB = segById.get(ov.segmentIds[1])
      if (!segA || !segB) {
        overlapIssues.push({
          segmentIds: ov.segmentIds,
          reason: "UNKNOWN_OVERLAP_SEGMENT",
        })
        continue
      }
      const maxPossible = Math.min(segA.voxelCount, segB.voxelCount)
      if (ov.overlapVoxelCount > maxPossible) {
        overlapIssues.push({
          segmentIds: ov.segmentIds,
          reason: "OVERLAP_EXCEEDS_SEGMENT_VOXELS",
          overlapVoxelCount: ov.overlapVoxelCount,
          maxPossible,
        })
      }
    }
    const overlapPassed = overlapIssues.length === 0
    checks.push({
      checkId: "chk-overlap-consistency",
      kind: "overlap-consistency",
      passed: overlapPassed,
      message: overlapPassed
        ? `Overlap metadata consistent across ${segPayload.overlapSummary.length} recorded segment pair(s).`
        : `Overlap consistency check failed with ${overlapIssues.length} issue(s).`,
      details: {
        overlapPairCount: segPayload.overlapSummary.length,
        ...(overlapIssues.length > 0 ? { issues: overlapIssues } : {}),
      },
    })

    // 5. mask-digest & independent recount check
    const {
      contentHash,
      recomputedObjectDigests,
      recomputedLogicalDigests,
    } = computeSegmentationContentHash(segPayload)
    const digestIssues: Array<Record<string, unknown>> = []
    let independentWorkerRecountVerified = false

    const allHaveFullSlices = segPayload.segments.every(
      (s) => s.sliceDigestsSha256.length === nz,
    )
    for (const seg of segPayload.segments) {
      const expectedLogical = recomputedLogicalDigests.get(seg.segmentId)
      if (expectedLogical !== null && expectedLogical !== undefined) {
        if (expectedLogical !== seg.logicalMaskSha256) {
          digestIssues.push({
            segmentId: seg.segmentId,
            reason: "LOGICAL_DIGEST_METADATA_MISMATCH",
            declared: seg.logicalMaskSha256,
            recomputed: expectedLogical,
          })
        }
        const expectedObj = recomputedObjectDigests.get(seg.segmentId)
        if (expectedObj && expectedObj !== seg.objectDigestSha256) {
          digestIssues.push({
            segmentId: seg.segmentId,
            reason: "OBJECT_DIGEST_METADATA_MISMATCH",
            declared: seg.objectDigestSha256,
            recomputed: expectedObj,
          })
        }
      }
    }
    if (allHaveFullSlices && segPayload.contentDigestSha256 !== contentHash) {
      digestIssues.push({
        reason: "COLLECTION_CONTENT_DIGEST_MISMATCH",
        declared: segPayload.contentDigestSha256,
        recomputed: contentHash,
      })
    }

    if (
      options?.historyWorkerAdapter &&
      gridValid &&
      assetIntegrityPassed &&
      digestIssues.length === 0
    ) {
      const workerSegs = segPayload.segments.map((seg) =>
        buildReviewWorkerSegmentInput(store, seg),
      )
      const workerRes = await options.historyWorkerAdapter.executeHistoryDiff(
        {
          regularGrid: grid,
          fromSegments: workerSegs,
          toSegments: workerSegs,
          emitPatches: false,
          verifyMasks: true,
          allowedInputRoot: store.paths.assetsRootDir,
        },
        { signal },
      )
      if (!workerRes.ok) {
        digestIssues.push({
          reason: "WORKER_RECOUNT_FAILED",
          code: workerRes.error.code,
          message: sanitizePublicMessage(
            workerRes.error.message,
            "Worker mask recount verification failed.",
          ),
        })
      } else {
        independentWorkerRecountVerified = true
        const recountedById = new Map(
          workerRes.result.segments.map((entry) => [entry.segmentId, entry]),
        )
        for (const seg of segPayload.segments) {
          const recounted = recountedById.get(seg.segmentId)
          if (!recounted) {
            digestIssues.push({
              segmentId: seg.segmentId,
              reason: "RECOUNT_SEGMENT_MISSING",
            })
            continue
          }
          if (recounted.voxelCountAfter !== seg.voxelCount) {
            digestIssues.push({
              segmentId: seg.segmentId,
              reason: "RECOUNT_VOXEL_MISMATCH",
              declaredVoxelCount: seg.voxelCount,
              recountedVoxelCount: recounted.voxelCountAfter,
            })
          }
          if (recounted.afterDigestSha256 !== seg.logicalMaskSha256) {
            digestIssues.push({
              segmentId: seg.segmentId,
              reason: "RECOUNT_LOGICAL_DIGEST_MISMATCH",
              declaredDigest: seg.logicalMaskSha256,
              recountedDigest: recounted.afterDigestSha256,
            })
          }
          if (
            recounted.afterObjectDigestSha256 !== seg.objectDigestSha256 &&
            recounted.afterDigestSha256 !== seg.objectDigestSha256
          ) {
            digestIssues.push({
              segmentId: seg.segmentId,
              reason: "RECOUNT_OBJECT_DIGEST_MISMATCH",
              declaredObjectDigest: seg.objectDigestSha256,
              recountedObjectDigest: recounted.afterObjectDigestSha256,
            })
          }
        }
      }
    }

    const maskDigestPassed = digestIssues.length === 0
    checks.push({
      checkId: "chk-mask-digest",
      kind: "mask-digest",
      passed: maskDigestPassed,
      message: maskDigestPassed
        ? independentWorkerRecountVerified
          ? `Whole-collection contentHash and independent worker voxel/digest recount verified across all ${segPayload.segments.length} segments.`
          : `Whole-collection contentHash and per-object digest metadata verified across all ${segPayload.segments.length} segments.`
        : `Mask digest / independent recount verification failed with ${digestIssues.length} issue(s).`,
      details: {
        contentHash,
        segmentCount: segPayload.segments.length,
        independentWorkerRecountVerified,
        ...(digestIssues.length > 0 ? { issues: digestIssues } : {}),
      },
    })

    // 6. pending-jobs check
    const activeJobIds = draftId
      ? store.listActiveJobIdsForDraft(projectId, draftId)
      : store.listActiveJobIdsForArtifact(projectId, candidate.id)
    const pendingJobsPassed = activeJobIds.length === 0
    checks.push({
      checkId: "chk-pending-jobs",
      kind: "pending-jobs",
      passed: pendingJobsPassed,
      message: pendingJobsPassed
        ? "Zero active or unconfirmed jobs pending for candidate."
        : `Found ${activeJobIds.length} active unconfirmed job(s) that must finish before review freeze.`,
      details: {
        activeJobCount: activeJobIds.length,
        ...(activeJobIds.length > 0 ? { activeJobIds } : {}),
      },
    })

    const passed = checks.every((c) => c.passed)
    const validationId = `val-${randomUUID().replaceAll("-", "").slice(0, 16)}`
    const verifiedAt = nowFn()

    const report = store.saveValidationReport(
      ValidationReportSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        validationId,
        workspaceId,
        projectId,
        candidate,
        contentHash,
        passed,
        checks,
        verifiedAt,
        engineVersion: CORE_ENGINE_VERSION,
      }),
    )

    return { report, segPayload, contentHash, voxelVolumeMm3 }
  }

  // --- 1. review.validateCandidate ---
  registry.register<
    ReviewValidateCandidateInput,
    ReviewValidateCandidateOutput
  >({
    id: "review.validateCandidate",
    version: "1.0.0",
    description:
      "Runs independent spatial grid, CAS asset integrity, bounds, overlap consistency, per-object mask digest/voxel recount, and pending-job validation on a pinned segmentation candidate, persisting an immutable ValidationReport.",
    inputSchema: ReviewValidateCandidateInputSchema,
    outputSchema: ReviewValidateCandidateOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as { candidate?: unknown; draftId?: unknown }
      assertRevisionOwnedByProject(
        resolveStore,
        workspaceId,
        projectId,
        rawObj.candidate,
        "Candidate segmentation",
      )
      const store = resolveStore(workspaceId)
      if (typeof rawObj.draftId === "string" && projectId !== undefined) {
        const parsedDraft = SafeIdSchema.safeParse(rawObj.draftId)
        if (parsedDraft.success) {
          const draft = store.getDraft(parsedDraft.data)
          if (draft && draft.projectId !== projectId) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Draft "${draft.draftId}" does not belong to project "${projectId}".`,
              { details: { draftId: draft.draftId, projectId } },
            )
          }
        }
      }
      const parsedCandidate = ArtifactRefSchema.safeParse(rawObj.candidate)
      if (parsedCandidate.success) {
        assertCandidateSegmentsAuthorized(
          principal,
          store,
          projectId,
          parsedCandidate.data,
        )
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "review.validateCandidate" requires a projectId.',
        )
      }

      const projectId = ctx.projectId
      const { report } = await runAndPersistCandidateValidation({
        store: ctx.store,
        workspaceId: ctx.workspaceId,
        projectId,
        candidate: input.candidate,
        draftId: input.draftId,
        signal: ctx.signal,
      })

      return ReviewValidateCandidateOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId,
        validationId: report.validationId,
        candidate: report.candidate,
        contentHash: report.contentHash,
        passed: report.passed,
        report,
      })
    },
  })

  // --- 2. draft.submitReview ---
  registry.register<DraftSubmitReviewInput, DraftSubmitReviewOutput>({
    id: "draft.submitReview",
    version: "1.0.0",
    description:
      "Atomically freezes an open draft head into an immutable pending ReviewRequest capturing draft, base, nullable baseApproved, candidate, canonical contentHash, independent validation report, and per-object/per-slice baseline diff.",
    inputSchema: DraftSubmitReviewInputSchema,
    outputSchema: DraftSubmitReviewOutputSchema,
    mode: "sync",
    effect: "submit-review",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as {
        draftId?: unknown
        expectedCandidate?: unknown
        validationId?: unknown
        commentGrantId?: unknown
        verificationId?: unknown
        verificationEvidence?: unknown
      }
      assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "draft.submitReview",
        operationKind: "write",
        rawCommentGrantId: rawObj.commentGrantId,
        rawDraftId: rawObj.draftId,
      })
      const store = resolveStore(workspaceId)

      assertRevisionOwnedByProject(
        resolveStore,
        workspaceId,
        projectId,
        rawObj.expectedCandidate,
        "Expected candidate segmentation",
      )

      const candidateRefsToCheck: ArtifactRef[] = []
      const parsedCandidate = ArtifactRefSchema.safeParse(
        rawObj.expectedCandidate,
      )
      if (parsedCandidate.success) {
        candidateRefsToCheck.push(parsedCandidate.data)
      }

      if (typeof rawObj.draftId === "string" && projectId !== undefined) {
        const parsedDraft = SafeIdSchema.safeParse(rawObj.draftId)
        if (parsedDraft.success) {
          const draft = store.getDraft(parsedDraft.data)
          if (draft) {
            if (draft.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Draft "${draft.draftId}" does not belong to project "${projectId}".`,
                { details: { draftId: draft.draftId, projectId } },
              )
            }
            const alreadyQueued = candidateRefsToCheck.some(
              (ref) =>
                ref.id === draft.head.id && ref.revision === draft.head.revision,
            )
            if (!alreadyQueued) {
              candidateRefsToCheck.push(draft.head)
            }
          }
        }
      }

      if (typeof rawObj.validationId === "string" && projectId !== undefined) {
        const parsedVal = SafeIdSchema.safeParse(rawObj.validationId)
        if (parsedVal.success) {
          const report = store.getValidationReport(parsedVal.data)
          if (report && report.projectId !== projectId) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Validation report "${report.validationId}" does not belong to project "${projectId}".`,
              { details: { validationId: report.validationId, projectId } },
            )
          }
        }
      }

      const rawVerificationIdsToCheck: string[] = []
      if (typeof rawObj.verificationId === "string") {
        rawVerificationIdsToCheck.push(rawObj.verificationId)
      }
      if (
        rawObj.verificationEvidence !== null &&
        typeof rawObj.verificationEvidence === "object" &&
        typeof (rawObj.verificationEvidence as { verificationId?: unknown })
          .verificationId === "string"
      ) {
        rawVerificationIdsToCheck.push(
          (rawObj.verificationEvidence as { verificationId: string })
            .verificationId,
        )
      }
      if (projectId !== undefined) {
        for (const rawVerId of rawVerificationIdsToCheck) {
          const parsedVer = SafeIdSchema.safeParse(rawVerId)
          if (parsedVer.success) {
            const storedVer = store.getVerificationBundle(parsedVer.data)
            if (storedVer && storedVer.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Verification evidence "${storedVer.verificationId}" does not belong to project "${projectId}".`,
                {
                  details: {
                    reason: "CROSS_PROJECT_VERIFICATION",
                    verificationId: storedVer.verificationId,
                    projectId,
                  },
                },
              )
            }
          }
        }
      }

      for (const candidateRef of candidateRefsToCheck) {
        assertCandidateSegmentsAuthorized(
          principal,
          store,
          projectId,
          candidateRef,
        )
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "draft.submitReview" requires a projectId.',
        )
      }
      if (!ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "draft.submitReview" requires an idempotencyKey.',
        )
      }

      const projectId = ctx.projectId
      const validationId = input.validationId?.trim()
      if (!validationId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Submitting draft "${input.draftId}" for review requires a passed validationId from review.validateCandidate.`,
          {
            details: {
              reason: "VALIDATION_REQUIRED",
              draftId: input.draftId,
              expectedCandidate: input.expectedCandidate,
            },
            suggestions: [
              `Run review.validateCandidate on ${input.expectedCandidate.id}@${input.expectedCandidate.revision} and pass the returned validationId to draft.submitReview.`,
            ],
          },
        )
      }

      // Pre-flight checks before computing diff (all invariants are re-verified inside SQLite BEGIN IMMEDIATE!)
      const draft = ctx.store.getDraft(input.draftId)
      if (!draft) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Draft "${input.draftId}" does not exist.`,
          { details: { draftId: input.draftId } },
        )
      }
      if (draft.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Draft "${input.draftId}" does not belong to project "${projectId}".`,
          { details: { draftId: input.draftId, projectId } },
        )
      }
      if (draft.status !== "open") {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Draft "${draft.draftId}" has status "${draft.status}" and cannot be submitted for review.`,
          {
            details: {
              reason: "DRAFT_NOT_OPEN",
              draftId: draft.draftId,
              status: draft.status,
            },
            suggestions: [
              "Open a new draft via draft.create to make further edits or start a new review submission.",
            ],
          },
        )
      }
      if (
        draft.head.id !== input.expectedCandidate.id ||
        draft.head.revision !== input.expectedCandidate.revision
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Draft "${draft.draftId}" head is ${draft.head.id}@${draft.head.revision}, expected ${input.expectedCandidate.id}@${input.expectedCandidate.revision}.`,
          {
            details: {
              reason: "STALE_DRAFT_HEAD",
              draftId: draft.draftId,
              expectedCandidate: input.expectedCandidate,
              currentHead: draft.head,
            },
            suggestions: [
              "Inspect the latest draft head via draft.inspect, validate it, and submit against the current head.",
            ],
          },
        )
      }

      resolveAndEnforceEditGrantScope({
        store: ctx.store,
        principal: ctx.principal,
        projectId,
        operationId: "draft.submitReview",
        inputCommentGrantId: input.commentGrantId,
        draftCommentGrantId: draft.commentGrantId ?? undefined,
        targetArtifactId: draft.artifactId,
      })

      const activeJobIds = ctx.store.listActiveJobIdsForDraft(
        projectId,
        draft.draftId,
      )
      if (activeJobIds.length > 0) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Draft "${draft.draftId}" has ${activeJobIds.length} active unconfirmed job(s) and cannot be frozen for review yet.`,
          {
            retryable: true,
            details: {
              reason: "PENDING_OPERATIONS",
              draftId: draft.draftId,
              activeJobIds,
            },
            suggestions: [
              "Wait for active draft jobs (such as checkpoint compaction or async edits) to complete before submitting for review.",
            ],
          },
        )
      }

      const candidateLoaded = loadPinnedSegmentationForProject(
        ctx.store,
        projectId,
        input.expectedCandidate,
      )
      const { contentHash } = computeSegmentationContentHash(
        candidateLoaded.segPayload,
      )

      if (
        input.expectedContentHash !== undefined &&
        input.expectedContentHash.toLowerCase() !== contentHash
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Expected contentHash "${input.expectedContentHash}" does not match candidate ${input.expectedCandidate.id}@${input.expectedCandidate.revision} contentHash "${contentHash}".`,
          {
            details: {
              reason: "DIGEST_MISMATCH",
              draftId: draft.draftId,
              candidate: input.expectedCandidate,
              expectedContentHash: input.expectedContentHash,
              actualContentHash: contentHash,
            },
            suggestions: [
              "Re-run review.validateCandidate on the candidate revision to retrieve its authoritative contentHash.",
            ],
          },
        )
      }

      const validationReport = ctx.store.getValidationReport(validationId)
      if (!validationReport) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Validation report "${validationId}" does not exist.`,
          {
            details: {
              reason: "VALIDATION_NOT_FOUND",
              draftId: draft.draftId,
              validationId,
            },
            suggestions: [
              `Run review.validateCandidate on ${input.expectedCandidate.id}@${input.expectedCandidate.revision} first.`,
            ],
          },
        )
      }
      if (
        validationReport.workspaceId !== ctx.workspaceId ||
        validationReport.projectId !== projectId
      ) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Validation report "${validationId}" does not belong to project "${projectId}".`,
          { details: { validationId, projectId } },
        )
      }
      if (!validationReport.passed) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Validation report "${validationId}" failed validation and cannot authorize review submission.`,
          {
            details: {
              reason: "VALIDATION_FAILED",
              draftId: draft.draftId,
              validationId,
              failedChecks: validationReport.checks
                .filter((c) => !c.passed)
                .map((c) => ({
                  checkId: c.checkId,
                  kind: c.kind,
                  message: c.message,
                })),
            },
            suggestions: [
              "Fix all failing validation checks and re-run review.validateCandidate before submitting.",
            ],
          },
        )
      }
      if (
        validationReport.candidate.id !== input.expectedCandidate.id ||
        validationReport.candidate.revision !== input.expectedCandidate.revision ||
        validationReport.contentHash !== contentHash
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Validation report "${validationId}" is bound to ${validationReport.candidate.id}@${validationReport.candidate.revision} (${validationReport.contentHash}), not ${input.expectedCandidate.id}@${input.expectedCandidate.revision} (${contentHash}).`,
          {
            details: {
              reason: "VALIDATION_MISMATCH",
              draftId: draft.draftId,
              validationId,
              expectedCandidate: input.expectedCandidate,
              reportCandidate: validationReport.candidate,
              actualContentHash: contentHash,
              reportContentHash: validationReport.contentHash,
            },
            suggestions: [
              `Run review.validateCandidate on ${input.expectedCandidate.id}@${input.expectedCandidate.revision} to obtain a matching validationId.`,
            ],
          },
        )
      }

      // Compute exact per-object & per-slice diff against comparisonBaseline = baseApproved ?? base
      const comparisonBaseline: ArtifactRef = draft.baseApproved ?? draft.base

      // --- Mandatory Verification-Before-Submit Gate (MS-41 / OBS-02.b AC3) ---
      let resolvedVerification: VerificationEvidenceBundle | undefined
      const verificationExplicitlyRequested =
        input.verificationId !== undefined ||
        input.verificationEvidence !== undefined ||
        input.requireVerificationEvidence === true

      const buildVerificationFillInSpec = (
        actionRequired: "complete_verification" | "rebuild_verification",
        pillarsNeeded: readonly (typeof VERIFICATION_PILLAR_NAMES)[number][],
        bundleId?: string,
        volumeRef?: ArtifactRef,
      ) => ({
        operationId: "observation.bundle" as const,
        mode: "verification" as const,
        ...(actionRequired === "complete_verification" && bundleId
          ? { fillInForBundleId: bundleId }
          : {}),
        volume: volumeRef ?? candidateLoaded.segPayload.targetVolume,
        segmentation: input.expectedCandidate,
        baselineSegmentation: comparisonBaseline,
        draftId: draft.draftId,
        frameId: candidateLoaded.segPayload.regularGrid.spatial.frameId,
        verificationPillars: [...pillarsNeeded],
      })

      const throwGateFailure = (
        evidenceForError: VerificationEvidenceBundle,
        gate: Extract<
          ReturnType<typeof evaluateVerificationEvidenceGate>,
          { ok: false }
        >,
      ): never => {
        const pillarsNeeded =
          gate.actionRequired === "rebuild_verification"
            ? [...VERIFICATION_PILLAR_NAMES]
            : [
                ...new Set([
                  ...gate.missingVerificationItems,
                  ...gate.failedVerificationItems,
                ]),
              ]
        throw new CoreStoreError(gate.code, gate.message, {
          details: {
            reason: gate.reason,
            draftId: draft.draftId,
            verificationId: evidenceForError.verificationId,
            ...(evidenceForError.draftId !== undefined
              ? { verifiedDraftId: evidenceForError.draftId }
              : {}),
            verifiedCandidate: evidenceForError.candidate,
            currentCandidate: input.expectedCandidate,
            verifiedBaseline: evidenceForError.baseline,
            currentBaseline: comparisonBaseline,
            missingVerificationItems: gate.missingVerificationItems,
            failedVerificationItems: gate.failedVerificationItems,
            actionRequired: gate.actionRequired,
            fillInSpec: buildVerificationFillInSpec(
              gate.actionRequired,
              pillarsNeeded,
              evidenceForError.bundleId,
              evidenceForError.volume,
            ),
          },
          suggestions: [
            gate.actionRequired === "rebuild_verification"
              ? `Candidate, baseline, or draft binding changed. Rebuild complete verification via observation.bundle(mode="verification") on ${input.expectedCandidate.id}@${input.expectedCandidate.revision}.`
              : `Fill missing verification pillar(s) (${pillarsNeeded.join(", ")}) on ${input.expectedCandidate.id}@${input.expectedCandidate.revision} via observation.bundle(mode="verification") and resubmit.`,
          ],
        })
      }

      if (input.verificationId !== undefined) {
        const storedVer = ctx.store.getVerificationBundle(input.verificationId)
        if (!storedVer) {
          throw new CoreStoreError(
            "VERIFICATION_EVIDENCE_INCOMPLETE",
            `Verification evidence "${input.verificationId}" does not exist. Complete verification via observation.bundle(mode="verification") before submitting.`,
            {
              details: {
                reason: "VERIFICATION_NOT_FOUND",
                verificationId: input.verificationId,
                draftId: draft.draftId,
                missingVerificationItems: [...VERIFICATION_PILLAR_NAMES],
                failedVerificationItems: [],
                actionRequired: "complete_verification",
                fillInSpec: buildVerificationFillInSpec(
                  "complete_verification",
                  VERIFICATION_PILLAR_NAMES,
                ),
              },
              suggestions: [
                `Run observation.bundle(mode="verification") on ${input.expectedCandidate.id}@${input.expectedCandidate.revision} before calling draft.submitReview.`,
              ],
            },
          )
        }
        if (storedVer.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Verification evidence "${input.verificationId}" does not belong to project "${projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_VERIFICATION",
                verificationId: input.verificationId,
                projectId,
              },
            },
          )
        }
        const storedDraftId = storedVer.draftId ?? storedVer.evidence.draftId
        if (storedDraftId !== undefined && storedDraftId !== draft.draftId) {
          throw new CoreStoreError(
            "VERIFICATION_EVIDENCE_STALE",
            `Verification evidence "${input.verificationId}" is bound to draft "${storedDraftId}", not target draft "${draft.draftId}". Rebuild verification evidence on draft "${draft.draftId}" before submitting.`,
            {
              details: {
                reason: "DRAFT_MISMATCH",
                draftId: draft.draftId,
                verifiedDraftId: storedDraftId,
                verificationId: input.verificationId,
                missingVerificationItems: [],
                failedVerificationItems: [],
                actionRequired: "rebuild_verification",
                fillInSpec: buildVerificationFillInSpec(
                  "rebuild_verification",
                  VERIFICATION_PILLAR_NAMES,
                  storedVer.bundleId,
                  storedVer.evidence.volume,
                ),
              },
              suggestions: [
                `Run observation.bundle(mode="verification", draftId="${draft.draftId}") on ${input.expectedCandidate.id}@${input.expectedCandidate.revision}.`,
              ],
            },
          )
        }
        resolvedVerification = storedVer.evidence
      } else if (input.verificationEvidence !== undefined) {
        const inlineEv = input.verificationEvidence
        // 1. Evaluate inline payload first so incomplete/stale/cross-draft payloads report exact pillar/staleness errors
        const inlineGate = evaluateVerificationEvidenceGate({
          evidence: inlineEv,
          expectedCandidate: input.expectedCandidate,
          expectedBaseline: comparisonBaseline,
          actualCandidateContentHash: contentHash,
          actualCandidateLogicalDigestSha256:
            candidateLoaded.segPayload.segmentationLogicalDigestSha256,
          expectedFrameId:
            candidateLoaded.segPayload.regularGrid.spatial.frameId,
          expectedDraftId: draft.draftId,
        })
        if (!inlineGate.ok) {
          throwGateFailure(inlineEv, inlineGate)
        }

        // 2. B1 Authenticity Guard: NEVER trust an untrusted inline verificationEvidence without Core-persisted backing!
        const storedVer = ctx.store.getVerificationBundle(
          inlineEv.verificationId,
        )
        if (!storedVer) {
          throw new CoreStoreError(
            "VERIFICATION_EVIDENCE_INCOMPLETE",
            `Inline verification evidence "${inlineEv.verificationId}" is not backed by an authoritative Core-persisted verification record and cannot authorize review submission.`,
            {
              details: {
                reason: "UNTRUSTED_OR_UNKNOWN_VERIFICATION_EVIDENCE",
                verificationId: inlineEv.verificationId,
                draftId: draft.draftId,
                missingVerificationItems: [...VERIFICATION_PILLAR_NAMES],
                failedVerificationItems: [],
                actionRequired: "complete_verification",
                fillInSpec: buildVerificationFillInSpec(
                  "complete_verification",
                  VERIFICATION_PILLAR_NAMES,
                ),
              },
              suggestions: [
                `Generate authoritative verification evidence via observation.bundle(mode="verification") on ${input.expectedCandidate.id}@${input.expectedCandidate.revision} and pass its verificationId.`,
              ],
            },
          )
        }
        if (storedVer.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Verification evidence "${inlineEv.verificationId}" does not belong to project "${projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_VERIFICATION",
                verificationId: inlineEv.verificationId,
                projectId,
              },
            },
          )
        }
        const storedDraftId = storedVer.draftId ?? storedVer.evidence.draftId
        if (storedDraftId !== undefined && storedDraftId !== draft.draftId) {
          throw new CoreStoreError(
            "VERIFICATION_EVIDENCE_STALE",
            `Verification evidence "${inlineEv.verificationId}" is bound to draft "${storedDraftId}", not target draft "${draft.draftId}". Rebuild verification evidence on draft "${draft.draftId}" before submitting.`,
            {
              details: {
                reason: "DRAFT_MISMATCH",
                draftId: draft.draftId,
                verifiedDraftId: storedDraftId,
                verificationId: inlineEv.verificationId,
                missingVerificationItems: [],
                failedVerificationItems: [],
                actionRequired: "rebuild_verification",
                fillInSpec: buildVerificationFillInSpec(
                  "rebuild_verification",
                  VERIFICATION_PILLAR_NAMES,
                  storedVer.bundleId,
                  storedVer.evidence.volume,
                ),
              },
            },
          )
        }
        if (
          sha256CanonicalJson(inlineEv) !==
          sha256CanonicalJson(storedVer.evidence)
        ) {
          const authGate = evaluateVerificationEvidenceGate({
            evidence: storedVer.evidence,
            expectedCandidate: input.expectedCandidate,
            expectedBaseline: comparisonBaseline,
            actualCandidateContentHash: contentHash,
            actualCandidateLogicalDigestSha256:
              candidateLoaded.segPayload.segmentationLogicalDigestSha256,
            expectedFrameId:
              candidateLoaded.segPayload.regularGrid.spatial.frameId,
            expectedDraftId: draft.draftId,
          })
          throw new CoreStoreError(
            "VERIFICATION_EVIDENCE_INCOMPLETE",
            `Inline verification evidence "${inlineEv.verificationId}" does not match Core's authoritative persisted verification record (tampered payload rejected).`,
            {
              details: {
                reason: "VERIFICATION_EVIDENCE_TAMPERED",
                verificationId: inlineEv.verificationId,
                draftId: draft.draftId,
                missingVerificationItems: authGate.ok
                  ? []
                  : authGate.missingVerificationItems,
                failedVerificationItems: authGate.ok
                  ? []
                  : authGate.failedVerificationItems,
                actionRequired: "rebuild_verification",
                fillInSpec: buildVerificationFillInSpec(
                  "rebuild_verification",
                  VERIFICATION_PILLAR_NAMES,
                  storedVer.bundleId,
                  storedVer.evidence.volume,
                ),
              },
              suggestions: [
                `Pass the unmodified verificationId returned by observation.bundle(mode="verification") or rebuild verification on ${input.expectedCandidate.id}@${input.expectedCandidate.revision}.`,
              ],
            },
          )
        }
        // Always evaluate and persist Core's authoritative record
        resolvedVerification = storedVer.evidence
      } else {
        const latestDraftVer =
          ctx.store.getLatestVerificationBundleForDraftCandidate(
            draft.draftId,
            input.expectedCandidate,
          )
        if (latestDraftVer && latestDraftVer.projectId === projectId) {
          resolvedVerification = latestDraftVer.evidence
        } else if (input.requireVerificationEvidence === true) {
          throw new CoreStoreError(
            "VERIFICATION_EVIDENCE_INCOMPLETE",
            `Submitting draft "${draft.draftId}" requires complete 4-pillar verification evidence (changeScope, spatialMapping, integrity, boundaryCheck).`,
            {
              details: {
                reason: "VERIFICATION_REQUIRED",
                draftId: draft.draftId,
                candidate: input.expectedCandidate,
                baseline: comparisonBaseline,
                missingVerificationItems: [...VERIFICATION_PILLAR_NAMES],
                failedVerificationItems: [],
                actionRequired: "complete_verification",
                fillInSpec: buildVerificationFillInSpec(
                  "complete_verification",
                  VERIFICATION_PILLAR_NAMES,
                ),
              },
              suggestions: [
                `Run observation.bundle(mode="verification") on ${input.expectedCandidate.id}@${input.expectedCandidate.revision} and pass the returned verificationId.`,
              ],
            },
          )
        }
      }

      if (resolvedVerification !== undefined) {
        const gate = evaluateVerificationEvidenceGate({
          evidence: resolvedVerification,
          expectedCandidate: input.expectedCandidate,
          expectedBaseline: comparisonBaseline,
          actualCandidateContentHash: contentHash,
          actualCandidateLogicalDigestSha256:
            candidateLoaded.segPayload.segmentationLogicalDigestSha256,
          expectedFrameId:
            candidateLoaded.segPayload.regularGrid.spatial.frameId,
          expectedDraftId: draft.draftId,
        })
        if (!gate.ok) {
          throwGateFailure(resolvedVerification, gate)
        }
      } else if (verificationExplicitlyRequested) {
        throw new CoreStoreError(
          "VERIFICATION_EVIDENCE_INCOMPLETE",
          `Verification evidence is missing for candidate ${input.expectedCandidate.id}@${input.expectedCandidate.revision}.`,
          {
            details: {
              reason: "VERIFICATION_REQUIRED",
              draftId: draft.draftId,
              missingVerificationItems: [...VERIFICATION_PILLAR_NAMES],
              failedVerificationItems: [],
              actionRequired: "complete_verification",
            },
          },
        )
      }
      const voxelVolumeMm3 = Math.abs(
        computeAffineDeterminant(
          candidateLoaded.segPayload.regularGrid.voxelToWorld,
        ),
      )

      let perSegmentDiffs: ReviewSegmentDiffEntry[]
      let summary: ReviewDiffSummary

      if (
        comparisonBaseline.id === input.expectedCandidate.id &&
        comparisonBaseline.revision === input.expectedCandidate.revision
      ) {
        // Submitting unmodified reference segmentation (e.g., first review when baseApproved === null)
        const empty = buildEmptySegmentDiffs(
          candidateLoaded.segPayload.segments,
          voxelVolumeMm3,
        )
        perSegmentDiffs = empty.perSegmentDiffs
        summary = empty.summary
      } else {
        const baselineLoaded = loadPinnedSegmentationForProject(
          ctx.store,
          projectId,
          comparisonBaseline,
        )
        const baselineById = new Map(
          baselineLoaded.segPayload.segments.map((s) => [s.segmentId, s]),
        )
        const allMasksIdentical =
          baselineLoaded.segPayload.segments.length ===
            candidateLoaded.segPayload.segments.length &&
          candidateLoaded.segPayload.segments.every((seg) => {
            const baseSeg = baselineById.get(seg.segmentId)
            return (
              baseSeg !== undefined &&
              baseSeg.logicalMaskSha256 === seg.logicalMaskSha256
            )
          })

        if (allMasksIdentical) {
          const ordered = [...candidateLoaded.segPayload.segments].sort(
            (a, b) => a.segmentNumber - b.segmentNumber,
          )
          perSegmentDiffs = ordered.map((seg) => {
            const baseSeg = baselineById.get(seg.segmentId)!
            const volBefore = normZero(
              Number((baseSeg.voxelCount * voxelVolumeMm3).toFixed(6)),
            )
            const volAfter = normZero(
              Number((seg.voxelCount * voxelVolumeMm3).toFixed(6)),
            )
            return ReviewSegmentDiffEntrySchema.parse({
              segmentId: seg.segmentId,
              segmentNumber: seg.segmentNumber,
              label: seg.label,
              unchanged: true,
              addedVoxels: 0,
              removedVoxels: 0,
              netDeltaVoxels: 0,
              voxelCountBefore: baseSeg.voxelCount,
              voxelCountAfter: seg.voxelCount,
              volumeBeforeMm3: volBefore,
              volumeAfterMm3: volAfter,
              volumeDeltaMm3: 0,
              volumeDeltaMl: 0,
              changedSlices: [],
              changedBboxIjk: null,
              beforeDigestSha256: baseSeg.logicalMaskSha256,
              afterDigestSha256: seg.logicalMaskSha256,
              beforeObjectDigestSha256: baseSeg.objectDigestSha256,
              afterObjectDigestSha256: seg.objectDigestSha256,
              perSliceDiffs: [],
            })
          })
          summary = summarizeSegmentDiffs(perSegmentDiffs)
        } else {
          if (!options?.historyWorkerAdapter) {
            throw new CoreStoreError(
              "WORKER_UNAVAILABLE",
              "Spatial worker history adapter is not configured to compute review baseline diff.",
              { retryable: true },
            )
          }
          const fromWorkerSegs = baselineLoaded.segPayload.segments.map((seg) =>
            buildReviewWorkerSegmentInput(ctx.store, seg),
          )
          const toWorkerSegs = candidateLoaded.segPayload.segments.map((seg) =>
            buildReviewWorkerSegmentInput(ctx.store, seg),
          )
          const workerRes =
            await options.historyWorkerAdapter.executeHistoryDiff(
              {
                regularGrid: candidateLoaded.segPayload.regularGrid,
                fromSegments: fromWorkerSegs,
                toSegments: toWorkerSegs,
                emitPatches: false,
                verifyMasks: false,
                allowedInputRoot: ctx.store.paths.assetsRootDir,
              },
              { signal: ctx.signal },
            )
          if (!workerRes.ok) {
            throw new CoreStoreError(
              workerRes.error.code,
              workerRes.error.message,
              {
                retryable: workerRes.error.retryable,
                details: workerRes.error.details,
                suggestions: workerRes.error.suggestions,
              },
            )
          }
          perSegmentDiffs = workerRes.result.segments.map((entry) =>
            ReviewSegmentDiffEntrySchema.parse({
              ...entry,
              perSliceDiffs: entry.perSliceDiffs ?? [],
            }),
          )
          summary = summarizeSegmentDiffs(perSegmentDiffs)
        }
      }

      const submitted = ctx.store.submitReviewRequest({
        projectId,
        draftId: draft.draftId,
        expectedCandidate: input.expectedCandidate,
        validationId,
        contentHash,
        expectedContentHash: input.expectedContentHash,
        comparisonBaseline,
        summary,
        perSegmentDiffs,
        ...(resolvedVerification
          ? { verificationEvidence: resolvedVerification }
          : {}),
        reviewId: input.reviewId,
        note: input.note,
        actorId: ctx.principal.actorId,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
      })

      const parsedOutput = DraftSubmitReviewOutputSchema.parse(submitted.output)
      return {
        kind: "sync-with-receipt",
        output: parsedOutput,
        receipt: submitted.receipt,
        replayed: submitted.replayed,
      }
    },
  })

  // --- 3. review.inspect ---
  registry.register<ReviewInspectInput, ReviewInspectOutput>({
    id: "review.inspect",
    version: "1.0.0",
    description:
      "Inspects an immutable ReviewRequest by reviewId, returning its frozen metadata, validation report, per-object & optional per-slice diff, review events, live currentApprovedHead, and isBaselineStale indicator.",
    inputSchema: ReviewInspectInputSchema,
    outputSchema: ReviewInspectOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as { reviewId?: unknown }
      if (typeof rawObj.reviewId !== "string" || projectId === undefined) return
      const parsedId = SafeIdSchema.safeParse(rawObj.reviewId)
      if (!parsedId.success) return
      const store = resolveStore(workspaceId)
      const review = store.getReviewRequest(parsedId.data)
      if (!review) return
      if (review.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Review request "${review.reviewId}" does not belong to project "${projectId}".`,
          { details: { reviewId: review.reviewId, projectId } },
        )
      }
      assertPrincipalSegmentsAuthorized(
        principal,
        review.perSegmentDiffs.map((s) => s.segmentId),
      )
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "review.inspect" requires a projectId.',
        )
      }
      const review = ctx.store.getReviewRequest(input.reviewId)
      if (!review) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Review request "${input.reviewId}" does not exist.`,
          { details: { reviewId: input.reviewId } },
        )
      }
      if (review.projectId !== ctx.projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Review request "${input.reviewId}" does not belong to project "${ctx.projectId}".`,
          { details: { reviewId: input.reviewId, projectId: ctx.projectId } },
        )
      }

      const currentApprovedHead = ctx.store.getApprovedHead(review.artifactId)
      const isBaselineStale = computeIsBaselineStale(
        review.baseApproved,
        currentApprovedHead,
      )
      const isCurrentApprovedHead =
        review.status === "approved" &&
        currentApprovedHead !== null &&
        currentApprovedHead.id === review.candidate.id &&
        currentApprovedHead.revision === review.candidate.revision
      const events = ctx.store.listReviewEvents(review.reviewId)
      const projectedReview = projectReviewSliceBreakdown(
        review,
        input.includeSliceBreakdown ?? true,
      )

      return ReviewInspectOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        review: projectedReview,
        currentApprovedHead,
        isBaselineStale,
        isCurrentApprovedHead,
        events,
      })
    },
  })

  // --- 4. review.list ---
  registry.register<ReviewListInput, ReviewListOutput>({
    id: "review.list",
    version: "1.0.0",
    description:
      "Lists review requests in the authorized project, optionally filtered by status, artifactId, or draftId.",
    inputSchema: ReviewListInputSchema,
    outputSchema: ReviewListOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as { draftId?: unknown; artifactId?: unknown }
      if (projectId === undefined) return
      const store = resolveStore(workspaceId)
      if (typeof rawObj.draftId === "string") {
        const parsedDraft = SafeIdSchema.safeParse(rawObj.draftId)
        if (parsedDraft.success) {
          const draft = store.getDraft(parsedDraft.data)
          if (draft && draft.projectId !== projectId) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Draft "${draft.draftId}" does not belong to project "${projectId}".`,
              { details: { draftId: draft.draftId, projectId } },
            )
          }
        }
      }
      if (typeof rawObj.artifactId === "string") {
        const parsedArtifact = SafeIdSchema.safeParse(rawObj.artifactId)
        if (parsedArtifact.success) {
          const artifact = store.getArtifact(parsedArtifact.data)
          if (artifact && artifact.projectId !== projectId) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Artifact "${artifact.id}" does not belong to project "${projectId}".`,
              { details: { artifactId: artifact.id, projectId } },
            )
          }
        }
      }
      const allowedSegments = getPrincipalAllowedSegments(principal)
      if (allowedSegments !== null) {
        const parsedArtifactId =
          typeof rawObj.artifactId === "string"
            ? SafeIdSchema.safeParse(rawObj.artifactId)
            : null
        const parsedDraftId =
          typeof rawObj.draftId === "string"
            ? SafeIdSchema.safeParse(rawObj.draftId)
            : null
        const reviews = store.listReviewRequests({
          projectId,
          ...(parsedArtifactId?.success
            ? { artifactId: parsedArtifactId.data }
            : {}),
          ...(parsedDraftId?.success ? { draftId: parsedDraftId.data } : {}),
        })
        for (const rev of reviews) {
          assertPrincipalSegmentsAuthorized(
            principal,
            rev.perSegmentDiffs.map((s) => s.segmentId),
          )
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "review.list" requires a projectId.',
        )
      }
      const items = ctx.store.listReviewRequests({
        projectId: ctx.projectId,
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.artifactId !== undefined
          ? { artifactId: input.artifactId }
          : {}),
        ...(input.draftId !== undefined ? { draftId: input.draftId } : {}),
      })
      return ReviewListOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        totalCount: items.length,
        items,
      })
    },
  })

  // --- 5. review.approve (MS-35 / REV-01.b) ---
  registry.register<ReviewApproveInput, ReviewApproveOutput>({
    id: "review.approve",
    version: "1.0.0",
    description:
      "Atomically validates human reviewer identity, self-review policy, pending status, candidate revision, canonical contentHash, passed validation report, and expectedBaseApproved CAS against approved_heads (including null for first approval), advancing approvedHead and recording an immutable verdict.",
    inputSchema: ReviewApproveInputSchema,
    outputSchema: ReviewApproveOutputSchema,
    mode: "sync",
    effect: "review",
    permissions: [SERVICE_PERMISSIONS.REVIEW_APPROVE],
    idempotencyRequired: true,
    projectScoped: true,
    isAdvertisedForPrincipal: (principal) => isHumanPrincipal(principal),
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      // D06 & D03 Step 1: Strictly block non-human principals BEFORE idempotency replay!
      assertHumanReviewerPrincipal(principal, "review.approve")

      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as {
        reviewId?: unknown
        expectedCandidate?: unknown
        expectedBaseApproved?: unknown
        validationId?: unknown
        explicitSelfReview?: unknown
      }
      const store = resolveStore(workspaceId)

      assertRevisionOwnedByProject(
        resolveStore,
        workspaceId,
        projectId,
        rawObj.expectedCandidate,
        "Expected candidate segmentation",
      )
      if (
        rawObj.expectedBaseApproved !== null &&
        rawObj.expectedBaseApproved !== undefined
      ) {
        assertRevisionOwnedByProject(
          resolveStore,
          workspaceId,
          projectId,
          rawObj.expectedBaseApproved,
          "Expected baseApproved segmentation",
        )
      }
      if (typeof rawObj.validationId === "string" && projectId !== undefined) {
        const parsedVal = SafeIdSchema.safeParse(rawObj.validationId)
        if (parsedVal.success) {
          const report = store.getValidationReport(parsedVal.data)
          if (report && report.projectId !== projectId) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Validation report "${report.validationId}" does not belong to project "${projectId}".`,
              { details: { validationId: report.validationId, projectId } },
            )
          }
        }
      }

      if (typeof rawObj.reviewId === "string" && projectId !== undefined) {
        const parsedId = SafeIdSchema.safeParse(rawObj.reviewId)
        if (parsedId.success) {
          const review = store.getReviewRequest(parsedId.data)
          if (review) {
            if (review.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Review request "${review.reviewId}" does not belong to project "${projectId}".`,
                { details: { reviewId: review.reviewId, projectId } },
              )
            }
            assertPrincipalSegmentsAuthorized(
              principal,
              review.perSegmentDiffs.map((s) => s.segmentId),
            )
            assertCandidateSegmentsAuthorized(
              principal,
              store,
              projectId,
              review.candidate,
            )

            // D03/D06: Enforce self-review authorization BEFORE idempotency replay
            const draft = store.getDraft(review.draftId)
            const isSelfReview =
              principal.actorId === review.submittedBy ||
              (draft !== null && principal.actorId === draft.authorId)
            if (isSelfReview) {
              const policy = store.getReviewPolicy(projectId)
              if (
                policy.mode !== "solo-research" ||
                !policy.allowSelfReviewWithExplicitFlag
              ) {
                throw new CoreStoreError(
                  "PERMISSION_DENIED",
                  `Author "${principal.actorId}" cannot self-approve review "${review.reviewId}" while project "${projectId}" is in "${policy.mode}" mode.`,
                  {
                    details: {
                      reason: "SELF_REVIEW_FORBIDDEN",
                      reviewId: review.reviewId,
                      actorId: principal.actorId,
                      submittedBy: review.submittedBy,
                      draftAuthorId: draft?.authorId ?? null,
                      reviewMode: policy.mode,
                      policyVersion: policy.policyVersion,
                    },
                  },
                )
              }
              if (rawObj.explicitSelfReview !== true) {
                throw new CoreStoreError(
                  "PERMISSION_DENIED",
                  `Self-approval of review "${review.reviewId}" in solo-research mode requires explicitSelfReview=true.`,
                  {
                    details: {
                      reason: "EXPLICIT_SELF_REVIEW_REQUIRED",
                      reviewId: review.reviewId,
                      actorId: principal.actorId,
                      reviewMode: policy.mode,
                      policyVersion: policy.policyVersion,
                    },
                  },
                )
              }
            }
          }
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "review.approve" requires a projectId.',
        )
      }
      if (!ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "review.approve" requires an idempotencyKey.',
        )
      }
      assertHumanReviewerPrincipal(ctx.principal, "review.approve")

      const review = ctx.store.getReviewRequest(input.reviewId)
      if (!review) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Review request "${input.reviewId}" does not exist.`,
          { details: { reason: "REVIEW_NOT_FOUND", reviewId: input.reviewId } },
        )
      }
      if (review.projectId !== ctx.projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Review request "${input.reviewId}" does not belong to project "${ctx.projectId}".`,
          { details: { reviewId: input.reviewId, projectId: ctx.projectId } },
        )
      }

      // Independently recompute canonical contentHash of the frozen candidate revision
      const candidateLoaded = loadPinnedSegmentationForProject(
        ctx.store,
        ctx.projectId,
        review.candidate,
      )
      const { contentHash: liveContentHash } = computeSegmentationContentHash(
        candidateLoaded.segPayload,
      )

      // decidedBy / actorId ALWAYS derived from authenticated ctx.principal.actorId
      const approved = ctx.store.approveReviewRequest({
        projectId: ctx.projectId,
        reviewId: input.reviewId,
        expectedCandidate: input.expectedCandidate,
        expectedBaseApproved: input.expectedBaseApproved,
        expectedContentHash: input.expectedContentHash,
        liveContentHash,
        validationId: input.validationId,
        explicitSelfReview: input.explicitSelfReview ?? false,
        reason: input.reason,
        actorId: ctx.principal.actorId,
        actorType: ctx.principal.actorType,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
      })

      const parsedOutput = ReviewApproveOutputSchema.parse(approved.output)
      return {
        kind: "sync-with-receipt",
        output: parsedOutput,
        receipt: approved.receipt,
        replayed: approved.replayed,
      }
    },
  })

  // --- 6. review.reject (MS-35 / REV-01.b) ---
  registry.register<ReviewRejectInput, ReviewRejectOutput>({
    id: "review.reject",
    version: "1.0.0",
    description:
      "Atomically rejects a pending ReviewRequest with a mandatory human-readable rationale, appending an immutable review_event while leaving approved_heads completely unchanged.",
    inputSchema: ReviewRejectInputSchema,
    outputSchema: ReviewRejectOutputSchema,
    mode: "sync",
    effect: "review",
    permissions: [SERVICE_PERMISSIONS.REVIEW_REJECT],
    idempotencyRequired: true,
    projectScoped: true,
    isAdvertisedForPrincipal: (principal) => isHumanPrincipal(principal),
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      assertHumanReviewerPrincipal(principal, "review.reject")

      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as {
        reviewId?: unknown
        expectedCandidate?: unknown
      }
      const store = resolveStore(workspaceId)
      assertRevisionOwnedByProject(
        resolveStore,
        workspaceId,
        projectId,
        rawObj.expectedCandidate,
        "Expected candidate segmentation",
      )
      if (typeof rawObj.reviewId === "string" && projectId !== undefined) {
        const parsedId = SafeIdSchema.safeParse(rawObj.reviewId)
        if (parsedId.success) {
          const review = store.getReviewRequest(parsedId.data)
          if (review) {
            if (review.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Review request "${review.reviewId}" does not belong to project "${projectId}".`,
                { details: { reviewId: review.reviewId, projectId } },
              )
            }
            assertPrincipalSegmentsAuthorized(
              principal,
              review.perSegmentDiffs.map((s) => s.segmentId),
            )
            assertCandidateSegmentsAuthorized(
              principal,
              store,
              projectId,
              review.candidate,
            )
          }
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "review.reject" requires a projectId.',
        )
      }
      if (!ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "review.reject" requires an idempotencyKey.',
        )
      }
      assertHumanReviewerPrincipal(ctx.principal, "review.reject")

      const rejected = ctx.store.rejectReviewRequest({
        projectId: ctx.projectId,
        reviewId: input.reviewId,
        reason: input.reason,
        expectedCandidate: input.expectedCandidate,
        expectedContentHash: input.expectedContentHash,
        actorId: ctx.principal.actorId,
        actorType: ctx.principal.actorType,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
      })

      const parsedOutput = ReviewRejectOutputSchema.parse(rejected.output)
      return {
        kind: "sync-with-receipt",
        output: parsedOutput,
        receipt: rejected.receipt,
        replayed: rejected.replayed,
      }
    },
  })

  // --- 7. review.adoptToDraft (MS-35 / REV-01.b) ---
  registry.register<ReviewAdoptToDraftInput, ReviewAdoptToDraftOutput>({
    id: "review.adoptToDraft",
    version: "1.0.0",
    description:
      "Opens a new open draft from the live approvedHead (or specified base) recording adoptedFromReviewId provenance so a researcher can selectively adopt edits and submit a brand-new complete candidate for review without mutating approved_heads.",
    inputSchema: ReviewAdoptToDraftInputSchema,
    outputSchema: ReviewAdoptToDraftOutputSchema,
    mode: "sync",
    effect: "draft-write",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as {
        reviewId?: unknown
        base?: unknown
        adoptedSegmentIds?: unknown
      }
      const store = resolveStore(workspaceId)
      assertRevisionOwnedByProject(
        resolveStore,
        workspaceId,
        projectId,
        rawObj.base,
        "Base segmentation",
      )
      if (typeof rawObj.reviewId === "string" && projectId !== undefined) {
        const parsedId = SafeIdSchema.safeParse(rawObj.reviewId)
        if (parsedId.success) {
          const review = store.getReviewRequest(parsedId.data)
          if (review) {
            if (review.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Review request "${review.reviewId}" does not belong to project "${projectId}".`,
                { details: { reviewId: review.reviewId, projectId } },
              )
            }
            const segsToCheck = Array.isArray(rawObj.adoptedSegmentIds)
              ? rawObj.adoptedSegmentIds.filter(
                  (v): v is string => typeof v === "string",
                )
              : review.perSegmentDiffs.map((s) => s.segmentId)
            assertPrincipalSegmentsAuthorized(principal, segsToCheck)
          }
        }
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "review.adoptToDraft" requires a projectId.',
        )
      }
      if (!ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "review.adoptToDraft" requires an idempotencyKey.',
        )
      }

      const adopted = ctx.store.adoptReviewToDraft({
        projectId: ctx.projectId,
        reviewId: input.reviewId,
        base: input.base,
        draftId: input.draftId,
        adoptedSegmentIds: input.adoptedSegmentIds,
        note: input.note,
        actorId: ctx.principal.actorId,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
      })

      const parsedOutput = ReviewAdoptToDraftOutputSchema.parse(adopted.output)
      return {
        kind: "sync-with-receipt",
        output: parsedOutput,
        receipt: adopted.receipt,
        replayed: adopted.replayed,
      }
    },
  })

  // --- 8. review.getApprovedHead (MS-35 / REV-01.b) ---
  registry.register<ReviewGetApprovedHeadInput, ReviewGetApprovedHeadOutput>({
    id: "review.getApprovedHead",
    version: "1.0.0",
    description:
      "Queries the live approvedHead pointer (null when unapproved reference), project review policy, and full chronological approval history distinguishing past verdicts from the current approved revision.",
    inputSchema: ReviewGetApprovedHeadInputSchema,
    outputSchema: ReviewGetApprovedHeadOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as { artifactId?: unknown }
      if (typeof rawObj.artifactId !== "string" || projectId === undefined) {
        return
      }
      const parsedId = SafeIdSchema.safeParse(rawObj.artifactId)
      if (!parsedId.success) return
      const store = resolveStore(workspaceId)
      const artifact = store.getArtifact(parsedId.data)
      if (!artifact) return
      if (artifact.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Artifact "${artifact.id}" does not belong to project "${projectId}".`,
          { details: { artifactId: artifact.id, projectId } },
        )
      }
      const approvedHead = store.getApprovedHead(artifact.id)
      const refToCheck: ArtifactRef = approvedHead ?? {
        id: artifact.id,
        revision: artifact.latestRevision,
      }
      assertCandidateSegmentsAuthorized(
        principal,
        store,
        projectId,
        refToCheck,
      )
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "review.getApprovedHead" requires a projectId.',
        )
      }
      const artifact = ctx.store.getArtifact(input.artifactId)
      if (!artifact) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Artifact "${input.artifactId}" does not exist.`,
          { details: { artifactId: input.artifactId } },
        )
      }
      if (artifact.projectId !== ctx.projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Artifact "${artifact.id}" does not belong to project "${ctx.projectId}".`,
          { details: { artifactId: artifact.id, projectId: ctx.projectId } },
        )
      }
      const approvedRecord = ctx.store.getApprovedHeadRecord(artifact.id)
      const approvedHead = approvedRecord?.artifactRef ?? null
      const policy = ctx.store.getReviewPolicy(ctx.projectId)
      const approvalHistory = ctx.store.listApprovalHistory(
        ctx.projectId,
        artifact.id,
      )
      const importProvenance = ctx.store.getProjectImportProvenance(
        ctx.projectId,
      )
      const sourceApprovedReference =
        importProvenance?.sourceReferenceRevisions.find(
          (ref) => ref.localArtifactId === artifact.id,
        ) ?? null

      return ReviewGetApprovedHeadOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        artifactId: artifact.id,
        status: approvedHead !== null ? "approved" : "unapproved-reference",
        approvedHead,
        approvedRecord,
        latestRevision: artifact.latestRevision,
        policy,
        approvalHistory,
        ...(sourceApprovedReference
          ? {
              localApprovalStatus: sourceApprovedReference.localApprovalStatus,
              sourceApprovedReference,
            }
          : {}),
      })
    },
  })

  // --- 9. review.setPolicy (MS-35 / REV-01.b) ---
  registry.register<ReviewSetPolicyInput, ReviewSetPolicyOutput>({
    id: "review.setPolicy",
    version: "1.0.0",
    description:
      "Configures the project's review policy ('multi-reviewer' default vs 'solo-research' explicit self-review mode), bumping policyVersion monotonically and recording an audit event. Strictly restricted to human workspace administrators.",
    inputSchema: ReviewSetPolicyInputSchema,
    outputSchema: ReviewSetPolicyOutputSchema,
    mode: "sync",
    effect: "workspace-admin",
    permissions: [SERVICE_PERMISSIONS.WORKSPACE_ADMIN],
    idempotencyRequired: true,
    projectScoped: true,
    isAdvertisedForPrincipal: (principal) => isHumanPrincipal(principal),
    assertAuthorized: ({ principal }) => {
      assertHumanReviewerPrincipal(principal, "review.setPolicy")
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "review.setPolicy" requires a projectId.',
        )
      }
      if (!ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "review.setPolicy" requires an idempotencyKey.',
        )
      }
      assertHumanReviewerPrincipal(ctx.principal, "review.setPolicy")

      const updated = ctx.store.setReviewPolicy({
        projectId: ctx.projectId,
        mode: input.mode,
        actorId: ctx.principal.actorId,
        actorType: ctx.principal.actorType,
        idempotencyKey: ctx.idempotencyKey,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
      })

      const parsedOutput = ReviewSetPolicyOutputSchema.parse(updated.output)
      return {
        kind: "sync-with-receipt",
        output: parsedOutput,
        receipt: updated.receipt,
        replayed: updated.replayed,
      }
    },
  })

  // --- 10. review.submitAsIs (MS-55 / PROJ-02.b, Plan §5.5 & §5.6 #5) ---
  registry.register<ReviewSubmitAsIsInput, ReviewSubmitAsIsOutput>({
    id: "review.submitAsIs",
    version: "1.0.0",
    description:
      "Validates and submits an unmodified local reference segmentation revision (e.g., an imported source-approved revision whose local approvedHead is null) for local review without requiring artificial edits.",
    inputSchema: ReviewSubmitAsIsInputSchema,
    outputSchema: ReviewSubmitAsIsOutputSchema,
    mode: "sync",
    effect: "submit-review",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    assertAuthorized: ({
      principal,
      workspaceId,
      projectId,
      rawInput,
      resolveStore,
    }) => {
      if (rawInput === null || typeof rawInput !== "object") return
      const rawObj = rawInput as { candidate?: unknown }
      assertRevisionOwnedByProject(
        resolveStore,
        workspaceId,
        projectId,
        rawObj.candidate,
        "Candidate segmentation",
      )
      const parsedCandidate = ArtifactRefSchema.safeParse(rawObj.candidate)
      if (parsedCandidate.success) {
        assertCandidateSegmentsAuthorized(
          principal,
          resolveStore(workspaceId),
          projectId,
          parsedCandidate.data,
        )
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "review.submitAsIs" requires a projectId.',
        )
      }
      if (!ctx.idempotencyKey) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "review.submitAsIs" requires an idempotencyKey.',
        )
      }

      const projectId = ctx.projectId
      const loadedCandidate = loadPinnedSegmentationForProject(
        ctx.store,
        projectId,
        input.candidate,
      )

      // B1 Guard 1: Fail closed BEFORE creating any draft if segmentation is already locally approved
      const currentApprovedHead = ctx.store.getApprovedHead(input.candidate.id)
      if (currentApprovedHead !== null) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Segmentation "${input.candidate.id}" already has a local approved head (${currentApprovedHead.id}@${currentApprovedHead.revision}) and cannot be submitted as-is.`,
          {
            details: {
              reason: "ALREADY_LOCALLY_APPROVED",
              candidate: input.candidate,
              currentApprovedHead,
            },
            suggestions: [
              "Open a draft via draft.create and submit via draft.submitReview to propose changes against the current local approved head.",
            ],
          },
        )
      }

      // B1 Guard 2: Fail closed BEFORE creating any draft if candidate is locally modified/derived
      // rather than an unmodified imported reference (or unmodified root reference revision).
      const importProv = ctx.store.getProjectImportProvenance(projectId)
      const sourceRefEntry =
        importProv?.sourceReferenceRevisions.find(
          (r) => r.localArtifactId === input.candidate.id,
        ) ?? null
      if (sourceRefEntry !== null) {
        if (sourceRefEntry.localRevision !== input.candidate.revision) {
          throw new CoreStoreError(
            "REVISION_CONFLICT",
            `Candidate ${input.candidate.id}@${input.candidate.revision} does not match the unmodified imported reference revision (${sourceRefEntry.localArtifactId}@${sourceRefEntry.localRevision}) and cannot be submitted as-is.`,
            {
              details: {
                reason: "CANDIDATE_NOT_IMPORTED_REFERENCE",
                candidate: input.candidate,
                expectedReferenceRevision: sourceRefEntry.localRevision,
              },
              suggestions: [
                "Use draft.submitReview to submit locally edited or non-reference revisions with a full diff against the baseline.",
              ],
            },
          )
        }
      } else if (
        loadedCandidate.revision.parentRevision !== null ||
        loadedCandidate.revision.restoredFrom !== null
      ) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Candidate ${input.candidate.id}@${input.candidate.revision} is a locally modified or restored revision and cannot be submitted as-is.`,
          {
            details: {
              reason: "CANDIDATE_IS_LOCALLY_MODIFIED",
              candidate: input.candidate,
              parentRevision: loadedCandidate.revision.parentRevision,
              restoredFrom: loadedCandidate.revision.restoredFrom,
            },
            suggestions: [
              "Use draft.submitReview to submit locally edited or restored revisions with a full diff against the baseline.",
            ],
          },
        )
      }

      const { report, segPayload, contentHash, voxelVolumeMm3 } =
        await runAndPersistCandidateValidation({
          store: ctx.store,
          workspaceId: ctx.workspaceId,
          projectId,
          candidate: input.candidate,
          signal: ctx.signal,
        })

      if (!report.passed) {
        throw new CoreStoreError(
          "REVISION_CONFLICT",
          `Candidate ${input.candidate.id}@${input.candidate.revision} failed validation and cannot be submitted as-is.`,
          {
            details: {
              reason: "VALIDATION_FAILED",
              validationId: report.validationId,
              candidate: input.candidate,
              failedChecks: report.checks
                .filter((c) => !c.passed)
                .map((c) => ({
                  checkId: c.checkId,
                  kind: c.kind,
                  message: c.message,
                })),
            },
          },
        )
      }

      const comparisonBaseline: ArtifactRef = input.candidate
      let perSegmentDiffs: ReviewSegmentDiffEntry[]
      let summary: ReviewDiffSummary

      if (
        comparisonBaseline.id === input.candidate.id &&
        comparisonBaseline.revision === input.candidate.revision
      ) {
        const empty = buildEmptySegmentDiffs(
          segPayload.segments,
          voxelVolumeMm3 > 0
            ? voxelVolumeMm3
            : Math.abs(computeAffineDeterminant(segPayload.regularGrid.voxelToWorld)),
        )
        perSegmentDiffs = empty.perSegmentDiffs
        summary = empty.summary
      } else {
        if (!options?.historyWorkerAdapter) {
          throw new CoreStoreError(
            "WORKER_UNAVAILABLE",
            "Spatial worker history adapter is not configured to compute review baseline diff.",
            { retryable: true },
          )
        }
        const baselineLoaded = loadPinnedSegmentationForProject(
          ctx.store,
          projectId,
          comparisonBaseline,
        )
        const fromWorkerSegs = baselineLoaded.segPayload.segments.map((seg) =>
          buildReviewWorkerSegmentInput(ctx.store, seg),
        )
        const toWorkerSegs = segPayload.segments.map((seg) =>
          buildReviewWorkerSegmentInput(ctx.store, seg),
        )
        const workerRes =
          await options.historyWorkerAdapter.executeHistoryDiff(
            {
              regularGrid: segPayload.regularGrid,
              fromSegments: fromWorkerSegs,
              toSegments: toWorkerSegs,
              emitPatches: false,
              verifyMasks: false,
              allowedInputRoot: ctx.store.paths.assetsRootDir,
            },
            { signal: ctx.signal },
          )
        if (!workerRes.ok) {
          throw new CoreStoreError(
            workerRes.error.code,
            workerRes.error.message,
            {
              retryable: workerRes.error.retryable,
              details: workerRes.error.details,
              suggestions: workerRes.error.suggestions,
            },
          )
        }
        perSegmentDiffs = workerRes.result.segments.map((entry) =>
          ReviewSegmentDiffEntrySchema.parse({
            ...entry,
            perSliceDiffs: entry.perSliceDiffs ?? [],
          }),
        )
        summary = summarizeSegmentDiffs(perSegmentDiffs)
      }

      // Single-transaction atomic draft creation + review submission (zero orphan open drafts on failure!)
      const draftId =
        input.draftId ?? `draft-${randomUUID().replaceAll("-", "").slice(0, 14)}`
      const submitted = ctx.store.submitReviewRequest({
        projectId,
        draftId,
        expectedCandidate: input.candidate,
        validationId: report.validationId,
        contentHash,
        comparisonBaseline,
        summary,
        perSegmentDiffs,
        reviewId: input.reviewId,
        note: input.note,
        actorId: ctx.principal.actorId,
        idempotencyKey: `asis-submit-${ctx.idempotencyKey}`,
        inputHash: ctx.inputHash,
        operationVersion: "1.0.0",
        createAsIsDraft: { base: input.candidate },
      })

      const submitOut = DraftSubmitReviewOutputSchema.parse(submitted.output)
      return ReviewSubmitAsIsOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId,
        draftId: submitOut.draftId,
        reviewId: submitOut.reviewId,
        validationId: report.validationId,
        candidate: input.candidate,
        comparisonBaseline,
        draft: submitOut.draft,
        review: submitOut.review,
        currentApprovedHead: submitOut.currentApprovedHead,
        isBaselineStale: submitOut.isBaselineStale,
        events: submitOut.events,
      })
    },
  })

  return registry
}
