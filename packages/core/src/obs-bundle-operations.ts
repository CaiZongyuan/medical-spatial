import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { performance } from "node:perf_hooks"
import {
  type ApiError,
  type ArtifactRef,
  ArtifactRefSchema,
  type AssetRef,
  type AuthPrincipal,
  DEFAULT_GEOMETRY_TOLERANCE_MM,
  DEFAULT_MAX_OBSERVATION_PIXELS,
  DEFAULT_MAX_OBSERVATION_SCALE_FACTOR,
  DEFAULT_MAX_SAMPLE_POINTS,
  DEFAULT_MAX_SAMPLE_ROI_VOXELS,
  HistoryDiffOutputSchema,
  ImageCropOutputSchema,
  ImageMontageOutputSchema,
  ImageOverviewOutputSchema,
  ImageSampleOutputSchema,
  ImageSliceOutputSchema,
  type MaskBboxXYZHalfOpen,
  type ObservationBudgetCounters,
  type ObservationBundleFillInSpec,
  type ObservationBundleInput,
  ObservationBundleInputSchema,
  type ObservationBundleItemInput,
  type ObservationBundleItemKind,
  type ObservationBundleItemResult,
  type ObservationBundleMissingItem,
  type ObservationBundleMode,
  type ObservationBundleOutput,
  ObservationBundleOutputSchema,
  type ObservationPlane,
  type ObservationResolvedAnchor,
  type ObservationRunAccounting,
  type RegularGrid,
  type ResearchRunObservationRef,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SafeIdSchema,
  SegmentationOverlayOutputSchema,
  type SegmentationSegmentRecord,
  type Vec3,
  VERIFICATION_PILLAR_NAMES,
  type VerificationBoundaryCheckPillar,
  type VerificationChangeScopePillar,
  type VerificationEvidenceBundle,
  VerificationEvidenceBundleSchema,
  type VerificationIntegrityPillar,
  type VerificationPillarName,
  type VerificationSegmentChangeSummary,
  type VerificationSpatialMappingPillar,
  type WorkerHistorySegmentInput,
  type WorkerObsSegmentSpec,
  sanitizePublicMessage,
} from "@medical-spatial/contracts"
import { compareGrids } from "@medical-spatial/spatial"
import { sha256CanonicalJson } from "./canonical.js"
import { CoreStoreError } from "./errors.js"
import type { HistoryWorkerAdapter } from "./history-operations.js"
import {
  DEFAULT_ANCHOR_ROI_SIZE_PX,
  type LoadedSegmentationForObs,
  type LoadedVolumeForObs,
  type ObservationBudgetConfig,
  type ObservationWorkerAdapter,
  assertScaleBudget,
  assertVolumeAndSegmentationGridMatch,
  authorizeObservationInAuthHook,
  buildIndependentObservationViewState,
  buildNarrowingErrorSpec,
  buildReconstructionRecipe,
  commitRenderedSliceObservation,
  estimatePlaneDims,
  loadPinnedSegmentationForObservation,
  loadPinnedVolumeForObservation,
  makeObservationId,
  preflightRunObservationBudget,
  resolveDisplayAliases,
  resolveEffectiveObservationPrincipal,
  selectAuthorizedSegmentsForObservation,
  withEphemeralObsOutputDir,
} from "./obs-operations.js"
import type { OperationRegistry } from "./operation-registry.js"
import { computeSegmentationContentHash } from "./review-operations.js"
import { loadPinnedSegmentationForProject } from "./seg-operations.js"
import {
  assertSegmentsAllowedForPrincipal,
  getPrincipalAllowedSegments,
} from "./segment-scope.js"
import {
  CORE_ENGINE_VERSION,
  type StoredVerificationBundleRecord,
  type WorkspaceStore,
} from "./store.js"

const BUNDLE_ITEM_OPERATION_VERSION = "1.0.0" as const
const VERIFICATION_CHANGE_SCOPE_ITEM_ID = "verify-change-scope" as const
const VERIFICATION_SPATIAL_MAPPING_ITEM_ID = "verify-spatial-mapping" as const
const VERIFICATION_INTEGRITY_ITEM_ID = "verify-integrity" as const
const VERIFICATION_BOUNDARY_CHECK_ITEM_ID = "verify-boundary-check" as const

export interface ObservationBundleFaultHooks {
  readonly shouldFailItem?: (ctx: {
    readonly bundleId: string
    readonly itemId: string
    readonly operationId: ObservationBundleItemKind
    readonly index: number
    readonly attemptMode: ObservationBundleMode
  }) => ApiError | null | undefined
}

export interface ObservationBundleOperationsOptions {
  readonly observationWorkerAdapter?: ObservationWorkerAdapter
  readonly historyWorkerAdapter?: HistoryWorkerAdapter
  readonly budgets?: ObservationBudgetConfig
  readonly getFaultHooks?: () => ObservationBundleFaultHooks | undefined
  readonly now?: () => string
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

function voxelCenterToWorldLPS(grid: RegularGrid, voxel: Vec3): Vec3 {
  const m = grid.voxelToWorld
  return [
    normZero(m[0] * voxel[0] + m[1] * voxel[1] + m[2] * voxel[2] + m[3]),
    normZero(m[4] * voxel[0] + m[5] * voxel[1] + m[6] * voxel[2] + m[7]),
    normZero(m[8] * voxel[0] + m[9] * voxel[1] + m[10] * voxel[2] + m[11]),
  ]
}

function planeMappingFromGrid(
  grid: RegularGrid,
  plane: ObservationPlane,
  sliceIndex: number,
): {
  readonly widthPx: number
  readonly heightPx: number
  readonly originLPS: Vec3
  readonly stepULPS: Vec3
  readonly stepVLPS: Vec3
} {
  const [nx, ny, nz] = grid.dimensionsXYZ
  const m = grid.voxelToWorld
  if (plane === "axial") {
    const z = Math.max(0, Math.min(nz - 1, sliceIndex))
    return {
      widthPx: nx,
      heightPx: ny,
      originLPS: voxelCenterToWorldLPS(grid, [0, 0, z]),
      stepULPS: [normZero(m[0]), normZero(m[4]), normZero(m[8])],
      stepVLPS: [normZero(m[1]), normZero(m[5]), normZero(m[9])],
    }
  }
  if (plane === "coronal") {
    const y = Math.max(0, Math.min(ny - 1, sliceIndex))
    return {
      widthPx: nx,
      heightPx: nz,
      originLPS: voxelCenterToWorldLPS(grid, [0, y, 0]),
      stepULPS: [normZero(m[0]), normZero(m[4]), normZero(m[8])],
      stepVLPS: [normZero(m[2]), normZero(m[6]), normZero(m[10])],
    }
  }
  const x = Math.max(0, Math.min(nx - 1, sliceIndex))
  return {
    widthPx: ny,
    heightPx: nz,
    originLPS: voxelCenterToWorldLPS(grid, [x, 0, 0]),
    stepULPS: [normZero(m[1]), normZero(m[5]), normZero(m[9])],
    stepVLPS: [normZero(m[2]), normZero(m[6]), normZero(m[10])],
  }
}

function buildWorkerHistorySegmentInput(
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

function refEquals(a: ArtifactRef, b: ArtifactRef): boolean {
  return a.id === b.id && a.revision === b.revision
}

function bboxOutsideRoi(
  bbox: MaskBboxXYZHalfOpen,
  roi: MaskBboxXYZHalfOpen,
): boolean {
  return (
    bbox[0] < roi[0] ||
    bbox[1] > roi[1] ||
    bbox[2] < roi[2] ||
    bbox[3] > roi[3] ||
    bbox[4] < roi[4] ||
    bbox[5] > roi[5]
  )
}

function checkSegmentGridBounds(
  segments: readonly SegmentationSegmentRecord[],
  grid: RegularGrid,
): { readonly outOfGridBoundsCount: number; readonly issues: string[] } {
  const [nx, ny, nz] = grid.dimensionsXYZ
  let outOfGridBoundsCount = 0
  const issues: string[] = []
  for (const seg of segments) {
    if (seg.voxelCount > 0 && seg.bboxIjk) {
      const [x0, x1, y0, y1, z0, z1] = seg.bboxIjk
      if (
        x0 < 0 ||
        x1 > nx ||
        x1 <= x0 ||
        y0 < 0 ||
        y1 > ny ||
        y1 <= y0 ||
        z0 < 0 ||
        z1 > nz ||
        z1 <= z0
      ) {
        outOfGridBoundsCount += 1
        issues.push(
          `Segment "${seg.segmentId}" bboxIjk [${seg.bboxIjk.join(",")}] exceeds grid [${nx},${ny},${nz}].`,
        )
      }
    }
    for (const z of seg.nonEmptySlices) {
      if (z < 0 || z >= nz) {
        outOfGridBoundsCount += 1
        issues.push(
          `Segment "${seg.segmentId}" slice index ${z} is outside [0, ${nz}).`,
        )
        break
      }
    }
  }
  return { outOfGridBoundsCount, issues }
}

function checkCandidateIntegrity(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly baselineRef: ArtifactRef
  readonly candidateRef: ArtifactRef
  readonly candidateLoaded: ReturnType<typeof loadPinnedSegmentationForProject>
  readonly baselineLoaded: ReturnType<typeof loadPinnedSegmentationForProject>
}): {
  readonly pillar: VerificationIntegrityPillar
  readonly contentHash: string
} {
  const { store, baselineRef, candidateRef, candidateLoaded, baselineLoaded } =
    params
  const { contentHash, recomputedLogicalDigests } =
    computeSegmentationContentHash(candidateLoaded.segPayload)
  const issues: string[] = []
  let assetsVerified = true

  for (const seg of candidateLoaded.segPayload.segments) {
    if (!seg.checkpointIndex.empty) {
      if (!seg.checkpointAssetId) {
        assetsVerified = false
        issues.push(
          `Non-empty segment "${seg.segmentId}" is missing checkpointAssetId.`,
        )
      } else {
        const resolved = store.getAssetDiskPath(seg.checkpointAssetId)
        if (!resolved || !existsSync(resolved.diskPath)) {
          assetsVerified = false
          issues.push(
            `Checkpoint asset "${seg.checkpointAssetId}" for segment "${seg.segmentId}" is missing.`,
          )
        }
      }
    }
    const expectedLogical = recomputedLogicalDigests.get(seg.segmentId)
    if (
      expectedLogical !== null &&
      expectedLogical !== undefined &&
      expectedLogical !== seg.logicalMaskSha256
    ) {
      assetsVerified = false
      issues.push(
        `Segment "${seg.segmentId}" logicalMaskSha256 does not match recomputed slice digest manifest.`,
      )
    }
  }

  const gridCmp = compareGrids(
    baselineLoaded.segPayload.regularGrid,
    candidateLoaded.segPayload.regularGrid,
    DEFAULT_GEOMETRY_TOLERANCE_MM,
  )
  const baselineAncestryVerified =
    baselineRef.id === candidateRef.id &&
    candidateRef.revision >= baselineRef.revision &&
    gridCmp.sameFrame &&
    gridCmp.sameDimensions &&
    gridCmp.maxAffineDiffMm <= DEFAULT_GEOMETRY_TOLERANCE_MM
  if (!baselineAncestryVerified) {
    issues.push(
      `Baseline ancestry check failed between ${baselineRef.id}@${baselineRef.revision} and ${candidateRef.id}@${candidateRef.revision}.`,
    )
  }

  const ok = assetsVerified && baselineAncestryVerified && issues.length === 0
  return {
    contentHash,
    pillar: {
      status: ok ? "ok" : "failed",
      candidateContentHash: contentHash,
      candidateLogicalDigestSha256:
        candidateLoaded.segPayload.segmentationLogicalDigestSha256,
      segmentDigests: candidateLoaded.segPayload.segments.map((s) => ({
        segmentId: s.segmentId,
        logicalMaskSha256: s.logicalMaskSha256,
        objectDigestSha256: s.objectDigestSha256,
        voxelCount: s.voxelCount,
      })),
      assetsVerified,
      baselineAncestryVerified,
      ...(issues.length > 0 ? { issues } : {}),
    },
  }
}

/**
 * Automatically builds and persists a deterministic 4-pillar VerificationEvidenceBundle
 * immediately after a candidate draft write (`annotation.applyStroke`,
 * `annotation.applyContour`, `segmentation.applyPatch`).
 */
export function buildAndPersistAutoPostWriteVerification(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly draftId: string
  readonly baseline: ArtifactRef
  readonly candidate: ArtifactRef
  readonly volume?: ArtifactRef
  readonly plane: ObservationPlane
  readonly sliceIndex: number
  readonly addedVoxels: number
  readonly removedVoxels: number
  readonly changedSlices: readonly number[]
  readonly changedSegmentIds: readonly string[]
  readonly changedBboxIjk?: MaskBboxXYZHalfOpen | null
  readonly roiIjk?: MaskBboxXYZHalfOpen | null
  readonly allowedSegmentIds?: readonly string[] | null
  readonly now?: () => string
}): VerificationEvidenceBundle {
  const nowStr = (params.now ?? (() => new Date().toISOString()))()
  const candidateLoaded = loadPinnedSegmentationForProject(
    params.store,
    params.projectId,
    params.candidate,
  )
  const baselineLoaded = loadPinnedSegmentationForProject(
    params.store,
    params.projectId,
    params.baseline,
  )
  const grid = candidateLoaded.segPayload.regularGrid
  const voxelVolumeMm3 = Math.abs(computeAffineDeterminant(grid.voxelToWorld))

  const baselineById = new Map(
    baselineLoaded.segPayload.segments.map((s) => [s.segmentId, s]),
  )
  let totalAdded = 0
  let totalRemoved = 0
  let totalUnchanged = 0
  let netVolumeDeltaMm3 = 0
  const changedSliceSet = new Set<number>(params.changedSlices)
  const perSegmentDiffs: VerificationSegmentChangeSummary[] = []

  for (const candSeg of candidateLoaded.segPayload.segments) {
    const baseSeg = baselineById.get(candSeg.segmentId)
    const beforeVoxels = baseSeg?.voxelCount ?? 0
    const afterVoxels = candSeg.voxelCount
    const isChanged =
      !baseSeg || baseSeg.logicalMaskSha256 !== candSeg.logicalMaskSha256
    const netDelta = afterVoxels - beforeVoxels
    const segAdded =
      isChanged && params.changedSegmentIds.includes(candSeg.segmentId)
        ? Math.max(params.addedVoxels, Math.max(0, netDelta))
        : Math.max(0, netDelta)
    const segRemoved =
      isChanged && params.changedSegmentIds.includes(candSeg.segmentId)
        ? Math.max(params.removedVoxels, Math.max(0, -netDelta))
        : Math.max(0, -netDelta)
    const segUnchanged = Math.max(0, Math.min(beforeVoxels, afterVoxels))
    const segVolDeltaMm3 = normZero(
      Number((netDelta * voxelVolumeMm3).toFixed(6)),
    )

    totalAdded += segAdded
    totalRemoved += segRemoved
    totalUnchanged += segUnchanged
    netVolumeDeltaMm3 += segVolDeltaMm3

    const segChangedSlices: number[] = []
    if (isChanged) {
      const nz = grid.dimensionsXYZ[2]
      for (let z = 0; z < nz; z += 1) {
        if (
          baseSeg &&
          baseSeg.sliceDigestsSha256.length === nz &&
          candSeg.sliceDigestsSha256.length === nz
        ) {
          if (baseSeg.sliceDigestsSha256[z] !== candSeg.sliceDigestsSha256[z]) {
            segChangedSlices.push(z)
            changedSliceSet.add(z)
          }
        }
      }
      if (segChangedSlices.length === 0 && params.changedSlices.length > 0) {
        for (const z of params.changedSlices) {
          segChangedSlices.push(z)
        }
      }
    }

    perSegmentDiffs.push({
      segmentId: candSeg.segmentId,
      segmentNumber: candSeg.segmentNumber,
      label: candSeg.label,
      unchanged: !isChanged,
      addedVoxels: segAdded,
      removedVoxels: segRemoved,
      netDeltaVoxels: netDelta,
      volumeDeltaMm3: segVolDeltaMm3,
      changedSlices: [...new Set(segChangedSlices)].sort((a, b) => a - b),
      changedBboxIjk: isChanged ? candSeg.bboxIjk : null,
    })
  }

  const allChangedSlices = [...changedSliceSet].sort((a, b) => a - b)
  const affectedSliceRange: [number, number] | null =
    allChangedSlices.length > 0
      ? [allChangedSlices[0], allChangedSlices[allChangedSlices.length - 1]]
      : null

  const changeScope: VerificationChangeScopePillar = {
    status: "ok",
    affectedSliceRange,
    changedSlices: allChangedSlices,
    addedVoxels: totalAdded,
    removedVoxels: totalRemoved,
    unchangedVoxels: totalUnchanged,
    netDeltaVoxels: totalAdded - totalRemoved,
    volumeDeltaMm3: normZero(Number(netVolumeDeltaMm3.toFixed(6))),
    volumeDeltaMl: normZero(Number((netVolumeDeltaMm3 / 1000).toFixed(6))),
    perSegmentDiffs,
  }

  const gridCmp = compareGrids(
    baselineLoaded.segPayload.regularGrid,
    grid,
    DEFAULT_GEOMETRY_TOLERANCE_MM,
  )
  const regularGridMatch =
    gridCmp.sameFrame &&
    gridCmp.sameDimensions &&
    gridCmp.maxAffineDiffMm <= DEFAULT_GEOMETRY_TOLERANCE_MM
  const mapping = planeMappingFromGrid(grid, params.plane, params.sliceIndex)
  const spatialMapping: VerificationSpatialMappingPillar = {
    status: regularGridMatch ? "ok" : "failed",
    frameId: grid.spatial.frameId,
    regularGridMatch,
    maxAffineDiffMm: normZero(gridCmp.maxAffineDiffMm),
    plane: params.plane,
    sliceIndex: params.sliceIndex,
    originLPS: mapping.originLPS,
    stepULPS: mapping.stepULPS,
    stepVLPS: mapping.stepVLPS,
    widthPx: mapping.widthPx,
    heightPx: mapping.heightPx,
  }

  const { contentHash, pillar: integrity } = checkCandidateIntegrity({
    store: params.store,
    projectId: params.projectId,
    baselineRef: params.baseline,
    candidateRef: params.candidate,
    candidateLoaded,
    baselineLoaded,
  })
  const baselineHash = computeSegmentationContentHash(
    baselineLoaded.segPayload,
  ).contentHash

  const boundsCheck = checkSegmentGridBounds(
    candidateLoaded.segPayload.segments,
    grid,
  )
  const boundaryIssues = [...boundsCheck.issues]
  let unauthorizedSegmentCount = 0
  let outOfRoiVoxelCount = 0
  if (params.allowedSegmentIds && params.allowedSegmentIds.length > 0) {
    const allowedSet = new Set(params.allowedSegmentIds)
    for (const segId of params.changedSegmentIds) {
      if (!allowedSet.has(segId)) {
        unauthorizedSegmentCount += 1
        boundaryIssues.push(
          `Changed segment "${segId}" is outside authorized segment scope.`,
        )
      }
    }
  }
  if (params.roiIjk) {
    if (
      params.changedBboxIjk &&
      bboxOutsideRoi(params.changedBboxIjk, params.roiIjk)
    ) {
      outOfRoiVoxelCount += Math.max(
        1,
        params.addedVoxels + params.removedVoxels,
      )
      boundaryIssues.push(
        `Changed bbox [${params.changedBboxIjk.join(",")}] extends outside authorized roiIjk [${params.roiIjk.join(",")}].`,
      )
    } else if (
      params.changedSlices.some(
        (z) => z < params.roiIjk![4] || z >= params.roiIjk![5],
      )
    ) {
      outOfRoiVoxelCount += Math.max(
        1,
        params.addedVoxels + params.removedVoxels,
      )
      boundaryIssues.push(
        `Changed slices [${params.changedSlices.join(",")}] extend outside authorized roiIjk z-range [${params.roiIjk[4]},${params.roiIjk[5]}).`,
      )
    }
  }
  const boundaryOk =
    outOfRoiVoxelCount === 0 &&
    boundsCheck.outOfGridBoundsCount === 0 &&
    unauthorizedSegmentCount === 0
  const boundaryCheck: VerificationBoundaryCheckPillar = {
    status: boundaryOk ? "ok" : "failed",
    outOfRoiVoxelCount,
    outOfGridBoundsCount: boundsCheck.outOfGridBoundsCount,
    unauthorizedSegmentCount,
    roiIjk: params.roiIjk ?? null,
    checkedSegmentIds: [...params.changedSegmentIds],
    ...(boundaryIssues.length > 0 ? { issues: boundaryIssues } : {}),
  }

  const failedPillars: VerificationPillarName[] = []
  if (changeScope.status !== "ok") failedPillars.push("changeScope")
  if (spatialMapping.status !== "ok") failedPillars.push("spatialMapping")
  if (integrity.status !== "ok") failedPillars.push("integrity")
  if (boundaryCheck.status !== "ok") failedPillars.push("boundaryCheck")

  const verificationId = `ver-${randomUUID().replaceAll("-", "").slice(0, 16)}`
  const evidence = VerificationEvidenceBundleSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    verificationId,
    draftId: params.draftId,
    ...(params.volume ? { volume: params.volume } : {}),
    baseline: params.baseline,
    baselineContentHash: baselineHash,
    candidate: params.candidate,
    candidateContentHash: contentHash,
    candidateDigestSha256:
      candidateLoaded.segPayload.segmentationLogicalDigestSha256,
    status: failedPillars.length === 0 ? "complete" : "failed",
    generatedAt: nowStr,
    pillars: {
      changeScope,
      spatialMapping,
      integrity,
      boundaryCheck,
    },
    missingPillars: [],
    failedPillars,
  })

  params.store.saveVerificationBundle({
    workspaceId: params.store.workspaceId,
    projectId: params.projectId,
    verificationId,
    draftId: params.draftId,
    evidence,
    createdAt: nowStr,
  })

  return evidence
}

function estimateItemFramesAndPixels(
  item: ObservationBundleItemInput,
  volGrid: RegularGrid,
): { readonly frames: number; readonly pixels: number } {
  if (item.kind === "image.overview") {
    const planeDims = estimatePlaneDims(volGrid, item.plane)
    const estDownsample =
      item.downsampleFactor ??
      (Math.max(planeDims.width, planeDims.height) > 256
        ? Math.min(
            16,
            Math.ceil(Math.max(planeDims.width, planeDims.height) / 256),
          )
        : Math.min(planeDims.width, planeDims.height) >= 4
          ? 2
          : 1)
    const w = Math.max(
      1,
      Math.round((planeDims.width / estDownsample) * item.providerDownsampleScale),
    )
    const h = Math.max(
      1,
      Math.round((planeDims.height / estDownsample) * item.providerDownsampleScale),
    )
    return { frames: 1, pixels: w * h }
  }
  if (item.kind === "image.montage") {
    const tileCount = item.sliceIndices?.length ?? item.count ?? 1
    const planeDims = estimatePlaneDims(volGrid, item.plane)
    const display = resolveDisplayAliases(item)
    const effScale = display.scaleFactor / item.downsampleFactor
    const tileW = Math.max(
      1,
      Math.round(
        (item.crop
          ? item.crop.uRange[1] - item.crop.uRange[0]
          : (item.sizePx?.[0] ?? planeDims.width)) *
          effScale *
          item.providerDownsampleScale,
      ),
    )
    const tileH = Math.max(
      1,
      Math.round(
        (item.crop
          ? item.crop.vRange[1] - item.crop.vRange[0]
          : (item.sizePx?.[1] ?? planeDims.height)) *
          effScale *
          item.providerDownsampleScale,
      ),
    )
    const cols =
      item.columns ?? Math.max(1, Math.ceil(Math.sqrt(Math.max(1, tileCount))))
    const rows =
      item.rows ?? Math.max(1, Math.ceil(Math.max(1, tileCount) / cols))
    const totalW =
      cols * tileW + Math.max(0, cols - 1) * item.gutterPx
    const totalH =
      rows * tileH + Math.max(0, rows - 1) * item.gutterPx
    return { frames: tileCount, pixels: totalW * totalH }
  }
  if (item.kind === "image.crop") {
    const planeDims = estimatePlaneDims(volGrid, item.plane)
    const display = resolveDisplayAliases(item)
    const effScale = display.scaleFactor / item.downsampleFactor
    const sizeW = item.crop
      ? item.crop.uRange[1] - item.crop.uRange[0]
      : (item.sizePx?.[0] ?? DEFAULT_ANCHOR_ROI_SIZE_PX[0])
    const sizeH = item.crop
      ? item.crop.vRange[1] - item.crop.vRange[0]
      : (item.sizePx?.[1] ?? DEFAULT_ANCHOR_ROI_SIZE_PX[1])
    const w = Math.max(
      1,
      Math.round(Math.min(sizeW, planeDims.width) * effScale * item.providerDownsampleScale),
    )
    const h = Math.max(
      1,
      Math.round(Math.min(sizeH, planeDims.height) * effScale * item.providerDownsampleScale),
    )
    const extraPlanes = item.orthogonalPlanes
      ? item.orthogonalPlanes.filter((p) => p !== item.plane).length
      : item.includeOrthogonalPlanes
        ? 2
        : 0
    const frames = 1 + extraPlanes
    return { frames, pixels: w * h * frames }
  }
  if (item.kind === "image.slice" || item.kind === "segmentation.overlay") {
    const planeDims = estimatePlaneDims(volGrid, item.plane)
    const display = resolveDisplayAliases(item)
    const effScale = display.scaleFactor / item.downsampleFactor
    const rawW =
      item.kind === "segmentation.overlay"
        ? item.crop
          ? item.crop.uRange[1] - item.crop.uRange[0]
          : (item.sizePx?.[0] ?? planeDims.width)
        : planeDims.width
    const rawH =
      item.kind === "segmentation.overlay"
        ? item.crop
          ? item.crop.vRange[1] - item.crop.vRange[0]
          : (item.sizePx?.[1] ?? planeDims.height)
        : planeDims.height
    const w = Math.max(
      1,
      Math.round(rawW * effScale * item.providerDownsampleScale),
    )
    const h = Math.max(
      1,
      Math.round(rawH * effScale * item.providerDownsampleScale),
    )
    return { frames: 1, pixels: w * h }
  }
  return { frames: 0, pixels: 0 }
}

function buildCanonicalItemDedupDigest(params: {
  readonly item: ObservationBundleItemInput
  readonly sharedVolume: ArtifactRef
  readonly sharedSegmentation?: ArtifactRef
  readonly sharedBaselineSegmentation?: ArtifactRef
  readonly sharedAnchorLPS?: Vec3
  readonly sharedCommentId?: string
  readonly sharedWindowWidth?: number
  readonly sharedWindowLevel?: number
  readonly effectiveAllowedSegments: readonly string[] | null
  readonly effectiveGrantId: string | null
}): string {
  const { item } = params
  // Strip itemId and stepId so semantically identical requests deduplicate
  const { itemId: _id, stepId: _step, ...rest } = item
  return sha256CanonicalJson({
    operationId: item.kind,
    pinned: {
      volume: params.sharedVolume,
      segmentation: params.sharedSegmentation ?? null,
      baselineSegmentation: params.sharedBaselineSegmentation ?? null,
    },
    sharedDefaults: {
      anchorLPS: params.sharedAnchorLPS ?? null,
      commentId: params.sharedCommentId ?? null,
      windowWidth: params.sharedWindowWidth ?? null,
      windowLevel: params.sharedWindowLevel ?? null,
    },
    authScope: {
      allowedSegments: params.effectiveAllowedSegments
        ? [...params.effectiveAllowedSegments].sort()
        : null,
      commentGrantId: params.effectiveGrantId,
    },
    params: rest,
  })
}

function resolveRequestedCommentAnchor(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly commentId: string
  readonly volGrid: RegularGrid
  readonly effectivePrincipal: AuthPrincipal
}): {
  readonly anchorLPS: Vec3
  readonly plane?: ObservationPlane
  readonly sliceIndex?: number
  readonly sizePx?: [number, number]
} {
  const comment = params.store.getComment(params.commentId)
  if (!comment) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Spatial comment "${params.commentId}" does not exist.`,
      { details: { reason: "COMMENT_NOT_FOUND", commentId: params.commentId } },
    )
  }
  if (comment.projectId !== params.projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Spatial comment "${comment.commentId}" does not belong to project "${params.projectId}".`,
      {
        details: {
          reason: "CROSS_PROJECT_COMMENT",
          commentId: comment.commentId,
          projectId: params.projectId,
        },
      },
    )
  }
  if (comment.segmentIds.length > 0) {
    assertSegmentsAllowedForPrincipal(
      params.effectivePrincipal,
      comment.segmentIds,
      `observe anchor from comment "${comment.commentId}"`,
    )
  }
  if (comment.frameId !== params.volGrid.spatial.frameId) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Comment "${comment.commentId}" frameId "${comment.frameId}" does not match volume frameId "${params.volGrid.spatial.frameId}".`,
      {
        details: {
          reason: "FRAME_ID_MISMATCH",
          commentFrameId: comment.frameId,
          volumeFrameId: params.volGrid.spatial.frameId,
        },
      },
    )
  }
  if (comment.anchor.kind === "point") {
    return { anchorLPS: comment.anchor.pointLPS }
  }
  const poly = comment.anchor.polygonLPS
  let sx = 0
  let sy = 0
  let sz = 0
  for (const v of poly) {
    sx += v[0]
    sy += v[1]
    sz += v[2]
  }
  const n = Math.max(1, poly.length)
  const anchorLPS: Vec3 = [sx / n, sy / n, sz / n]
  const [x0, x1, y0, y1, z0, z1] = comment.anchor.bboxIjk
  const plane = comment.anchor.plane
  const pad = 8
  const spanU =
    plane === "axial" || plane === "coronal" ? x1 - x0 + pad : y1 - y0 + pad
  const spanV =
    plane === "axial" ? y1 - y0 + pad : z1 - z0 + pad
  return {
    anchorLPS,
    plane,
    sliceIndex: comment.anchor.sliceIndex,
    sizePx: [Math.max(8, spanU), Math.max(8, spanV)],
  }
}

export function registerBuiltinObservationBundleOperation(
  registry: OperationRegistry,
  options?: ObservationBundleOperationsOptions,
): OperationRegistry {
  const maxPixels =
    options?.budgets?.maxPixels ?? DEFAULT_MAX_OBSERVATION_PIXELS
  const maxScaleFactor =
    options?.budgets?.maxScaleFactor ?? DEFAULT_MAX_OBSERVATION_SCALE_FACTOR
  const maxSamplePoints =
    options?.budgets?.maxSamplePoints ?? DEFAULT_MAX_SAMPLE_POINTS
  const maxRoiVoxels =
    options?.budgets?.maxRoiVoxels ?? DEFAULT_MAX_SAMPLE_ROI_VOXELS
  const nowFn = options?.now ?? (() => new Date().toISOString())

  registry.register<ObservationBundleInput, ObservationBundleOutput>({
    id: "observation.bundle",
    version: "1.0.0",
    description:
      "Read-only composite observation operation locking shared pinned volume/segmentation revisions, enforcing per-item authorization & budgets, deduplicating identical same-scope sub-items, preserving partial results with same-revision fillInSpec on item failure, and generating 4-pillar verification evidence in verification mode.",
    inputSchema: ObservationBundleInputSchema,
    outputSchema: ObservationBundleOutputSchema,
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
      authorizeObservationInAuthHook({
        principal,
        workspaceId,
        projectId,
        rawInput,
        resolveStore,
        operationId: "observation.bundle",
      })
      if (!projectId || rawInput === null || typeof rawInput !== "object") return
      const store = resolveStore(workspaceId)
      const raw = rawInput as {
        baselineSegmentation?: unknown
        draftId?: unknown
        fillInForBundleId?: unknown
        runId?: unknown
        items?: unknown
      }

      const checkRefProject = (rawRef: unknown, label: string) => {
        const parsed = ArtifactRefSchema.safeParse(rawRef)
        if (!parsed.success) return
        const rev = store.getRevision(parsed.data)
        if (rev && rev.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `${label} ${parsed.data.id}@${parsed.data.revision} does not belong to project "${projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_ARTIFACT",
                projectId,
                artifactId: parsed.data.id,
                revision: parsed.data.revision,
              },
            },
          )
        }
      }

      checkRefProject(raw.baselineSegmentation, "Baseline segmentation")

      if (typeof raw.draftId === "string" && raw.draftId.trim().length > 0) {
        const parsedDraft = SafeIdSchema.safeParse(raw.draftId.trim())
        if (parsedDraft.success) {
          const draft = store.getDraft(parsedDraft.data)
          if (draft && draft.projectId !== projectId) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Draft "${draft.draftId}" does not belong to project "${projectId}".`,
              {
                details: {
                  reason: "CROSS_PROJECT_DRAFT",
                  draftId: draft.draftId,
                  projectId,
                },
              },
            )
          }
        }
      }

      if (
        typeof raw.fillInForBundleId === "string" &&
        raw.fillInForBundleId.trim().length > 0
      ) {
        const parsedBundleId = SafeIdSchema.safeParse(
          raw.fillInForBundleId.trim(),
        )
        if (parsedBundleId.success) {
          const prior = store.getVerificationBundleByBundleId(
            parsedBundleId.data,
          )
          if (prior && prior.projectId !== projectId) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Prior bundle "${parsedBundleId.data}" does not belong to project "${projectId}".`,
              {
                details: {
                  reason: "CROSS_PROJECT_BUNDLE",
                  bundleId: parsedBundleId.data,
                  projectId,
                },
              },
            )
          }
        }
      }

      // Check item-level cross-project refs (and fail closed in auth hook for single-item unauthorized segments)
      if (Array.isArray(raw.items)) {
        for (const rawItem of raw.items) {
          if (rawItem === null || typeof rawItem !== "object") continue
          const obj = rawItem as {
            volume?: unknown
            segmentation?: unknown
            from?: unknown
            to?: unknown
            commentId?: unknown
          }
          checkRefProject(obj.volume, "Item volume")
          checkRefProject(obj.segmentation, "Item segmentation")
          checkRefProject(obj.from, "Item history.diff from")
          checkRefProject(obj.to, "Item history.diff to")
          if (
            typeof obj.commentId === "string" &&
            obj.commentId.trim().length > 0
          ) {
            const parsedCid = SafeIdSchema.safeParse(obj.commentId.trim())
            if (parsedCid.success) {
              const c = store.getComment(parsedCid.data)
              if (c && c.projectId !== projectId) {
                throw new CoreStoreError(
                  "PERMISSION_DENIED",
                  `Spatial comment "${c.commentId}" does not belong to project "${projectId}".`,
                  {
                    details: {
                      reason: "CROSS_PROJECT_COMMENT",
                      commentId: c.commentId,
                      projectId,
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
      const tBundleStart = performance.now()
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "observation.bundle" requires a projectId.',
        )
      }
      const projectId = ctx.projectId
      const bundleId = `bnd-${randomUUID().replaceAll("-", "").slice(0, 16)}`

      const { effectivePrincipal, effectiveGrantId } =
        resolveEffectiveObservationPrincipal({
          principal: ctx.principal,
          store: ctx.store,
          projectId,
          runId: input.runId,
          operationId: "observation.bundle",
        })
      const effectiveAllowedSegments =
        getPrincipalAllowedSegments(effectivePrincipal)

      // 1. Lock shared pinned baseline revisions up front
      const loadedVol: LoadedVolumeForObs = loadPinnedVolumeForObservation(
        ctx.store,
        projectId,
        input.volume,
      )
      const volGrid = loadedVol.regularGrid
      if (
        input.frameId !== undefined &&
        input.frameId !== volGrid.spatial.frameId
      ) {
        throw new CoreStoreError(
          "SPATIAL_MISMATCH",
          `Requested frameId "${input.frameId}" does not match pinned volume frameId "${volGrid.spatial.frameId}".`,
          {
            details: {
              reason: "FRAME_ID_MISMATCH",
              requestedFrameId: input.frameId,
              volumeFrameId: volGrid.spatial.frameId,
            },
          },
        )
      }

      // Resolve draft (if provided) and shared baselineSegmentation
      let resolvedDraft = input.draftId
        ? ctx.store.getDraft(input.draftId)
        : null
      if (input.draftId && !resolvedDraft) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Draft "${input.draftId}" does not exist.`,
          { details: { draftId: input.draftId } },
        )
      }
      if (resolvedDraft && resolvedDraft.projectId !== projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Draft "${resolvedDraft.draftId}" does not belong to project "${projectId}".`,
          { details: { draftId: resolvedDraft.draftId, projectId } },
        )
      }

      const resolvedBaselineRef: ArtifactRef | undefined =
        input.baselineSegmentation ??
        (resolvedDraft
          ? (resolvedDraft.baseApproved ?? resolvedDraft.base)
          : undefined)

      let loadedSeg: LoadedSegmentationForObs | undefined
      let fullCandidateSeg:
        | ReturnType<typeof loadPinnedSegmentationForProject>
        | undefined
      if (input.segmentation) {
        loadedSeg = loadPinnedSegmentationForObservation(
          ctx.store,
          projectId,
          input.segmentation,
        )
        assertVolumeAndSegmentationGridMatch(volGrid, loadedSeg.regularGrid)
        fullCandidateSeg = loadPinnedSegmentationForProject(
          ctx.store,
          projectId,
          input.segmentation,
        )
      }

      let fullBaselineSeg:
        | ReturnType<typeof loadPinnedSegmentationForProject>
        | undefined
      if (resolvedBaselineRef) {
        const loadedBaseObs = loadPinnedSegmentationForObservation(
          ctx.store,
          projectId,
          resolvedBaselineRef,
        )
        assertVolumeAndSegmentationGridMatch(volGrid, loadedBaseObs.regularGrid)
        fullBaselineSeg = loadPinnedSegmentationForProject(
          ctx.store,
          projectId,
          resolvedBaselineRef,
        )
      }

      // Resolve shared commentId anchor if provided
      let sharedAnchorLPS: Vec3 | undefined = input.anchorLPS
      let sharedCommentPlane: ObservationPlane | undefined
      let sharedCommentSliceIndex: number | undefined
      let sharedCommentSizePx: [number, number] | undefined
      if (input.commentId) {
        const resolved = resolveRequestedCommentAnchor({
          store: ctx.store,
          projectId,
          commentId: input.commentId,
          volGrid,
          effectivePrincipal,
        })
        if (!sharedAnchorLPS) {
          sharedAnchorLPS = resolved.anchorLPS
        }
        sharedCommentPlane = resolved.plane
        sharedCommentSliceIndex = resolved.sliceIndex
        sharedCommentSizePx = resolved.sizePx
      }

      // Load prior verification record if fillInForBundleId is set in verification mode
      let priorVerification: StoredVerificationBundleRecord | null = null
      if (input.fillInForBundleId) {
        priorVerification = ctx.store.getVerificationBundleByBundleId(
          input.fillInForBundleId,
        )
        if (priorVerification) {
          if (priorVerification.projectId !== projectId) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Prior bundle "${input.fillInForBundleId}" does not belong to project "${projectId}".`,
              { details: { bundleId: input.fillInForBundleId, projectId } },
            )
          }
          if (input.mode === "verification") {
            const priorDraftId =
              priorVerification.draftId ??
              priorVerification.evidence.draftId ??
              null
            const reqDraftId = input.draftId ?? null
            if (priorDraftId !== reqDraftId) {
              throw new CoreStoreError(
                "VERIFICATION_EVIDENCE_STALE",
                `Cannot fill in verification bundle "${input.fillInForBundleId}" across drafts (prior draft "${priorDraftId ?? "none"}", requested draft "${reqDraftId ?? "none"}").`,
                {
                  details: {
                    reason: "DRAFT_MISMATCH",
                    bundleId: input.fillInForBundleId,
                    priorDraftId,
                    currentDraftId: reqDraftId,
                  },
                },
              )
            }
          }
          if (
            input.mode === "verification" &&
            input.segmentation &&
            (!refEquals(
              priorVerification.evidence.candidate,
              input.segmentation,
            ) ||
              (resolvedBaselineRef &&
                !refEquals(
                  priorVerification.evidence.baseline,
                  resolvedBaselineRef,
                )))
          ) {
            throw new CoreStoreError(
              "VERIFICATION_EVIDENCE_STALE",
              `Cannot fill in verification bundle "${input.fillInForBundleId}" because pinned candidate or baseline revision has changed.`,
              {
                details: {
                  reason: "CANDIDATE_REVISION_CHANGED",
                  priorCandidate: priorVerification.evidence.candidate,
                  currentCandidate: input.segmentation,
                  priorBaseline: priorVerification.evidence.baseline,
                  currentBaseline: resolvedBaselineRef,
                },
              },
            )
          }
        }
      }

      // 2. Build ordered item list (in verification mode without explicit items, construct canonical 4-pillar items)
      const requestedVerificationPillars: VerificationPillarName[] =
        input.mode === "verification"
          ? [...new Set(input.verificationPillars ?? [...VERIFICATION_PILLAR_NAMES])]
          : []

      let requestedItems: ObservationBundleItemInput[]
      if (input.items && input.items.length > 0) {
        requestedItems = input.items
      } else if (input.mode === "verification") {
        // Determine a sensible slice index for spatialMapping overlay
        let defaultOverlaySlice = Math.floor(volGrid.dimensionsXYZ[2] / 2)
        if (fullCandidateSeg) {
          const nonEmpty = fullCandidateSeg.segPayload.segments.find(
            (s) => s.bboxIjk !== null,
          )
          if (nonEmpty?.bboxIjk) {
            defaultOverlaySlice = Math.floor(
              (nonEmpty.bboxIjk[4] + nonEmpty.bboxIjk[5]) / 2,
            )
          }
        }
        requestedItems = []
        if (requestedVerificationPillars.includes("changeScope")) {
          requestedItems.push({
            itemId: VERIFICATION_CHANGE_SCOPE_ITEM_ID,
            kind: "history.diff",
            from: resolvedBaselineRef,
            to: input.segmentation,
            includePerSliceDiffs: true,
          })
        }
        if (requestedVerificationPillars.includes("spatialMapping")) {
          requestedItems.push({
            itemId: VERIFICATION_SPATIAL_MAPPING_ITEM_ID,
            kind: "segmentation.overlay",
            plane: sharedCommentPlane ?? "axial",
            ...(sharedAnchorLPS
              ? {
                  centerLPS: sharedAnchorLPS,
                  sizePx: sharedCommentSizePx ?? DEFAULT_ANCHOR_ROI_SIZE_PX,
                }
              : {
                  sliceIndex: sharedCommentSliceIndex ?? defaultOverlaySlice,
                }),
            ...(input.windowWidth !== undefined
              ? { windowWidth: input.windowWidth }
              : {}),
            ...(input.windowLevel !== undefined
              ? { windowLevel: input.windowLevel }
              : {}),
            opacity: 0.45,
            rotateDeg: 0,
            flipHorizontal: false,
            flipVertical: false,
            scaleFactor: 1,
            downsampleFactor: 1,
            providerDownsampleScale: 1,
            allowMissingFrame: false,
          })
        }
        if (requestedVerificationPillars.includes("integrity")) {
          requestedItems.push({
            itemId: VERIFICATION_INTEGRITY_ITEM_ID,
            kind: "segmentation.inspect",
          })
        }
        if (requestedVerificationPillars.includes("boundaryCheck")) {
          requestedItems.push({
            itemId: VERIFICATION_BOUNDARY_CHECK_ITEM_ID,
            kind: "segmentation.inspect",
          })
        }
      } else {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Field "items" must contain at least 1 read-only observation item.',
        )
      }

      // 3. Enforce shared pinned snapshot invariant on all items
      for (const item of requestedItems) {
        const parsedItemVol = ArtifactRefSchema.safeParse(
          (item as Record<string, unknown>).volume,
        )
        if (parsedItemVol.success && !refEquals(parsedItemVol.data, input.volume)) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            `Bundle item "${item.itemId}" specifies volume ${parsedItemVol.data.id}@${parsedItemVol.data.revision}, which does not match shared pinned volume ${input.volume.id}@${input.volume.revision}.`,
            {
              details: {
                reason: "PINNED_REVISION_MISMATCH",
                itemId: item.itemId,
                sharedVolume: input.volume,
                itemVolume: parsedItemVol.data,
              },
            },
          )
        }
        const parsedItemSeg = ArtifactRefSchema.safeParse(
          (item as Record<string, unknown>).segmentation,
        )
        if (
          parsedItemSeg.success &&
          input.segmentation &&
          !refEquals(parsedItemSeg.data, input.segmentation)
        ) {
          throw new CoreStoreError(
            "INVALID_ARGUMENT",
            `Bundle item "${item.itemId}" specifies segmentation ${parsedItemSeg.data.id}@${parsedItemSeg.data.revision}, which does not match shared pinned segmentation ${input.segmentation.id}@${input.segmentation.revision}.`,
            {
              details: {
                reason: "PINNED_REVISION_MISMATCH",
                itemId: item.itemId,
                sharedSegmentation: input.segmentation,
                itemSegmentation: parsedItemSeg.data,
              },
            },
          )
        }
      }

      // 4. Preflight Research Run budget (if runId bound)
      if (input.runId) {
        const firstEst = estimateItemFramesAndPixels(requestedItems[0], volGrid)
        preflightRunObservationBudget({
          store: ctx.store,
          projectId,
          runId: input.runId,
          operationId: "observation.bundle",
          plane: "axial",
          requestedSliceIndices: [],
          requestedVoxelBounds: {
            xRange: [0, volGrid.dimensionsXYZ[0]],
            yRange: [0, volGrid.dimensionsXYZ[1]],
            zRange: [0, volGrid.dimensionsXYZ[2]],
          },
          estimatedDelta: {
            observations: 1,
            frames: firstEst.frames,
            pixels: firstEst.pixels,
            bytes: 0,
            elapsedMs: 0,
          },
        })
      }

      // 5. Execute items while tracking dedup cache, bundleBudget, timing & assets
      const faultHooks = options?.getFaultHooks?.()
      const bundleBudget = input.bundleBudget
      const dedupSuccessCache = new Map<
        string,
        {
          readonly primaryItemId: string
          readonly result: Record<string, unknown>
          readonly assetRefs: AssetRef[]
          readonly framesRequested: number
          readonly pixelsRequested: number
        }
      >()

      const resultsByIndex: ObservationBundleItemResult[] = new Array(
        requestedItems.length,
      )
      const missingItems: ObservationBundleMissingItem[] = []
      const retryableFillInItems: ObservationBundleItemInput[] = []

      let deliveredFramesTotal = 0
      let deliveredPixelsTotal = 0
      let deliveredBytesTotal = 0
      let requestedFramesTotal = 0
      let requestedPixelsTotal = 0
      let deduplicatedPixelsSaved = 0
      let workerCallsExecuted = 0
      let firstEvidenceElapsedMs: number | null = null
      let observationMs = 0
      let computeMs = 0
      const allProducedAssetIds = new Set<string>()
      const allTouchedSegmentIds = new Set<string>()

      const executeSingleItem = async (
        item: ObservationBundleItemInput,
        index: number,
      ): Promise<ObservationBundleItemResult> => {
        const itemT0 = performance.now()
        const stepId =
          item.stepId ??
          `step-${bundleId.slice(-8)}-${String(index).padStart(2, "0")}`
        const isVerificationSyntheticPillar =
          input.mode === "verification" &&
          (item.itemId === VERIFICATION_INTEGRITY_ITEM_ID ||
            item.itemId === VERIFICATION_BOUNDARY_CHECK_ITEM_ID)
        const dedupDigest = isVerificationSyntheticPillar
          ? sha256CanonicalJson({
              verificationPillarItemId: item.itemId,
              candidate: input.segmentation ?? null,
              baseline: resolvedBaselineRef ?? null,
              roiIjk: input.roiIjk ?? null,
              authScope: {
                allowedSegments: effectiveAllowedSegments,
                commentGrantId: effectiveGrantId,
              },
            })
          : buildCanonicalItemDedupDigest({
              item,
              sharedVolume: input.volume,
              sharedSegmentation: input.segmentation,
              sharedBaselineSegmentation: resolvedBaselineRef,
              sharedAnchorLPS,
              sharedCommentId: input.commentId,
              sharedWindowWidth: input.windowWidth,
              sharedWindowLevel: input.windowLevel,
              effectiveAllowedSegments,
              effectiveGrantId,
            })
        const est = estimateItemFramesAndPixels(item, volGrid)

        // Check fault injection hook first (for deterministic partial-failure testing)
        const injectedFault = faultHooks?.shouldFailItem?.({
          bundleId,
          itemId: item.itemId,
          operationId: item.kind,
          index,
          attemptMode: input.mode,
        })
        if (injectedFault) {
          const elapsed = Math.max(1, Math.ceil(performance.now() - itemT0))
          requestedFramesTotal += est.frames
          requestedPixelsTotal += est.pixels
          missingItems.push({
            index,
            itemId: item.itemId,
            operationId: item.kind,
            status: "failed",
            code: injectedFault.code,
            message: sanitizePublicMessage(
              injectedFault.message,
              "Item execution failed.",
            ),
            retryable: injectedFault.retryable,
            retryReason:
              (typeof injectedFault.details?.reason === "string"
                ? injectedFault.details.reason
                : injectedFault.code) || "WORKER_FAILED",
          })
          if (injectedFault.retryable) {
            retryableFillInItems.push(item)
          }
          return {
            index,
            itemId: item.itemId,
            stepId,
            operationId: item.kind,
            operationVersion: BUNDLE_ITEM_OPERATION_VERSION,
            status: "failed",
            elapsedMs: elapsed,
            framesDelivered: 0,
            pixelsRequested: est.pixels,
            pixelsDelivered: 0,
            bytesDelivered: 0,
            deduplicated: false,
            deduplicatedFromItemId: null,
            inputDigestSha256: dedupDigest,
            assetRefs: [],
            error: {
              code: injectedFault.code,
              message: sanitizePublicMessage(
                injectedFault.message,
                "Item execution failed.",
              ),
              retryable: injectedFault.retryable,
              ...(typeof injectedFault.details?.reason === "string"
                ? { reason: injectedFault.details.reason }
                : {}),
              ...(injectedFault.details ? { details: injectedFault.details } : {}),
            },
          }
        }

        // Check intra-bundle dedup cache (same canonical digest + same effective auth scope!)
        const cached = dedupSuccessCache.get(dedupDigest)
        if (cached) {
          const elapsed = Math.max(0, Math.ceil(performance.now() - itemT0))
          requestedFramesTotal += cached.framesRequested
          requestedPixelsTotal += cached.pixelsRequested
          deduplicatedPixelsSaved += cached.pixelsRequested
          return {
            index,
            itemId: item.itemId,
            stepId,
            operationId: item.kind,
            operationVersion: BUNDLE_ITEM_OPERATION_VERSION,
            status: "ok",
            elapsedMs: elapsed,
            framesDelivered: 0,
            pixelsRequested: cached.pixelsRequested,
            pixelsDelivered: 0,
            bytesDelivered: 0,
            deduplicated: true,
            deduplicatedFromItemId: cached.primaryItemId,
            inputDigestSha256: dedupDigest,
            assetRefs: cached.assetRefs,
            result: cached.result,
          }
        }

        // Per-item authorization check (segment allow-list)
        const rawItemSegIds = (item as Record<string, unknown>).segmentIds
        const itemSegIds = Array.isArray(rawItemSegIds)
          ? rawItemSegIds.filter((s): s is string => typeof s === "string")
          : []
        if (itemSegIds.length > 0) {
          try {
            assertSegmentsAllowedForPrincipal(
              effectivePrincipal,
              itemSegIds,
              `observe item "${item.itemId}" via ${item.kind}`,
            )
          } catch (authErr) {
            const elapsed = Math.max(1, Math.ceil(performance.now() - itemT0))
            const coreErr =
              authErr instanceof CoreStoreError
                ? authErr
                : new CoreStoreError("PERMISSION_DENIED", "Item unauthorized.")
            requestedFramesTotal += est.frames
            requestedPixelsTotal += est.pixels
            missingItems.push({
              index,
              itemId: item.itemId,
              operationId: item.kind,
              status: "unauthorized",
              code: coreErr.code,
              message: coreErr.message,
              retryable: false,
              retryReason: "SEGMENT_NOT_AUTHORIZED",
            })
            return {
              index,
              itemId: item.itemId,
              stepId,
              operationId: item.kind,
              operationVersion: BUNDLE_ITEM_OPERATION_VERSION,
              status: "unauthorized",
              elapsedMs: elapsed,
              framesDelivered: 0,
              pixelsRequested: est.pixels,
              pixelsDelivered: 0,
              bytesDelivered: 0,
              deduplicated: false,
              deduplicatedFromItemId: null,
              inputDigestSha256: dedupDigest,
              assetRefs: [],
              error: {
                code: coreErr.code,
                message: coreErr.message,
                retryable: false,
                reason: "SEGMENT_NOT_AUTHORIZED",
                ...(coreErr.details ? { details: coreErr.details } : {}),
              },
            }
          }
        }

        // Per-item bundleBudget preflight check
        const elapsedSoFar = Math.max(0, Math.ceil(performance.now() - tBundleStart))
        let budgetSkipReason: string | null = null
        if (bundleBudget) {
          if (
            bundleBudget.maxFrames !== undefined &&
            deliveredFramesTotal + est.frames > bundleBudget.maxFrames
          ) {
            budgetSkipReason = "BUNDLE_MAX_FRAMES_EXCEEDED"
          } else if (
            bundleBudget.maxPixels !== undefined &&
            deliveredPixelsTotal + est.pixels > bundleBudget.maxPixels
          ) {
            budgetSkipReason = "BUNDLE_MAX_PIXELS_EXCEEDED"
          } else if (
            bundleBudget.maxBytes !== undefined &&
            deliveredBytesTotal >= bundleBudget.maxBytes &&
            est.frames > 0
          ) {
            budgetSkipReason = "BUNDLE_MAX_BYTES_EXCEEDED"
          } else if (
            bundleBudget.maxElapsedMs !== undefined &&
            elapsedSoFar >= bundleBudget.maxElapsedMs
          ) {
            budgetSkipReason = "BUNDLE_MAX_ELAPSED_MS_EXCEEDED"
          }
        }

        if (budgetSkipReason) {
          const elapsed = Math.max(0, Math.ceil(performance.now() - itemT0))
          requestedFramesTotal += est.frames
          requestedPixelsTotal += est.pixels
          const msg = `Item "${item.itemId}" (${item.kind}) skipped because bundleBudget limit (${budgetSkipReason}) was reached.`
          missingItems.push({
            index,
            itemId: item.itemId,
            operationId: item.kind,
            status: "skipped_budget",
            code: "LIMIT_EXCEEDED",
            message: msg,
            retryable: true,
            retryReason: budgetSkipReason,
          })
          retryableFillInItems.push(item)
          return {
            index,
            itemId: item.itemId,
            stepId,
            operationId: item.kind,
            operationVersion: BUNDLE_ITEM_OPERATION_VERSION,
            status: "skipped_budget",
            elapsedMs: elapsed,
            framesDelivered: 0,
            pixelsRequested: est.pixels,
            pixelsDelivered: 0,
            bytesDelivered: 0,
            deduplicated: false,
            deduplicatedFromItemId: null,
            inputDigestSha256: dedupDigest,
            assetRefs: [],
            error: {
              code: "LIMIT_EXCEEDED",
              message: msg,
              retryable: true,
              reason: budgetSkipReason,
            },
          }
        }

        // Dispatch concrete read-only sub-operation
        try {
          let resultObj: Record<string, unknown>
          const itemAssets: AssetRef[] = []
          let itemFrames = 0
          let itemPixels = 0
          let itemBytes = 0
          const isComputeItem =
            item.kind === "spatial.volume" ||
            item.kind === "history.diff" ||
            item.kind === "segmentation.inspect"

          if (item.kind === "image.overview") {
            if (
              !options?.observationWorkerAdapter ||
              typeof options.observationWorkerAdapter.executeImageOverview !==
                "function"
            ) {
              throw new CoreStoreError(
                "WORKER_UNAVAILABLE",
                "Spatial worker observation adapter is not configured for image.overview.",
                { retryable: true },
              )
            }
            const segRef = item.segmentation ?? input.segmentation
            let segGrid: RegularGrid | undefined
            let workerSegments: WorkerObsSegmentSpec[] | undefined
            let authorizedSegIds: string[] = []
            if (segRef) {
              const targetSeg =
                loadedSeg ??
                loadPinnedSegmentationForObservation(ctx.store, projectId, segRef)
              assertVolumeAndSegmentationGridMatch(volGrid, targetSeg.regularGrid)
              const selected = selectAuthorizedSegmentsForObservation({
                segRef,
                allSegments: targetSeg.segments,
                requestedSegmentIds: item.segmentIds,
                effectivePrincipal,
                operationId: "image.overview",
              })
              segGrid = targetSeg.regularGrid
              authorizedSegIds = selected.map((s) => s.segmentId)
              for (const sid of authorizedSegIds) allTouchedSegmentIds.add(sid)
              workerSegments = selected.map((seg) => ({
                segmentId: seg.segmentId,
                segmentNumber: seg.segmentNumber,
                label: seg.label,
                checkpointManifest: seg.checkpointManifest,
                checkpointPayloadPath: seg.checkpointPayloadPath,
                ...(item.segmentColors?.[seg.segmentId]
                  ? { colorRgb: item.segmentColors[seg.segmentId] }
                  : {}),
              }))
            }
            const display = resolveDisplayAliases(item)
            resultObj = await withEphemeralObsOutputDir(
              ctx.store,
              async (tmpDir) => {
                workerCallsExecuted += 1
                const workerRes =
                  await options.observationWorkerAdapter!.executeImageOverview!(
                    {
                      schemaVersion: SCHEMA_VERSION,
                      volume: loadedVol.workerSpec,
                      ...(segGrid ? { segmentationGrid: segGrid } : {}),
                      ...(workerSegments ? { segments: workerSegments } : {}),
                      outputDir: tmpDir,
                      allowedInputRoot: ctx.store.paths.assetsRootDir,
                      allowedOutputRoot: tmpDir,
                      plane: item.plane,
                      ...(item.representativeSliceIndex !== undefined
                        ? { representativeSliceIndex: item.representativeSliceIndex }
                        : {}),
                      ...(item.downsampleFactor !== undefined
                        ? { downsampleFactor: item.downsampleFactor }
                        : {}),
                      ...(item.sliceStride !== undefined
                        ? { sliceStride: item.sliceStride }
                        : {}),
                      opacity: item.opacity,
                      ...(item.windowWidth !== undefined
                        ? { windowWidth: item.windowWidth }
                        : input.windowWidth !== undefined
                          ? { windowWidth: input.windowWidth }
                          : {}),
                      ...(item.windowLevel !== undefined
                        ? { windowLevel: item.windowLevel }
                        : input.windowLevel !== undefined
                          ? { windowLevel: input.windowLevel }
                          : {}),
                      rotateDeg: item.rotateDeg,
                      flipHorizontal: display.flipHorizontal,
                      flipVertical: display.flipVertical,
                      providerDownsampleScale: item.providerDownsampleScale,
                      maxPixels,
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
                const r = workerRes.result
                const stagedPath = resolve(tmpDir, r.stagedPngFileName)
                const imageAsset = ctx.store.putDerivedObservationAsset({
                  projectId,
                  sourcePath: stagedPath,
                  expectedSha256: r.pngSha256,
                  expectedByteLength: r.pngByteLength,
                  mediaType: r.mediaType,
                  ...(authorizedSegIds.length > 0
                    ? { segmentIds: authorizedSegIds }
                    : {}),
                  ...(effectiveGrantId
                    ? { commentGrantId: effectiveGrantId }
                    : {}),
                  ...(input.runId ? { runId: input.runId } : {}),
                })
                itemAssets.push(imageAsset)
                allProducedAssetIds.add(imageAsset.assetId)
                itemFrames = 1
                itemPixels = r.deliveredWidthPx * r.deliveredHeightPx
                itemBytes = r.pngByteLength
                const observationId = makeObservationId()
                const viewState = buildIndependentObservationViewState({
                  ownerRunId: input.runId,
                  plane: r.plane,
                  sliceIndex: r.representativeSliceIndex,
                  coveredSliceIndices: r.coveredSliceIndices,
                  windowWidth: r.windowWidth,
                  windowLevel: r.windowLevel,
                  zoom: r.transformsApplied.scaleFactor,
                  rotateDeg: r.transformsApplied.rotateDeg,
                  flipHorizontal: r.transformsApplied.flipHorizontal,
                  flipVertical: r.transformsApplied.flipVertical,
                  cropOriginPx: [0, 0],
                  providerDownsampleScale: r.providerDownsampleScale,
                })
                return ImageOverviewOutputSchema.parse({
                  schemaVersion: SCHEMA_VERSION,
                  observationId,
                  workspaceId: ctx.workspaceId,
                  projectId,
                  volume: input.volume,
                  ...(segRef ? { segmentation: segRef } : {}),
                  samplingScale: "overview",
                  suitableForPreciseWrite: false,
                  isNativeResolution: r.isNativeResolution,
                  frameId: r.frameId,
                  dimensionsXYZ: r.dimensionsXYZ,
                  spacingMm: r.spacingMm,
                  orientation: r.orientation,
                  physicalCoverageMinLPS: r.physicalCoverageMinLPS,
                  physicalCoverageMaxLPS: r.physicalCoverageMaxLPS,
                  physicalExtentMm: r.physicalExtentMm,
                  plane: r.plane,
                  representativeSliceIndex: r.representativeSliceIndex,
                  downsampleFactor: r.downsampleFactor,
                  sliceStride: r.sliceStride,
                  coveredSliceIndices: r.coveredSliceIndices,
                  totalSlicesAlongPlane: r.totalSlicesAlongPlane,
                  segmentBoundingBoxes: r.segmentBoundingBoxes,
                  image: imageAsset,
                  mediaType: r.mediaType,
                  renderedWidthPx: r.renderedWidthPx,
                  renderedHeightPx: r.renderedHeightPx,
                  widthPx: r.deliveredWidthPx,
                  heightPx: r.deliveredHeightPx,
                  deliveredWidthPx: r.deliveredWidthPx,
                  deliveredHeightPx: r.deliveredHeightPx,
                  providerDownsampleRatio: r.providerDownsampleRatio,
                  providerDownsampleScale: r.providerDownsampleScale,
                  pixelConvention: r.pixelConvention,
                  originLPS: r.originLPS,
                  stepULPS: r.stepULPS,
                  stepVLPS: r.stepVLPS,
                  transformsApplied: r.transformsApplied,
                  windowWidth: r.windowWidth,
                  windowLevel: r.windowLevel,
                  observationViewState: viewState,
                  redaction: { applied: false, policyVersion: "v1" },
                }) as Record<string, unknown>
              },
            )
          } else if (item.kind === "image.montage") {
            if (
              !options?.observationWorkerAdapter ||
              typeof options.observationWorkerAdapter.executeImageMontage !==
                "function"
            ) {
              throw new CoreStoreError(
                "WORKER_UNAVAILABLE",
                "Spatial worker observation adapter is not configured for image.montage.",
                { retryable: true },
              )
            }
            const display = resolveDisplayAliases(item)
            assertScaleBudget(display.scaleFactor, maxScaleFactor)
            const sliceIndices: number[] = item.sliceIndices
              ? [...item.sliceIndices]
              : Array.from(
                  { length: item.count ?? 0 },
                  (_, i) => (item.startSlice ?? 0) + i * item.stride,
                )
            if (sliceIndices.length === 0) {
              throw new CoreStoreError(
                "INVALID_ARGUMENT",
                'Montage item must specify either "sliceIndices" or "startSlice" + "count".',
              )
            }
            const segRef = item.segmentation ?? input.segmentation
            let segGrid: RegularGrid | undefined
            let workerSegments: WorkerObsSegmentSpec[] | undefined
            let authorizedSegIds: string[] = []
            if (segRef) {
              const targetSeg =
                loadedSeg ??
                loadPinnedSegmentationForObservation(ctx.store, projectId, segRef)
              assertVolumeAndSegmentationGridMatch(volGrid, targetSeg.regularGrid)
              const selected = selectAuthorizedSegmentsForObservation({
                segRef,
                allSegments: targetSeg.segments,
                requestedSegmentIds: item.segmentIds,
                effectivePrincipal,
                operationId: "image.montage",
              })
              segGrid = targetSeg.regularGrid
              authorizedSegIds = selected.map((s) => s.segmentId)
              for (const sid of authorizedSegIds) allTouchedSegmentIds.add(sid)
              workerSegments = selected.map((seg) => ({
                segmentId: seg.segmentId,
                segmentNumber: seg.segmentNumber,
                label: seg.label,
                checkpointManifest: seg.checkpointManifest,
                checkpointPayloadPath: seg.checkpointPayloadPath,
                ...(item.segmentColors?.[seg.segmentId]
                  ? { colorRgb: item.segmentColors[seg.segmentId] }
                  : {}),
              }))
            }
            resultObj = await withEphemeralObsOutputDir(
              ctx.store,
              async (tmpDir) => {
                workerCallsExecuted += 1
                const workerRes =
                  await options.observationWorkerAdapter!.executeImageMontage!(
                    {
                      schemaVersion: SCHEMA_VERSION,
                      volume: loadedVol.workerSpec,
                      ...(segGrid ? { segmentationGrid: segGrid } : {}),
                      ...(workerSegments ? { segments: workerSegments } : {}),
                      outputDir: tmpDir,
                      allowedInputRoot: ctx.store.paths.assetsRootDir,
                      allowedOutputRoot: tmpDir,
                      plane: item.plane,
                      sliceIndices,
                      stride: item.sliceIndices ? null : item.stride,
                      ...(item.columns !== undefined
                        ? { columns: item.columns }
                        : {}),
                      ...(item.rows !== undefined ? { rows: item.rows } : {}),
                      gutterPx: item.gutterPx,
                      ...(item.crop !== undefined ? { crop: item.crop } : {}),
                      ...(item.centerLPS !== undefined
                        ? { centerLPS: item.centerLPS }
                        : {}),
                      ...(item.sizePx !== undefined
                        ? { sizePx: item.sizePx }
                        : {}),
                      ...(item.extentMm !== undefined
                        ? { extentMm: item.extentMm }
                        : {}),
                      opacity: item.opacity,
                      ...(item.windowWidth !== undefined
                        ? { windowWidth: item.windowWidth }
                        : input.windowWidth !== undefined
                          ? { windowWidth: input.windowWidth }
                          : {}),
                      ...(item.windowLevel !== undefined
                        ? { windowLevel: item.windowLevel }
                        : input.windowLevel !== undefined
                          ? { windowLevel: input.windowLevel }
                          : {}),
                      rotateDeg: item.rotateDeg,
                      flipHorizontal: display.flipHorizontal,
                      flipVertical: display.flipVertical,
                      scaleFactor: display.scaleFactor,
                      downsampleFactor: item.downsampleFactor,
                      providerDownsampleScale: item.providerDownsampleScale,
                      allowMissingFrames: item.allowMissingFrames,
                      maxPixels,
                      maxScaleFactor,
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
                const r = workerRes.result
                const stagedPath = resolve(tmpDir, r.stagedPngFileName)
                const imageAsset = ctx.store.putDerivedObservationAsset({
                  projectId,
                  sourcePath: stagedPath,
                  expectedSha256: r.pngSha256,
                  expectedByteLength: r.pngByteLength,
                  mediaType: r.mediaType,
                  ...(authorizedSegIds.length > 0
                    ? { segmentIds: authorizedSegIds }
                    : {}),
                  ...(effectiveGrantId
                    ? { commentGrantId: effectiveGrantId }
                    : {}),
                  ...(input.runId ? { runId: input.runId } : {}),
                })
                itemAssets.push(imageAsset)
                allProducedAssetIds.add(imageAsset.assetId)
                itemFrames = r.tileCount
                itemPixels = r.deliveredWidthPx * r.deliveredHeightPx
                itemBytes = r.pngByteLength
                const observationId = makeObservationId()
                const viewState = buildIndependentObservationViewState({
                  ownerRunId: input.runId,
                  plane: r.plane,
                  sliceIndex: r.sliceIndices[0] ?? 0,
                  coveredSliceIndices: r.sliceIndices,
                  windowWidth: r.windowWidth,
                  windowLevel: r.windowLevel,
                  zoom: display.scaleFactor,
                  rotateDeg: item.rotateDeg,
                  flipHorizontal: display.flipHorizontal,
                  flipVertical: display.flipVertical,
                  providerDownsampleScale: r.providerDownsampleScale,
                })
                return ImageMontageOutputSchema.parse({
                  schemaVersion: SCHEMA_VERSION,
                  observationId,
                  workspaceId: ctx.workspaceId,
                  projectId,
                  volume: input.volume,
                  ...(segRef ? { segmentation: segRef } : {}),
                  samplingScale: "montage",
                  image: imageAsset,
                  mediaType: r.mediaType,
                  plane: r.plane,
                  columns: r.columns,
                  rows: r.rows,
                  gutterPx: r.gutterPx,
                  tileCount: r.tileCount,
                  validTileCount: r.validTileCount,
                  missingFrameCount: r.missingFrameCount,
                  sliceIndices: r.sliceIndices,
                  stride: r.stride,
                  renderedWidthPx: r.renderedWidthPx,
                  renderedHeightPx: r.renderedHeightPx,
                  widthPx: r.deliveredWidthPx,
                  heightPx: r.deliveredHeightPx,
                  deliveredWidthPx: r.deliveredWidthPx,
                  deliveredHeightPx: r.deliveredHeightPx,
                  providerDownsampleRatio: r.providerDownsampleRatio,
                  providerDownsampleScale: r.providerDownsampleScale,
                  downsampleFactor: r.downsampleFactor,
                  windowWidth: r.windowWidth,
                  windowLevel: r.windowLevel,
                  frameId: r.frameId,
                  suitableForPreciseWrite: r.suitableForPreciseWrite,
                  isNativeResolution: r.isNativeResolution,
                  tiles: r.tiles,
                  ...(r.visibleSegments
                    ? { visibleSegments: r.visibleSegments }
                    : {}),
                  observationViewState: viewState,
                  redaction: { applied: false, policyVersion: "v1" },
                }) as Record<string, unknown>
              },
            )
          } else if (item.kind === "image.crop") {
            if (!options?.observationWorkerAdapter) {
              throw new CoreStoreError(
                "WORKER_UNAVAILABLE",
                "Spatial worker observation adapter is not configured for image.crop.",
                { retryable: true },
              )
            }
            const display = resolveDisplayAliases(item)
            assertScaleBudget(display.scaleFactor, maxScaleFactor)
            let resolvedCenterLPS: Vec3 | undefined = item.centerLPS
            let resolvedSizePx: [number, number] | undefined = item.sizePx
            let resolvedExtentMm: [number, number] | undefined = item.extentMm
            let resolvedPlane: ObservationPlane = item.plane
            let resolvedSliceIndex: number | undefined = item.sliceIndex
            let directAnchorUsed = false
            let resolvedAnchor: ObservationResolvedAnchor | undefined

            if (item.anchorLPS !== undefined) {
              resolvedCenterLPS = item.anchorLPS
              if (!resolvedSizePx && !resolvedExtentMm) {
                resolvedSizePx = DEFAULT_ANCHOR_ROI_SIZE_PX
              }
              directAnchorUsed = true
              resolvedAnchor = { kind: "anchorLPS", anchorLPS: item.anchorLPS }
            } else if (item.commentId !== undefined) {
              const resolved = resolveRequestedCommentAnchor({
                store: ctx.store,
                projectId,
                commentId: item.commentId,
                volGrid,
                effectivePrincipal,
              })
              resolvedCenterLPS = resolved.anchorLPS
              if (!resolvedSizePx && !resolvedExtentMm) {
                resolvedSizePx = resolved.sizePx ?? DEFAULT_ANCHOR_ROI_SIZE_PX
              }
              if (resolved.plane && resolvedSliceIndex === undefined) {
                resolvedPlane = resolved.plane
                resolvedSliceIndex = resolved.sliceIndex
              }
              directAnchorUsed = true
              resolvedAnchor = {
                kind: "commentId",
                commentId: item.commentId,
                anchorLPS: resolved.anchorLPS,
              }
            } else if (item.crop !== undefined) {
              resolvedAnchor = { kind: "crop" }
            } else if (resolvedCenterLPS !== undefined) {
              resolvedAnchor = {
                kind: "centerLPS",
                anchorLPS: resolvedCenterLPS,
              }
            } else if (sharedAnchorLPS !== undefined) {
              resolvedCenterLPS = sharedAnchorLPS
              if (!resolvedSizePx && !resolvedExtentMm) {
                resolvedSizePx = sharedCommentSizePx ?? DEFAULT_ANCHOR_ROI_SIZE_PX
              }
              directAnchorUsed = true
              resolvedAnchor = input.commentId
                ? {
                    kind: "commentId",
                    commentId: input.commentId,
                    anchorLPS: sharedAnchorLPS,
                  }
                : { kind: "anchorLPS", anchorLPS: sharedAnchorLPS }
            } else {
              throw new CoreStoreError(
                "INVALID_ARGUMENT",
                `image.crop item "${item.itemId}" requires crop, centerLPS, anchorLPS, commentId, or shared bundle anchorLPS/commentId.`,
              )
            }

            const planesToRender: ObservationPlane[] = [resolvedPlane]
            if (
              (item.includeOrthogonalPlanes ||
                (item.orthogonalPlanes && item.orthogonalPlanes.length > 0)) &&
              resolvedCenterLPS !== undefined
            ) {
              const requested = item.orthogonalPlanes ?? [
                "axial",
                "coronal",
                "sagittal",
              ]
              for (const p of requested) {
                if (!planesToRender.includes(p)) planesToRender.push(p)
              }
            }

            resultObj = await withEphemeralObsOutputDir(
              ctx.store,
              async (tmpDir) => {
                const renderedObs = []
                for (let pi = 0; pi < planesToRender.length; pi += 1) {
                  const p = planesToRender[pi]
                  workerCallsExecuted += 1
                  const workerRes =
                    await options.observationWorkerAdapter!.executeImageCrop(
                      {
                        schemaVersion: SCHEMA_VERSION,
                        volume: loadedVol.workerSpec,
                        outputDir: tmpDir,
                        allowedInputRoot: ctx.store.paths.assetsRootDir,
                        allowedOutputRoot: tmpDir,
                        plane: p,
                        ...(pi === 0 && resolvedSliceIndex !== undefined
                          ? { sliceIndex: resolvedSliceIndex }
                          : {}),
                        ...(pi === 0 && item.crop !== undefined
                          ? { crop: item.crop }
                          : {}),
                        ...(resolvedCenterLPS !== undefined
                          ? { centerLPS: resolvedCenterLPS }
                          : {}),
                        ...(resolvedSizePx !== undefined
                          ? { sizePx: resolvedSizePx }
                          : {}),
                        ...(resolvedExtentMm !== undefined
                          ? { extentMm: resolvedExtentMm }
                          : {}),
                        ...(item.windowWidth !== undefined
                          ? { windowWidth: item.windowWidth }
                          : input.windowWidth !== undefined
                            ? { windowWidth: input.windowWidth }
                            : {}),
                        ...(item.windowLevel !== undefined
                          ? { windowLevel: item.windowLevel }
                          : input.windowLevel !== undefined
                            ? { windowLevel: input.windowLevel }
                            : {}),
                        rotateDeg: item.rotateDeg,
                        flipHorizontal: display.flipHorizontal,
                        flipVertical: display.flipVertical,
                        scaleFactor: display.scaleFactor,
                        downsampleFactor: item.downsampleFactor,
                        providerDownsampleScale: item.providerDownsampleScale,
                        allowMissingFrame: item.allowMissingFrame,
                        maxPixels,
                        maxScaleFactor,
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
                  const committed = commitRenderedSliceObservation({
                    store: ctx.store,
                    workspaceId: ctx.workspaceId,
                    projectId,
                    volume: input.volume,
                    tmpDir,
                    render: workerRes.result,
                    samplingScale: "crop",
                    ownerRunId: input.runId,
                    commentGrantId: effectiveGrantId,
                    directAnchorUsed,
                    resolvedAnchor,
                  })
                  itemAssets.push(committed.image)
                  allProducedAssetIds.add(committed.image.assetId)
                  itemFrames += 1
                  itemPixels += committed.widthPx * committed.heightPx
                  itemBytes += workerRes.result.pngByteLength
                  renderedObs.push(committed)
                }
                const primary = renderedObs[0]
                const companions = renderedObs.slice(1)
                return ImageCropOutputSchema.parse({
                  ...primary,
                  ...(companions.length > 0
                    ? { orthogonalViews: companions }
                    : {}),
                }) as Record<string, unknown>
              },
            )
          } else if (item.kind === "image.slice") {
            if (!options?.observationWorkerAdapter) {
              throw new CoreStoreError(
                "WORKER_UNAVAILABLE",
                "Spatial worker observation adapter is not configured for image.slice.",
                { retryable: true },
              )
            }
            const display = resolveDisplayAliases(item)
            assertScaleBudget(display.scaleFactor, maxScaleFactor)
            resultObj = await withEphemeralObsOutputDir(
              ctx.store,
              async (tmpDir) => {
                workerCallsExecuted += 1
                const workerRes =
                  await options.observationWorkerAdapter!.executeImageSlice(
                    {
                      schemaVersion: SCHEMA_VERSION,
                      volume: loadedVol.workerSpec,
                      outputDir: tmpDir,
                      allowedInputRoot: ctx.store.paths.assetsRootDir,
                      allowedOutputRoot: tmpDir,
                      plane: item.plane,
                      sliceIndex: item.sliceIndex,
                      ...(item.windowWidth !== undefined
                        ? { windowWidth: item.windowWidth }
                        : input.windowWidth !== undefined
                          ? { windowWidth: input.windowWidth }
                          : {}),
                      ...(item.windowLevel !== undefined
                        ? { windowLevel: item.windowLevel }
                        : input.windowLevel !== undefined
                          ? { windowLevel: input.windowLevel }
                          : {}),
                      rotateDeg: item.rotateDeg,
                      flipHorizontal: display.flipHorizontal,
                      flipVertical: display.flipVertical,
                      scaleFactor: display.scaleFactor,
                      downsampleFactor: item.downsampleFactor,
                      providerDownsampleScale: item.providerDownsampleScale,
                      allowMissingFrame: item.allowMissingFrame,
                      maxPixels,
                      maxScaleFactor,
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
                const committed = commitRenderedSliceObservation({
                  store: ctx.store,
                  workspaceId: ctx.workspaceId,
                  projectId,
                  volume: input.volume,
                  tmpDir,
                  render: workerRes.result,
                  samplingScale: "slice",
                  ownerRunId: input.runId,
                  commentGrantId: effectiveGrantId,
                })
                itemAssets.push(committed.image)
                allProducedAssetIds.add(committed.image.assetId)
                itemFrames = 1
                itemPixels = committed.widthPx * committed.heightPx
                itemBytes = workerRes.result.pngByteLength
                return ImageSliceOutputSchema.parse(committed) as Record<
                  string,
                  unknown
                >
              },
            )
          } else if (item.kind === "image.sample") {
            if (!options?.observationWorkerAdapter) {
              throw new CoreStoreError(
                "WORKER_UNAVAILABLE",
                "Spatial worker observation adapter is not configured for image.sample.",
                { retryable: true },
              )
            }
            const pointsLPS =
              item.pointsLPS ??
              (item.voxelsIjk === undefined &&
              item.roiIjk === undefined &&
              sharedAnchorLPS
                ? [sharedAnchorLPS]
                : undefined)
            if (!pointsLPS && !item.voxelsIjk && !item.roiIjk) {
              throw new CoreStoreError(
                "INVALID_ARGUMENT",
                `image.sample item "${item.itemId}" requires pointsLPS, voxelsIjk, roiIjk, or shared anchorLPS.`,
              )
            }
            workerCallsExecuted += 1
            const workerRes =
              await options.observationWorkerAdapter.executeImageSample(
                {
                  schemaVersion: SCHEMA_VERSION,
                  volume: loadedVol.workerSpec,
                  allowedInputRoot: ctx.store.paths.assetsRootDir,
                  ...(pointsLPS ? { pointsLPS } : {}),
                  ...(item.voxelsIjk ? { voxelsIjk: item.voxelsIjk } : {}),
                  ...(item.roiIjk ? { roiIjk: item.roiIjk } : {}),
                  maxSamplePoints,
                  maxRoiVoxels,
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
            resultObj = ImageSampleOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              volume: input.volume,
              frameId: workerRes.result.frameId,
              ...(workerRes.result.modality !== undefined
                ? { modality: workerRes.result.modality }
                : {}),
              unit: workerRes.result.unit,
              intensityUnit:
                workerRes.result.intensityUnit ?? workerRes.result.unit,
              displayWindowLevelApplied: false,
              samples: workerRes.result.samples,
              ...(workerRes.result.roiStats
                ? { roiStats: workerRes.result.roiStats }
                : {}),
            }) as Record<string, unknown>
          } else if (item.kind === "segmentation.overlay") {
            if (!options?.observationWorkerAdapter) {
              throw new CoreStoreError(
                "WORKER_UNAVAILABLE",
                "Spatial worker observation adapter is not configured for segmentation.overlay.",
                { retryable: true },
              )
            }
            const segRef = item.segmentation ?? input.segmentation
            if (!segRef) {
              throw new CoreStoreError(
                "INVALID_ARGUMENT",
                `segmentation.overlay item "${item.itemId}" requires a pinned segmentation reference.`,
              )
            }
            const targetSeg =
              loadedSeg ??
              loadPinnedSegmentationForObservation(ctx.store, projectId, segRef)
            assertVolumeAndSegmentationGridMatch(volGrid, targetSeg.regularGrid)
            const selected = selectAuthorizedSegmentsForObservation({
              segRef,
              allSegments: targetSeg.segments,
              requestedSegmentIds: item.segmentIds,
              effectivePrincipal,
              operationId: "segmentation.overlay",
            })
            const authorizedSegIds = selected.map((s) => s.segmentId)
            for (const sid of authorizedSegIds) allTouchedSegmentIds.add(sid)
            const display = resolveDisplayAliases(item)
            assertScaleBudget(display.scaleFactor, maxScaleFactor)
            const centerLPS =
              item.centerLPS ??
              (item.sliceIndex === undefined && item.crop === undefined
                ? sharedAnchorLPS
                : undefined)
            const sizePx =
              item.sizePx ??
              (centerLPS !== undefined && item.extentMm === undefined
                ? (sharedCommentSizePx ?? DEFAULT_ANCHOR_ROI_SIZE_PX)
                : undefined)
            const workerSegments: WorkerObsSegmentSpec[] = selected.map(
              (seg) => ({
                segmentId: seg.segmentId,
                segmentNumber: seg.segmentNumber,
                label: seg.label,
                checkpointManifest: seg.checkpointManifest,
                checkpointPayloadPath: seg.checkpointPayloadPath,
                ...(item.segmentColors?.[seg.segmentId]
                  ? { colorRgb: item.segmentColors[seg.segmentId] }
                  : {}),
              }),
            )
            resultObj = await withEphemeralObsOutputDir(
              ctx.store,
              async (tmpDir) => {
                workerCallsExecuted += 1
                const workerRes =
                  await options.observationWorkerAdapter!.executeSegmentationOverlay(
                    {
                      schemaVersion: SCHEMA_VERSION,
                      volume: loadedVol.workerSpec,
                      segmentationGrid: targetSeg.regularGrid,
                      segments: workerSegments,
                      outputDir: tmpDir,
                      allowedInputRoot: ctx.store.paths.assetsRootDir,
                      allowedOutputRoot: tmpDir,
                      plane: item.plane,
                      ...(item.sliceIndex !== undefined
                        ? { sliceIndex: item.sliceIndex }
                        : {}),
                      ...(item.crop !== undefined ? { crop: item.crop } : {}),
                      ...(centerLPS !== undefined ? { centerLPS } : {}),
                      ...(sizePx !== undefined ? { sizePx } : {}),
                      ...(item.extentMm !== undefined
                        ? { extentMm: item.extentMm }
                        : {}),
                      opacity: item.opacity,
                      ...(item.windowWidth !== undefined
                        ? { windowWidth: item.windowWidth }
                        : input.windowWidth !== undefined
                          ? { windowWidth: input.windowWidth }
                          : {}),
                      ...(item.windowLevel !== undefined
                        ? { windowLevel: item.windowLevel }
                        : input.windowLevel !== undefined
                          ? { windowLevel: input.windowLevel }
                          : {}),
                      rotateDeg: item.rotateDeg,
                      flipHorizontal: display.flipHorizontal,
                      flipVertical: display.flipVertical,
                      scaleFactor: display.scaleFactor,
                      downsampleFactor: item.downsampleFactor,
                      providerDownsampleScale: item.providerDownsampleScale,
                      allowMissingFrame: item.allowMissingFrame,
                      maxPixels,
                      maxScaleFactor,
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
                const r = workerRes.result
                const base = commitRenderedSliceObservation({
                  store: ctx.store,
                  workspaceId: ctx.workspaceId,
                  projectId,
                  volume: input.volume,
                  tmpDir,
                  render: r,
                  samplingScale: "overlay",
                  ownerRunId: input.runId,
                  segmentIds: authorizedSegIds,
                  commentGrantId: effectiveGrantId,
                })
                itemAssets.push(base.image)
                allProducedAssetIds.add(base.image.assetId)
                itemFrames = 1
                itemPixels = base.widthPx * base.heightPx
                itemBytes = r.pngByteLength
                return SegmentationOverlayOutputSchema.parse({
                  ...base,
                  segmentation: segRef,
                  visibleSegments: r.visibleSegments,
                  hitCountsOnSlice: r.hitCountsOnSlice,
                  overlapPixelCount: r.overlapPixelCount,
                }) as Record<string, unknown>
              },
            )
          } else if (item.kind === "segmentation.inspect") {
            const segRef = item.segmentation ?? input.segmentation
            if (!segRef) {
              throw new CoreStoreError(
                "INVALID_ARGUMENT",
                `segmentation.inspect item "${item.itemId}" requires a pinned segmentation reference.`,
              )
            }
            const loadedFull =
              fullCandidateSeg &&
              input.segmentation &&
              refEquals(segRef, input.segmentation)
                ? fullCandidateSeg
                : loadPinnedSegmentationForProject(ctx.store, projectId, segRef)
            const allowed = effectiveAllowedSegments
            let segments = loadedFull.segPayload.segments
            if (item.segmentIds && item.segmentIds.length > 0) {
              const byId = new Map(segments.map((s) => [s.segmentId, s]))
              const filtered: SegmentationSegmentRecord[] = []
              for (const reqId of item.segmentIds) {
                const found = byId.get(reqId)
                if (!found) {
                  throw new CoreStoreError(
                    "RESOURCE_NOT_FOUND",
                    `Segment "${reqId}" does not exist in segmentation ${segRef.id}@${segRef.revision}.`,
                    { details: { segmentId: reqId, segmentation: segRef } },
                  )
                }
                filtered.push(found)
              }
              segments = filtered
            } else if (allowed !== null) {
              const allowedSet = new Set(allowed)
              segments = segments.filter((s) => allowedSet.has(s.segmentId))
            }
            const segIdSet = new Set(segments.map((s) => s.segmentId))
            for (const sid of segIdSet) allTouchedSegmentIds.add(sid)
            const overlapSummary = loadedFull.segPayload.overlapSummary.filter(
              (ov) =>
                segIdSet.has(ov.segmentIds[0]) && segIdSet.has(ov.segmentIds[1]),
            )
            resultObj = {
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              segmentation: segRef,
              readOnly: true,
              targetVolume: loadedFull.segPayload.targetVolume,
              regularGrid: loadedFull.segPayload.regularGrid,
              segmentCount: segments.length,
              segments,
              overlapSummary,
              contentDigestSha256: loadedFull.segPayload.contentDigestSha256,
              segmentationLogicalDigestSha256:
                loadedFull.segPayload.segmentationLogicalDigestSha256,
            }
          } else if (item.kind === "spatial.volume") {
            const segRef = item.segmentation ?? input.segmentation
            if (!segRef) {
              throw new CoreStoreError(
                "INVALID_ARGUMENT",
                `spatial.volume item "${item.itemId}" requires a pinned segmentation reference.`,
              )
            }
            const loadedFull =
              fullCandidateSeg &&
              input.segmentation &&
              refEquals(segRef, input.segmentation)
                ? fullCandidateSeg
                : loadPinnedSegmentationForProject(ctx.store, projectId, segRef)
            const allowed = effectiveAllowedSegments
            let segments = loadedFull.segPayload.segments
            if (item.segmentIds && item.segmentIds.length > 0) {
              const byId = new Map(segments.map((s) => [s.segmentId, s]))
              const filtered: SegmentationSegmentRecord[] = []
              for (const reqId of item.segmentIds) {
                const found = byId.get(reqId)
                if (!found) {
                  throw new CoreStoreError(
                    "RESOURCE_NOT_FOUND",
                    `Segment "${reqId}" does not exist in segmentation ${segRef.id}@${segRef.revision}.`,
                    { details: { segmentId: reqId, segmentation: segRef } },
                  )
                }
                filtered.push(found)
              }
              segments = filtered
            } else if (allowed !== null) {
              const allowedSet = new Set(allowed)
              segments = segments.filter((s) => allowedSet.has(s.segmentId))
            }
            for (const s of segments) allTouchedSegmentIds.add(s.segmentId)
            const voxelVolumeMm3 = Math.abs(
              computeAffineDeterminant(
                loadedFull.segPayload.regularGrid.voxelToWorld,
              ),
            )
            const segStats = segments.map((s) => {
              const volMm3 = normZero(
                Number((s.voxelCount * voxelVolumeMm3).toFixed(6)),
              )
              const volMl = normZero(Number((volMm3 / 1000).toFixed(6)))
              return {
                segmentId: s.segmentId,
                segmentNumber: s.segmentNumber,
                label: s.label,
                voxelCount: s.voxelCount,
                volumeMm3: volMm3,
                volumeMl: volMl,
                bboxIjk: s.bboxIjk,
                logicalMaskSha256: s.logicalMaskSha256,
                objectDigestSha256: s.objectDigestSha256,
              }
            })
            const totalVoxelCount = segStats.reduce(
              (acc, s) => acc + s.voxelCount,
              0,
            )
            const totalVolumeMm3 = normZero(
              Number(
                segStats.reduce((acc, s) => acc + s.volumeMm3, 0).toFixed(6),
              ),
            )
            resultObj = {
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              readOnly: true,
              sourceSegmentation: segRef,
              frameId: loadedFull.segPayload.regularGrid.spatial.frameId,
              voxelVolumeMm3: normZero(Number(voxelVolumeMm3.toFixed(6))),
              segmentCount: segStats.length,
              totalVoxelCount,
              totalVolumeMm3,
              totalVolumeMl: normZero(
                Number((totalVolumeMm3 / 1000).toFixed(6)),
              ),
              segments: segStats,
            }
          } else {
            // history.diff
            const fromRef = item.from ?? resolvedBaselineRef
            const toRef = item.to ?? input.segmentation
            if (!fromRef || !toRef) {
              throw new CoreStoreError(
                "INVALID_ARGUMENT",
                `history.diff item "${item.itemId}" requires "from" (or baselineSegmentation) and "to" (or segmentation).`,
              )
            }
            const fromLoaded =
              fullBaselineSeg &&
              resolvedBaselineRef &&
              refEquals(fromRef, resolvedBaselineRef)
                ? fullBaselineSeg
                : loadPinnedSegmentationForProject(ctx.store, projectId, fromRef)
            const toLoaded =
              fullCandidateSeg &&
              input.segmentation &&
              refEquals(toRef, input.segmentation)
                ? fullCandidateSeg
                : loadPinnedSegmentationForProject(ctx.store, projectId, toRef)
            const filterSegs = (segs: readonly SegmentationSegmentRecord[]) => {
              let out = [...segs]
              if (item.segmentIds && item.segmentIds.length > 0) {
                const reqSet = new Set(item.segmentIds)
                out = out.filter((s) => reqSet.has(s.segmentId))
              } else if (effectiveAllowedSegments !== null) {
                const allowSet = new Set(effectiveAllowedSegments)
                out = out.filter((s) => allowSet.has(s.segmentId))
              }
              return out
            }
            const fromSegs = filterSegs(fromLoaded.segPayload.segments)
            const toSegs = filterSegs(toLoaded.segPayload.segments)
            for (const s of toSegs) allTouchedSegmentIds.add(s.segmentId)

            if (!options?.historyWorkerAdapter) {
              throw new CoreStoreError(
                "WORKER_UNAVAILABLE",
                "Spatial worker history adapter is not configured for history.diff.",
                { retryable: true },
              )
            }
            workerCallsExecuted += 1
            const workerRes =
              await options.historyWorkerAdapter.executeHistoryDiff(
                {
                  regularGrid: toLoaded.segPayload.regularGrid,
                  fromSegments: fromSegs.map((s) =>
                    buildWorkerHistorySegmentInput(ctx.store, s),
                  ),
                  toSegments: toSegs.map((s) =>
                    buildWorkerHistorySegmentInput(ctx.store, s),
                  ),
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
            const wr = workerRes.result
            resultObj = HistoryDiffOutputSchema.parse({
              schemaVersion: SCHEMA_VERSION,
              workspaceId: ctx.workspaceId,
              projectId,
              from: fromRef,
              to: toRef,
              unchanged: wr.unchanged,
              fromContentDigestSha256:
                fromLoaded.segPayload.contentDigestSha256,
              toContentDigestSha256: toLoaded.segPayload.contentDigestSha256,
              totals: wr.totals,
              segments: item.includePerSliceDiffs
                ? wr.segments
                : wr.segments.map((s) => {
                    const copy = { ...s }
                    delete copy.perSliceDiffs
                    return copy
                  }),
              recoveryDiagnostics: wr.recoveryDiagnostics,
            }) as Record<string, unknown>
          }

          const elapsed = Math.max(1, Math.ceil(performance.now() - itemT0))
          if (isComputeItem) {
            computeMs += elapsed
          } else {
            observationMs += elapsed
          }
          if (firstEvidenceElapsedMs === null) {
            firstEvidenceElapsedMs = Math.max(
              1,
              Math.ceil(performance.now() - tBundleStart),
            )
          }

          deliveredFramesTotal += itemFrames
          deliveredPixelsTotal += itemPixels
          deliveredBytesTotal += itemBytes
          requestedFramesTotal += itemFrames
          requestedPixelsTotal += itemPixels

          dedupSuccessCache.set(dedupDigest, {
            primaryItemId: item.itemId,
            result: resultObj,
            assetRefs: itemAssets,
            framesRequested: itemFrames,
            pixelsRequested: itemPixels,
          })

          return {
            index,
            itemId: item.itemId,
            stepId,
            operationId: item.kind,
            operationVersion: BUNDLE_ITEM_OPERATION_VERSION,
            status: "ok",
            elapsedMs: elapsed,
            framesDelivered: itemFrames,
            pixelsRequested: itemPixels,
            pixelsDelivered: itemPixels,
            bytesDelivered: itemBytes,
            deduplicated: false,
            deduplicatedFromItemId: null,
            inputDigestSha256: dedupDigest,
            assetRefs: itemAssets,
            result: resultObj,
          }
        } catch (err) {
          const elapsed = Math.max(1, Math.ceil(performance.now() - itemT0))
          const coreErr =
            err instanceof CoreStoreError
              ? err
              : new CoreStoreError(
                  "INTERNAL_ERROR",
                  err instanceof Error ? err.message : "Item execution failed.",
                  { retryable: true },
                )
          const itemStatus =
            coreErr.code === "PERMISSION_DENIED" ? "unauthorized" : "failed"
          const isRetryable =
            itemStatus === "unauthorized" ? false : coreErr.retryable
          requestedFramesTotal += est.frames
          requestedPixelsTotal += est.pixels
          missingItems.push({
            index,
            itemId: item.itemId,
            operationId: item.kind,
            status: itemStatus,
            code: coreErr.code,
            message: coreErr.message,
            retryable: isRetryable,
            retryReason:
              (typeof coreErr.details?.reason === "string"
                ? coreErr.details.reason
                : coreErr.code) || "ITEM_FAILED",
          })
          if (isRetryable) {
            retryableFillInItems.push(item)
          }
          return {
            index,
            itemId: item.itemId,
            stepId,
            operationId: item.kind,
            operationVersion: BUNDLE_ITEM_OPERATION_VERSION,
            status: itemStatus,
            elapsedMs: elapsed,
            framesDelivered: 0,
            pixelsRequested: est.pixels,
            pixelsDelivered: 0,
            bytesDelivered: 0,
            deduplicated: false,
            deduplicatedFromItemId: null,
            inputDigestSha256: dedupDigest,
            assetRefs: [],
            error: {
              code: coreErr.code,
              message: coreErr.message,
              retryable: isRetryable,
              ...(typeof coreErr.details?.reason === "string"
                ? { reason: coreErr.details.reason }
                : {}),
              ...(coreErr.details ? { details: coreErr.details } : {}),
            },
          }
        }
      }

      // Execute strictly in deterministic order (honoring intra-bundle dedup and budget cutoffs cleanly)
      for (let i = 0; i < requestedItems.length; i += 1) {
        resultsByIndex[i] = await executeSingleItem(requestedItems[i], i)
      }

      const succeededItems = resultsByIndex.filter(
        (r) => r.status === "ok",
      ).length
      const failedItems = resultsByIndex.filter(
        (r) => r.status === "failed",
      ).length
      const skippedBudgetItems = resultsByIndex.filter(
        (r) => r.status === "skipped_budget",
      ).length
      const unauthorizedItems = resultsByIndex.filter(
        (r) => r.status === "unauthorized",
      ).length
      const deduplicatedItems = resultsByIndex.filter(
        (r) => r.deduplicated,
      ).length

      // Fail closed with 403 if EVERY item was unauthorized
      if (succeededItems === 0 && unauthorizedItems === resultsByIndex.length) {
        const firstUnauth = resultsByIndex[0]
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          firstUnauth?.error?.message ??
            "Principal is not authorized to execute any item in this observation bundle.",
          {
            details: {
              reason: "SEGMENT_NOT_AUTHORIZED",
              unauthorizedItemIds: resultsByIndex.map((r) => r.itemId),
            },
          },
        )
      }

      const totalElapsedMs = Math.max(
        1,
        Math.ceil(performance.now() - tBundleStart),
      )

      // 6. Construct VerificationEvidenceBundle if mode === "verification"
      let verificationEvidence: VerificationEvidenceBundle | undefined
      let verificationRetryPillars: VerificationPillarName[] = []
      if (
        input.mode === "verification" &&
        input.segmentation &&
        resolvedBaselineRef &&
        fullCandidateSeg &&
        fullBaselineSeg
      ) {
        const prevPillars = priorVerification?.evidence.pillars ?? {}
        const candidateHash = computeSegmentationContentHash(
          fullCandidateSeg.segPayload,
        ).contentHash
        const baselineHash = computeSegmentationContentHash(
          fullBaselineSeg.segPayload,
        ).contentHash

        let changeScope: VerificationChangeScopePillar | undefined =
          prevPillars.changeScope
        let spatialMapping: VerificationSpatialMappingPillar | undefined =
          prevPillars.spatialMapping
        let integrity: VerificationIntegrityPillar | undefined =
          prevPillars.integrity
        let boundaryCheck: VerificationBoundaryCheckPillar | undefined =
          prevPillars.boundaryCheck

        const byItemId = new Map(resultsByIndex.map((r) => [r.itemId, r]))

        // Pillar 1: changeScope
        if (requestedVerificationPillars.includes("changeScope")) {
          const itemRes =
            byItemId.get(VERIFICATION_CHANGE_SCOPE_ITEM_ID) ??
            resultsByIndex.find((r) => r.operationId === "history.diff")
          if (itemRes?.status === "ok" && itemRes.result) {
            const diffOut = HistoryDiffOutputSchema.parse(itemRes.result)
            const changedSliceSet = new Set<number>()
            let totalUnchanged = 0
            const perSeg: VerificationSegmentChangeSummary[] =
              diffOut.segments.map((seg) => {
                for (const z of seg.changedSlices) changedSliceSet.add(z)
                totalUnchanged += Math.max(
                  0,
                  Math.min(seg.voxelCountBefore, seg.voxelCountAfter),
                )
                return {
                  segmentId: seg.segmentId,
                  segmentNumber: seg.segmentNumber,
                  label: seg.label,
                  unchanged: seg.unchanged,
                  addedVoxels: seg.addedVoxels,
                  removedVoxels: seg.removedVoxels,
                  netDeltaVoxels: seg.netDeltaVoxels,
                  volumeDeltaMm3: seg.volumeDeltaMm3,
                  changedSlices: seg.changedSlices,
                  changedBboxIjk: seg.changedBboxIjk,
                }
              })
            const changedSlices = [...changedSliceSet].sort((a, b) => a - b)
            changeScope = {
              status: "ok",
              affectedSliceRange:
                changedSlices.length > 0
                  ? [changedSlices[0], changedSlices[changedSlices.length - 1]]
                  : null,
              changedSlices,
              addedVoxels: diffOut.totals.addedVoxels,
              removedVoxels: diffOut.totals.removedVoxels,
              unchangedVoxels: totalUnchanged,
              netDeltaVoxels: diffOut.totals.netDeltaVoxels,
              volumeDeltaMm3: diffOut.totals.volumeDeltaMm3,
              volumeDeltaMl: diffOut.totals.volumeDeltaMl,
              perSegmentDiffs: perSeg,
            }
          } else {
            changeScope = {
              status: itemRes ? "failed" : "missing",
              errorMessage:
                itemRes?.error?.message ?? "changeScope evidence was not produced.",
            }
            verificationRetryPillars.push("changeScope")
          }
        }

        // Pillar 2: spatialMapping
        if (requestedVerificationPillars.includes("spatialMapping")) {
          const itemRes =
            byItemId.get(VERIFICATION_SPATIAL_MAPPING_ITEM_ID) ??
            resultsByIndex.find((r) => r.operationId === "segmentation.overlay")
          if (itemRes?.status === "ok" && itemRes.result) {
            const ovOut = SegmentationOverlayOutputSchema.parse(itemRes.result)
            const gridCmp = compareGrids(
              volGrid,
              fullCandidateSeg.segPayload.regularGrid,
              DEFAULT_GEOMETRY_TOLERANCE_MM,
            )
            const regularGridMatch =
              gridCmp.sameFrame &&
              gridCmp.sameDimensions &&
              gridCmp.maxAffineDiffMm <= DEFAULT_GEOMETRY_TOLERANCE_MM
            spatialMapping = {
              status: regularGridMatch ? "ok" : "failed",
              frameId: ovOut.frameId,
              regularGridMatch,
              maxAffineDiffMm: normZero(gridCmp.maxAffineDiffMm),
              plane: ovOut.plane,
              sliceIndex: ovOut.sliceIndex,
              originLPS: ovOut.originLPS,
              stepULPS: ovOut.stepULPS,
              stepVLPS: ovOut.stepVLPS,
              widthPx: ovOut.widthPx,
              heightPx: ovOut.heightPx,
              windowWidth: ovOut.windowWidth,
              windowLevel: ovOut.windowLevel,
              image: ovOut.image,
            }
          } else {
            spatialMapping = {
              status: itemRes ? "failed" : "missing",
              errorMessage:
                itemRes?.error?.message ??
                "spatialMapping overlay evidence was not produced.",
            }
            verificationRetryPillars.push("spatialMapping")
          }
        }

        // Pillar 3: integrity
        if (requestedVerificationPillars.includes("integrity")) {
          const itemRes = byItemId.get(VERIFICATION_INTEGRITY_ITEM_ID)
          if (!itemRes || itemRes.status === "ok") {
            integrity = checkCandidateIntegrity({
              store: ctx.store,
              projectId,
              baselineRef: resolvedBaselineRef,
              candidateRef: input.segmentation,
              candidateLoaded: fullCandidateSeg,
              baselineLoaded: fullBaselineSeg,
            }).pillar
          } else {
            integrity = {
              status: "failed",
              errorMessage:
                itemRes.error?.message ?? "integrity verification item failed.",
            }
            verificationRetryPillars.push("integrity")
          }
        }

        // Pillar 4: boundaryCheck
        if (requestedVerificationPillars.includes("boundaryCheck")) {
          const itemRes = byItemId.get(VERIFICATION_BOUNDARY_CHECK_ITEM_ID)
          if (!itemRes || itemRes.status === "ok") {
            const boundsCheck = checkSegmentGridBounds(
              fullCandidateSeg.segPayload.segments,
              fullCandidateSeg.segPayload.regularGrid,
            )
            const issues = [...boundsCheck.issues]
            let outOfRoiVoxelCount = 0
            let unauthorizedSegmentCount = 0
            const checkedSegmentIds: string[] = []
            const baselineById = new Map(
              fullBaselineSeg.segPayload.segments.map((s) => [s.segmentId, s]),
            )
            const changedCandSegs = fullCandidateSeg.segPayload.segments.filter(
              (candSeg) => {
                const baseSeg = baselineById.get(candSeg.segmentId)
                return (
                  !baseSeg ||
                  baseSeg.logicalMaskSha256 !== candSeg.logicalMaskSha256
                )
              },
            )

            // B3: If roiIjk is present and changeScope diffs are absent, compute real diff via historyWorkerAdapter or fail closed!
            let boundarySegmentDiffs:
              | readonly {
                  readonly segmentId: string
                  readonly unchanged: boolean
                  readonly addedVoxels: number
                  readonly removedVoxels: number
                  readonly changedSlices: readonly number[]
                  readonly changedBboxIjk: MaskBboxXYZHalfOpen | null
                }[]
              | null = changeScope?.perSegmentDiffs ?? null
            let boundaryDiffUnavailableReason: string | null = null

            if (
              input.roiIjk &&
              changedCandSegs.length > 0 &&
              boundarySegmentDiffs === null
            ) {
              if (!options?.historyWorkerAdapter) {
                boundaryDiffUnavailableReason = "BOUNDARY_CHECK_REQUIRES_DIFF"
                issues.push(
                  "Cannot verify roiIjk boundary compliance without diff evidence (historyWorkerAdapter or changeScope pillar required).",
                )
              } else {
                const diffRes =
                  await options.historyWorkerAdapter.executeHistoryDiff(
                    {
                      regularGrid: fullCandidateSeg.segPayload.regularGrid,
                      fromSegments: fullBaselineSeg.segPayload.segments.map(
                        (s) => buildWorkerHistorySegmentInput(ctx.store, s),
                      ),
                      toSegments: fullCandidateSeg.segPayload.segments.map(
                        (s) => buildWorkerHistorySegmentInput(ctx.store, s),
                      ),
                      emitPatches: false,
                      verifyMasks: false,
                      allowedInputRoot: ctx.store.paths.assetsRootDir,
                    },
                    { signal: ctx.signal },
                  )
                if (!diffRes.ok) {
                  boundaryDiffUnavailableReason = "BOUNDARY_CHECK_REQUIRES_DIFF"
                  issues.push(
                    sanitizePublicMessage(
                      diffRes.error.message,
                      "Failed to compute mask diff required for roiIjk boundary verification.",
                    ),
                  )
                } else {
                  boundarySegmentDiffs = diffRes.result.segments
                }
              }
            }

            for (const candSeg of changedCandSegs) {
              checkedSegmentIds.push(candSeg.segmentId)
              if (
                effectiveAllowedSegments !== null &&
                !effectiveAllowedSegments.includes(candSeg.segmentId)
              ) {
                unauthorizedSegmentCount += 1
                issues.push(
                  `Changed segment "${candSeg.segmentId}" is outside authorized allowedSegments.`,
                )
              }
              if (input.roiIjk && boundarySegmentDiffs !== null) {
                const segDiff = boundarySegmentDiffs.find(
                  (d) => d.segmentId === candSeg.segmentId,
                )
                if (!segDiff) {
                  boundaryDiffUnavailableReason = "BOUNDARY_CHECK_REQUIRES_DIFF"
                  issues.push(
                    `Missing diff entry for changed segment "${candSeg.segmentId}" during roiIjk boundary check.`,
                  )
                } else if (
                  segDiff.changedBboxIjk &&
                  bboxOutsideRoi(segDiff.changedBboxIjk, input.roiIjk)
                ) {
                  outOfRoiVoxelCount += Math.max(
                    1,
                    segDiff.addedVoxels + segDiff.removedVoxels,
                  )
                  issues.push(
                    `Changed bbox [${segDiff.changedBboxIjk.join(",")}] for segment "${candSeg.segmentId}" extends outside authorized roiIjk [${input.roiIjk.join(",")}].`,
                  )
                } else if (
                  segDiff.changedSlices.some(
                    (z) => z < input.roiIjk![4] || z >= input.roiIjk![5],
                  )
                ) {
                  outOfRoiVoxelCount += Math.max(
                    1,
                    segDiff.addedVoxels + segDiff.removedVoxels,
                  )
                  issues.push(
                    `Changed slices [${segDiff.changedSlices.join(",")}] for segment "${candSeg.segmentId}" extend outside authorized roiIjk z-range [${input.roiIjk[4]},${input.roiIjk[5]}).`,
                  )
                } else if (!segDiff.unchanged && !segDiff.changedBboxIjk) {
                  boundaryDiffUnavailableReason = "BOUNDARY_CHECK_REQUIRES_DIFF"
                  issues.push(
                    `Changed segment "${candSeg.segmentId}" is missing changedBboxIjk for roiIjk boundary check.`,
                  )
                }
              }
            }
            const ok =
              boundaryDiffUnavailableReason === null &&
              outOfRoiVoxelCount === 0 &&
              boundsCheck.outOfGridBoundsCount === 0 &&
              unauthorizedSegmentCount === 0
            boundaryCheck = {
              status: ok ? "ok" : "failed",
              outOfRoiVoxelCount,
              outOfGridBoundsCount: boundsCheck.outOfGridBoundsCount,
              unauthorizedSegmentCount,
              roiIjk: input.roiIjk ?? null,
              checkedSegmentIds,
              ...(issues.length > 0 ? { issues } : {}),
              ...(boundaryDiffUnavailableReason
                ? { errorMessage: boundaryDiffUnavailableReason }
                : {}),
            }
          } else {
            boundaryCheck = {
              status: "failed",
              errorMessage:
                itemRes.error?.message ?? "boundaryCheck verification item failed.",
            }
            verificationRetryPillars.push("boundaryCheck")
          }
        }

        const missingPillars: VerificationPillarName[] = []
        const failedPillars: VerificationPillarName[] = []
        const pillarEntries: Array<
          [VerificationPillarName, { status: string } | undefined]
        > = [
          ["changeScope", changeScope],
          ["spatialMapping", spatialMapping],
          ["integrity", integrity],
          ["boundaryCheck", boundaryCheck],
        ]
        for (const [name, val] of pillarEntries) {
          if (!val || val.status === "missing") {
            missingPillars.push(name)
          } else if (val.status !== "ok") {
            failedPillars.push(name)
          }
        }

        const verificationId = `ver-${randomUUID().replaceAll("-", "").slice(0, 16)}`
        const generatedAt = nowFn()
        verificationEvidence = VerificationEvidenceBundleSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          verificationId,
          bundleId,
          ...(input.draftId ? { draftId: input.draftId } : {}),
          volume: input.volume,
          baseline: resolvedBaselineRef,
          baselineContentHash: baselineHash,
          candidate: input.segmentation,
          candidateContentHash: candidateHash,
          candidateDigestSha256:
            fullCandidateSeg.segPayload.segmentationLogicalDigestSha256,
          status:
            missingPillars.length === 0 && failedPillars.length === 0
              ? "complete"
              : missingPillars.length > 0
                ? "incomplete"
                : "failed",
          generatedAt,
          pillars: {
            ...(changeScope ? { changeScope } : {}),
            ...(spatialMapping ? { spatialMapping } : {}),
            ...(integrity ? { integrity } : {}),
            ...(boundaryCheck ? { boundaryCheck } : {}),
          },
          missingPillars,
          failedPillars,
        })

        ctx.store.saveVerificationBundle({
          workspaceId: ctx.workspaceId,
          projectId,
          verificationId,
          bundleId,
          ...(input.draftId ? { draftId: input.draftId } : {}),
          evidence: verificationEvidence,
          createdAt: generatedAt,
        })
      }

      // 7. Compute overall status & same-revision fillInSpec
      const status: ObservationBundleOutput["status"] =
        missingItems.length === 0 &&
        (!verificationEvidence || verificationEvidence.status === "complete")
          ? "ok"
          : succeededItems > 0 ||
              (verificationEvidence !== undefined &&
                verificationEvidence.missingPillars.length < 4)
            ? "partial"
            : "failed"

      const fillInSpec: ObservationBundleFillInSpec | null =
        retryableFillInItems.length > 0 ||
        (verificationEvidence !== undefined &&
          verificationEvidence.status !== "complete" &&
          (verificationRetryPillars.length > 0 ||
            verificationEvidence.missingPillars.length > 0))
          ? {
              operationId: "observation.bundle",
              fillInForBundleId: bundleId,
              volume: input.volume,
              ...(input.segmentation ? { segmentation: input.segmentation } : {}),
              ...(resolvedBaselineRef
                ? { baselineSegmentation: resolvedBaselineRef }
                : {}),
              ...(input.draftId ? { draftId: input.draftId } : {}),
              frameId: volGrid.spatial.frameId,
              ...(sharedAnchorLPS ? { anchorLPS: sharedAnchorLPS } : {}),
              ...(input.commentId ? { commentId: input.commentId } : {}),
              ...(input.roiIjk ? { roiIjk: input.roiIjk } : {}),
              mode: input.mode,
              ...(input.mode === "verification"
                ? {
                    verificationPillars: [
                      ...new Set([
                        ...verificationRetryPillars,
                        ...(verificationEvidence?.missingPillars ?? []),
                      ]),
                    ],
                  }
                : {}),
              ...(input.windowWidth !== undefined
                ? { windowWidth: input.windowWidth }
                : {}),
              ...(input.windowLevel !== undefined
                ? { windowLevel: input.windowLevel }
                : {}),
              ...(input.runId ? { runId: input.runId } : {}),
              items: retryableFillInItems,
            }
          : null

      // 8. Record composite observation into Research Run ledger (charging ONLY real delivered pixels/frames/bytes!)
      let runAccounting: ObservationRunAccounting | undefined
      if (input.runId && succeededItems > 0) {
        const assetIdsList = [...allProducedAssetIds]
        const primaryImageAssetId = assetIdsList[0]
        const companionImageAssetIds = assetIdsList.slice(1)
        const touchedSegs = [...allTouchedSegmentIds].sort()
        const inputsList: ArtifactRef[] = [
          input.volume,
          ...(input.segmentation ? [input.segmentation] : []),
          ...(resolvedBaselineRef ? [resolvedBaselineRef] : []),
        ]
        const delta: ObservationBudgetCounters = {
          observations: 1,
          frames: deliveredFramesTotal,
          pixels: deliveredPixelsTotal,
          bytes: deliveredBytesTotal,
          elapsedMs: totalElapsedMs,
        }
        const sanitizedParams: Record<string, unknown> = {
          bundleId,
          mode: input.mode,
          status,
          totalItems: requestedItems.length,
          succeededItems,
          deduplicatedItems,
          deduplicatedPixelsSaved,
        }
        const obsRef: ResearchRunObservationRef = {
          observationId: bundleId,
          ...(primaryImageAssetId ? { imageAssetId: primaryImageAssetId } : {}),
          ...(companionImageAssetIds.length > 0
            ? { companionImageAssetIds }
            : {}),
          frameCount: deliveredFramesTotal,
          pixelCount: deliveredPixelsTotal,
          byteLength: deliveredBytesTotal,
          missingFrameCount: missingItems.length,
          ...(touchedSegs.length > 0 ? { segmentIds: touchedSegs } : {}),
          reconstructionRecipe: buildReconstructionRecipe(
            "observation.bundle",
            inputsList,
            sanitizedParams,
          ),
          engineVersion: CORE_ENGINE_VERSION,
          durationMs: totalElapsedMs,
        }
        runAccounting = ctx.store.recordResearchRunObservation({
          projectId,
          runId: input.runId,
          actorId: ctx.principal.actorId,
          stepId: input.stepId,
          parentStepId: input.parentStepId ?? null,
          operationId: "observation.bundle",
          operationVersion: "1.0.0",
          params: sanitizedParams,
          inputs: inputsList,
          observationRef: obsRef,
          delta,
          buildBudgetExceededError: (errCtx) =>
            buildNarrowingErrorSpec({
              runId: input.runId!,
              operationId: "observation.bundle",
              plane: "axial",
              requestedSliceIndices: [],
              requestedVoxelBounds: {
                xRange: [0, volGrid.dimensionsXYZ[0]],
                yRange: [0, volGrid.dimensionsXYZ[1]],
                zRange: [0, volGrid.dimensionsXYZ[2]],
              },
              ...errCtx,
            }),
        })
      }

      return ObservationBundleOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        bundleId,
        workspaceId: ctx.workspaceId,
        projectId,
        mode: input.mode,
        status,
        readOnly: true,
        pinnedSnapshot: {
          volume: input.volume,
          volumeContentSha256: loadedVol.contentSha256,
          ...(input.segmentation && loadedSeg
            ? {
                segmentation: input.segmentation,
                segmentationContentSha256: loadedSeg.contentSha256,
              }
            : {}),
          ...(resolvedBaselineRef && fullBaselineSeg
            ? {
                baselineSegmentation: resolvedBaselineRef,
                baselineSegmentationContentSha256:
                  fullBaselineSeg.revision.contentSha256,
              }
            : {}),
          frameId: volGrid.spatial.frameId,
          ...(input.draftId ? { draftId: input.draftId } : {}),
          ...(sharedAnchorLPS ? { anchorLPS: sharedAnchorLPS } : {}),
          ...(input.commentId ? { commentId: input.commentId } : {}),
        },
        items: resultsByIndex,
        missingItems,
        fillInSpec,
        metrics: {
          totalItems: resultsByIndex.length,
          succeededItems,
          failedItems,
          skippedBudgetItems,
          unauthorizedItems,
          deduplicatedItems,
          workerCallsExecuted,
          framesRequested: requestedFramesTotal,
          framesDelivered: deliveredFramesTotal,
          pixelsRequested: requestedPixelsTotal,
          pixelsDelivered: deliveredPixelsTotal,
          deduplicatedPixelsSaved,
          bytesDelivered: deliveredBytesTotal,
          firstEvidenceElapsedMs,
          totalElapsedMs,
          segmentsBreakdown: {
            observationMs,
            computeMs,
            humanWaitMs: 0,
          },
        },
        ...(verificationEvidence ? { verificationEvidence } : {}),
        ...(runAccounting ? { runAccounting } : {}),
        observationViewState: {
          independent: true,
          ownerRunId: input.runId ?? null,
          userViewportMutated: false,
        },
      })
    },
  })

  return registry
}
