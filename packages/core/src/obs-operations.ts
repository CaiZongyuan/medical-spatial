import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import { performance } from "node:perf_hooks"
import {
  type ApiError,
  type ArtifactRef,
  ArtifactRefSchema,
  type AuthPrincipal,
  type CommentGrantRecord,
  CtVolumePayloadSchema,
  DEFAULT_GEOMETRY_TOLERANCE_MM,
  DEFAULT_MAX_OBSERVATION_PIXELS,
  DEFAULT_MAX_OBSERVATION_SCALE_FACTOR,
  DEFAULT_MAX_SAMPLE_POINTS,
  DEFAULT_MAX_SAMPLE_ROI_VOXELS,
  type ImageCropInput,
  ImageCropInputSchema,
  type ImageCropOutput,
  ImageCropOutputSchema,
  type ImageMontageInput,
  ImageMontageInputSchema,
  type ImageMontageOutput,
  ImageMontageOutputSchema,
  type ImageOverviewInput,
  ImageOverviewInputSchema,
  type ImageOverviewOutput,
  ImageOverviewOutputSchema,
  type ImageSampleInput,
  ImageSampleInputSchema,
  type ImageSampleOutput,
  ImageSampleOutputSchema,
  type ImageSliceInput,
  ImageSliceInputSchema,
  type ImageSliceOutput,
  ImageSliceOutputSchema,
  type MaskCheckpointManifest,
  MaskCheckpointManifestSchema,
  NiftiSegmentationPayloadSchema,
  NiftiVolumePayloadSchema,
  type ObservationBudgetCounters,
  type ObservationBudgetExceededDetails,
  type ObservationBudgetRemaining,
  type ObservationNarrowingOption,
  type ObservationPlane,
  type ObservationResolvedAnchor,
  type ObservationRunAccounting,
  type ObservationSamplingScale,
  type ObservationUncoveredRange,
  type ObservationViewState,
  ObservationViewStateSchema,
  type RegularGrid,
  type ResearchRunObservationLedger,
  type ResearchRunObservationRef,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SafeIdSchema,
  type SegmentationOverlayInput,
  SegmentationOverlayInputSchema,
  type SegmentationOverlayOutput,
  SegmentationOverlayOutputSchema,
  SegmentationPayloadSchema,
  type Vec3,
  type ViewerSnapshotInput,
  ViewerSnapshotInputSchema,
  type ViewerSnapshotOutput,
  ViewerSnapshotOutputSchema,
  VolumePayloadSchema,
  type WorkerImageCropPayload,
  type WorkerImageMontageData,
  type WorkerImageMontagePayload,
  type WorkerImageOverviewData,
  type WorkerImageOverviewPayload,
  type WorkerImageSampleData,
  type WorkerImageSamplePayload,
  type WorkerImageSlicePayload,
  type WorkerObsRenderData,
  type WorkerObsSegmentSpec,
  type WorkerObsVolumeSpec,
  type WorkerSegmentationOverlayData,
  type WorkerSegmentationOverlayPayload,
} from "@medical-spatial/contracts"
import { compareGrids } from "@medical-spatial/spatial"
import { sha256CanonicalJson } from "./canonical.js"
import { assertCommentGrantAuthorizedInAuthHook } from "./comment-operations.js"
import { CoreStoreError } from "./errors.js"
import type { OperationRegistry } from "./operation-registry.js"
import { resolveContainedPath } from "./paths.js"
import {
  assertRunAuthorizedForPrincipal,
  resolveEffectivePrincipalForGrant,
} from "./run-operations.js"
import {
  assertSegmentsAllowedForPrincipal,
  getPrincipalAllowedSegments,
} from "./segment-scope.js"
import { CORE_ENGINE_VERSION, type WorkspaceStore } from "./store.js"
import type { LiveViewSessionRegistry } from "./view-session-bridge.js"

export type ObservationRenderWorkerResult =
  | { readonly ok: true; readonly result: WorkerObsRenderData }
  | { readonly ok: false; readonly error: ApiError }

export type ObservationSampleWorkerResult =
  | { readonly ok: true; readonly result: WorkerImageSampleData }
  | { readonly ok: false; readonly error: ApiError }

export type ObservationOverlayWorkerResult =
  | { readonly ok: true; readonly result: WorkerSegmentationOverlayData }
  | { readonly ok: false; readonly error: ApiError }

export type ObservationOverviewWorkerResult =
  | { readonly ok: true; readonly result: WorkerImageOverviewData }
  | { readonly ok: false; readonly error: ApiError }

export type ObservationMontageWorkerResult =
  | { readonly ok: true; readonly result: WorkerImageMontageData }
  | { readonly ok: false; readonly error: ApiError }

export interface ObservationWorkerAdapter {
  executeImageSlice(
    request: WorkerImageSlicePayload,
    options?: { signal?: AbortSignal },
  ): Promise<ObservationRenderWorkerResult>
  executeImageCrop(
    request: WorkerImageCropPayload,
    options?: { signal?: AbortSignal },
  ): Promise<ObservationRenderWorkerResult>
  executeImageSample(
    request: WorkerImageSamplePayload,
    options?: { signal?: AbortSignal },
  ): Promise<ObservationSampleWorkerResult>
  executeSegmentationOverlay(
    request: WorkerSegmentationOverlayPayload,
    options?: { signal?: AbortSignal },
  ): Promise<ObservationOverlayWorkerResult>
  executeImageOverview?(
    request: WorkerImageOverviewPayload,
    options?: { signal?: AbortSignal },
  ): Promise<ObservationOverviewWorkerResult>
  executeImageMontage?(
    request: WorkerImageMontagePayload,
    options?: { signal?: AbortSignal },
  ): Promise<ObservationMontageWorkerResult>
}

export interface ObservationBudgetConfig {
  readonly maxPixels?: number
  readonly maxScaleFactor?: number
  readonly maxSamplePoints?: number
  readonly maxRoiVoxels?: number
}

export interface ObservationOperationsOptions {
  readonly observationWorkerAdapter?: ObservationWorkerAdapter
  readonly budgets?: ObservationBudgetConfig
  readonly viewSessionRegistry?: LiveViewSessionRegistry
  readonly hasLiveUiSession?: (ctx: {
    readonly workspaceId: string
    readonly projectId: string
    readonly viewportId?: string
    readonly sessionId?: string
  }) => boolean
}

export interface LoadedVolumeForObs {
  readonly regularGrid: RegularGrid
  readonly workerSpec: WorkerObsVolumeSpec
  readonly contentSha256: string
}

export interface LoadedSegmentForObs {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly checkpointManifest: MaskCheckpointManifest
  readonly checkpointPayloadPath: string | null
}

export interface LoadedSegmentationForObs {
  readonly regularGrid: RegularGrid
  readonly segments: readonly LoadedSegmentForObs[]
  readonly contentSha256: string
}

export const DEFAULT_ANCHOR_ROI_SIZE_PX: [number, number] = [64, 64]

export function loadPinnedVolumeForObservation(
  store: WorkspaceStore,
  projectId: string,
  volumeRef: ArtifactRef,
): LoadedVolumeForObs {
  const rev = store.getRevision(volumeRef)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Volume revision ${volumeRef.id}@${volumeRef.revision} does not exist.`,
      { details: { artifactId: volumeRef.id, revision: volumeRef.revision } },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Volume ${volumeRef.id}@${volumeRef.revision} does not belong to project "${projectId}".`,
      {
        details: {
          projectId,
          artifactId: volumeRef.id,
          revision: volumeRef.revision,
        },
      },
    )
  }
  if (rev.kind !== "volume") {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Artifact ${volumeRef.id}@${volumeRef.revision} has kind "${rev.kind}", expected "volume".`,
      {
        details: {
          artifactId: volumeRef.id,
          revision: volumeRef.revision,
          actualKind: rev.kind,
        },
      },
    )
  }

  let regularGrid: RegularGrid
  let computeAssetId: string | undefined
  let rescaleSlope: number | undefined
  let rescaleIntercept: number | undefined
  let sliceRescale:
    | Array<{ zIndex: number; slope: number; intercept: number }>
    | undefined
  let intensityUnit: string | null = null
  let modality: string | null = null
  let displayWindow: WorkerObsVolumeSpec["displayWindow"]

  const ctParsed = CtVolumePayloadSchema.safeParse(rev.payload)
  if (ctParsed.success) {
    regularGrid = ctParsed.data.regularGrid
    computeAssetId = ctParsed.data.computeAssetId
    rescaleSlope = ctParsed.data.rescaleSlope
    rescaleIntercept = ctParsed.data.rescaleIntercept
    sliceRescale = ctParsed.data.sliceRescale.map((s) => ({
      zIndex: s.zIndex,
      slope: s.slope,
      intercept: s.intercept,
    }))
    intensityUnit = ctParsed.data.intensityUnit
    modality = ctParsed.data.modality
  } else {
    const niftiParsed = NiftiVolumePayloadSchema.safeParse(rev.payload)
    if (niftiParsed.success) {
      regularGrid = niftiParsed.data.regularGrid
      computeAssetId = niftiParsed.data.computeAssetId
      rescaleSlope = niftiParsed.data.rescaleSlope
      rescaleIntercept = niftiParsed.data.rescaleIntercept
      intensityUnit = niftiParsed.data.intensityUnit ?? null
      modality = niftiParsed.data.modality ?? null
      displayWindow =
        niftiParsed.data.displayWindow ?? niftiParsed.data.intensityCalibration
    } else {
      const volParsed = VolumePayloadSchema.safeParse(rev.payload)
      if (!volParsed.success) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `Volume ${volumeRef.id}@${volumeRef.revision} payload failed schema validation.`,
          { details: { artifactId: volumeRef.id, revision: volumeRef.revision } },
        )
      }
      regularGrid = volParsed.data.grid
      const dataBinding =
        rev.assetBindings.find((b) => b.role === "volume-data") ??
        rev.assetBindings[0]
      computeAssetId = dataBinding?.asset.assetId ?? rev.assets[0]?.assetId
      rescaleSlope = volParsed.data.rescaleSlope
      rescaleIntercept = volParsed.data.rescaleIntercept
      intensityUnit = volParsed.data.intensityUnit ?? null
    }
  }

  if (!computeAssetId) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume ${volumeRef.id}@${volumeRef.revision} has no attached binary asset.`,
      { details: { artifactId: volumeRef.id, revision: volumeRef.revision } },
    )
  }

  const resolvedAsset = store.getAssetDiskPath(computeAssetId)
  if (!resolvedAsset || !existsSync(resolvedAsset.diskPath)) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume ${volumeRef.id}@${volumeRef.revision} binary asset "${computeAssetId}" is missing from immutable storage.`,
      {
        details: {
          artifactId: volumeRef.id,
          revision: volumeRef.revision,
          assetId: computeAssetId,
        },
      },
    )
  }

  return {
    regularGrid,
    contentSha256: rev.contentSha256,
    workerSpec: {
      volumeBinaryPath: resolvedAsset.diskPath,
      regularGrid,
      ...(rescaleSlope !== undefined ? { rescaleSlope } : {}),
      ...(rescaleIntercept !== undefined ? { rescaleIntercept } : {}),
      ...(sliceRescale !== undefined ? { sliceRescale } : {}),
      intensityUnit,
      ...(modality !== null ? { modality } : {}),
      ...(displayWindow !== undefined ? { displayWindow } : {}),
    },
  }
}

export function loadPinnedSegmentationForObservation(
  store: WorkspaceStore,
  projectId: string,
  segRef: ArtifactRef,
): LoadedSegmentationForObs {
  const rev = store.getRevision(segRef)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Segmentation revision ${segRef.id}@${segRef.revision} does not exist.`,
      { details: { artifactId: segRef.id, revision: segRef.revision } },
    )
  }
  if (rev.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Segmentation ${segRef.id}@${segRef.revision} does not belong to project "${projectId}".`,
      {
        details: {
          projectId,
          artifactId: segRef.id,
          revision: segRef.revision,
        },
      },
    )
  }
  if (rev.kind !== "segmentation") {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Artifact ${segRef.id}@${segRef.revision} has kind "${rev.kind}", expected "segmentation".`,
      {
        details: {
          artifactId: segRef.id,
          revision: segRef.revision,
          actualKind: rev.kind,
        },
      },
    )
  }

  const parsedDicom = SegmentationPayloadSchema.safeParse(rev.payload)
  if (parsedDicom.success) {
    const segments: LoadedSegmentForObs[] = parsedDicom.data.segments.map((seg) => {
      let checkpointPayloadPath: string | null = null
      if (seg.checkpointAssetId) {
        const resolved = store.getAssetDiskPath(seg.checkpointAssetId)
        if (!resolved || !existsSync(resolved.diskPath)) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Segmentation ${segRef.id}@${segRef.revision} segment "${seg.segmentId}" checkpoint asset is missing from storage.`,
            {
              details: {
                artifactId: segRef.id,
                revision: segRef.revision,
                segmentId: seg.segmentId,
                assetId: seg.checkpointAssetId,
              },
            },
          )
        }
        checkpointPayloadPath = resolved.diskPath
      }
      return {
        segmentId: seg.segmentId,
        segmentNumber: seg.segmentNumber,
        label: seg.label,
        checkpointManifest: seg.checkpointIndex,
        checkpointPayloadPath,
      }
    })
    return {
      regularGrid: parsedDicom.data.regularGrid,
      segments,
      contentSha256: rev.contentSha256,
    }
  }

  const parsedNifti = NiftiSegmentationPayloadSchema.safeParse(rev.payload)
  if (parsedNifti.success) {
    const segments: LoadedSegmentForObs[] = parsedNifti.data.segments.map((seg) => {
      const manifestBytes = store.readAsset(
        seg.checkpointManifestAssetRef.assetId,
      ).bytes
      let manifestJson: unknown
      try {
        manifestJson = JSON.parse(new TextDecoder().decode(manifestBytes))
      } catch {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `NIfTI segmentation ${segRef.id}@${segRef.revision} segment "${seg.segmentId}" has corrupt checkpoint manifest JSON.`,
          {
            details: {
              artifactId: segRef.id,
              revision: segRef.revision,
              segmentId: seg.segmentId,
            },
          },
        )
      }
      const parsedManifest = MaskCheckpointManifestSchema.safeParse(manifestJson)
      if (!parsedManifest.success) {
        throw new CoreStoreError(
          "CORRUPT_ASSET",
          `NIfTI segmentation ${segRef.id}@${segRef.revision} segment "${seg.segmentId}" checkpoint manifest failed schema validation.`,
          {
            details: {
              artifactId: segRef.id,
              revision: segRef.revision,
              segmentId: seg.segmentId,
            },
          },
        )
      }
      let checkpointPayloadPath: string | null = null
      if (seg.checkpointAssetRef) {
        const resolved = store.getAssetDiskPath(seg.checkpointAssetRef.assetId)
        if (!resolved || !existsSync(resolved.diskPath)) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `NIfTI segmentation ${segRef.id}@${segRef.revision} segment "${seg.segmentId}" checkpoint payload asset is missing.`,
            {
              details: {
                artifactId: segRef.id,
                revision: segRef.revision,
                segmentId: seg.segmentId,
                assetId: seg.checkpointAssetRef.assetId,
              },
            },
          )
        }
        checkpointPayloadPath = resolved.diskPath
      }
      return {
        segmentId: seg.segmentId,
        segmentNumber: seg.segmentNumber,
        label: seg.label,
        checkpointManifest: parsedManifest.data,
        checkpointPayloadPath,
      }
    })
    return {
      regularGrid: parsedNifti.data.referenceGrid,
      segments,
      contentSha256: rev.contentSha256,
    }
  }

  throw new CoreStoreError(
    "CORRUPT_ASSET",
    `Segmentation ${segRef.id}@${segRef.revision} payload failed schema validation.`,
    { details: { artifactId: segRef.id, revision: segRef.revision } },
  )
}

export function assertVolumeAndSegmentationGridMatch(
  volGrid: RegularGrid,
  segGrid: RegularGrid,
): void {
  const cmp = compareGrids(volGrid, segGrid, DEFAULT_GEOMETRY_TOLERANCE_MM)
  if (
    !cmp.sameFrame ||
    !cmp.sameDimensions ||
    cmp.maxAffineDiffMm > DEFAULT_GEOMETRY_TOLERANCE_MM
  ) {
    const nonDtypeDiffs = cmp.differences.filter(
      (d) => !d.startsWith("dtype differs"),
    )
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Segmentation grid does not match target volume grid for overlay: ${nonDtypeDiffs.join("; ") || cmp.relation}.`,
      {
        details: {
          relation: cmp.relation,
          sameFrame: cmp.sameFrame,
          sameDimensions: cmp.sameDimensions,
          maxAffineDiffMm: cmp.maxAffineDiffMm,
          differences: nonDtypeDiffs,
        },
        suggestions: [
          "Ensure the segmentation artifact is bound to the same patient frame, dimensions, and affine voxelToWorld as the volume.",
        ],
      },
    )
  }
}

export function withEphemeralObsOutputDir<T>(
  store: WorkspaceStore,
  fn: (tmpDir: string) => Promise<T>,
): Promise<T> {
  const tmpId = `obs-${randomUUID().replaceAll("-", "").slice(0, 16)}`
  const tmpDir = resolveContainedPath(
    store.paths.rootDir,
    "cache",
    "derived",
    "_tmp",
    tmpId,
  )
  mkdirSync(tmpDir, { recursive: true })
  return fn(tmpDir).finally(() => {
    try {
      rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      // best-effort cleanup
    }
  })
}

export function assertScaleBudget(scaleFactor: number, maxScaleFactor: number): void {
  if (scaleFactor > maxScaleFactor) {
    throw new CoreStoreError(
      "LIMIT_EXCEEDED",
      `Requested scaleFactor ${scaleFactor} exceeds maximum budget ${maxScaleFactor}.`,
      {
        details: { scaleFactor, maxScaleFactor },
        suggestions: [`Reduce scaleFactor to <= ${maxScaleFactor}.`],
      },
    )
  }
}

export function makeObservationId(): string {
  return `obs-${randomUUID().replaceAll("-", "").slice(0, 16)}`
}

export function resolveDisplayAliases(input: {
  readonly flipHorizontal: boolean
  readonly flipVertical: boolean
  readonly flipX?: boolean
  readonly flipY?: boolean
  readonly scaleFactor?: number
  readonly zoom?: number
}): {
  readonly flipHorizontal: boolean
  readonly flipVertical: boolean
  readonly scaleFactor: number
} {
  return {
    flipHorizontal: input.flipX ?? input.flipHorizontal,
    flipVertical: input.flipY ?? input.flipVertical,
    scaleFactor: input.zoom ?? input.scaleFactor ?? 1,
  }
}

export function authorizeObservationInAuthHook(params: {
  readonly principal: AuthPrincipal
  readonly workspaceId: string
  readonly projectId: string | undefined
  readonly rawInput: unknown
  readonly resolveStore: (workspaceId: string) => WorkspaceStore
  readonly operationId: string
}): void {
  const boundGrant = assertCommentGrantAuthorizedInAuthHook({
    principal: params.principal,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    resolveStore: params.resolveStore,
    operationId: params.operationId,
    operationKind: "observe",
  })

  if (!params.projectId) return
  if (params.rawInput === null || typeof params.rawInput !== "object") return

  const store = params.resolveStore(params.workspaceId)
  const raw = params.rawInput as {
    runId?: unknown
    volume?: unknown
    segmentation?: unknown
    segmentIds?: unknown
    commentId?: unknown
  }

  let effectiveGrant: CommentGrantRecord | null = boundGrant
  if (typeof raw.runId === "string" && raw.runId.trim().length > 0) {
    const parsedRunId = SafeIdSchema.safeParse(raw.runId.trim())
    if (parsedRunId.success) {
      const run = store.getResearchRun(parsedRunId.data)
      if (run) {
        assertRunAuthorizedForPrincipal({
          principal: params.principal,
          store,
          projectId: params.projectId,
          run,
          actionVerb: `observe via ${params.operationId} in`,
        })
        if (!effectiveGrant && run.commentGrantId) {
          effectiveGrant = store.getCommentGrant(run.commentGrantId)
        }
      }
    }
  }

  const effectivePrincipal = resolveEffectivePrincipalForGrant({
    principal: params.principal,
    grant: effectiveGrant,
    actionVerb: `observe via ${params.operationId}`,
  })

  const parsedVol = ArtifactRefSchema.safeParse(raw.volume)
  if (parsedVol.success) {
    const volRev = store.getRevision(parsedVol.data)
    if (volRev && volRev.projectId !== params.projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Volume ${parsedVol.data.id}@${parsedVol.data.revision} does not belong to project "${params.projectId}".`,
        {
          details: {
            reason: "CROSS_PROJECT_ARTIFACT",
            projectId: params.projectId,
            artifactId: parsedVol.data.id,
            revision: parsedVol.data.revision,
          },
        },
      )
    }
  }

  const parsedSeg = ArtifactRefSchema.safeParse(raw.segmentation)
  if (parsedSeg.success) {
    const segRev = store.getRevision(parsedSeg.data)
    if (segRev && segRev.projectId !== params.projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `Segmentation ${parsedSeg.data.id}@${parsedSeg.data.revision} does not belong to project "${params.projectId}".`,
        {
          details: {
            reason: "CROSS_PROJECT_ARTIFACT",
            projectId: params.projectId,
            artifactId: parsedSeg.data.id,
            revision: parsedSeg.data.revision,
          },
        },
      )
    }
  }

  if (Array.isArray(raw.segmentIds)) {
    const segIds = raw.segmentIds.filter((s): s is string => typeof s === "string")
    if (segIds.length > 0) {
      assertSegmentsAllowedForPrincipal(
        effectivePrincipal,
        segIds,
        `observe via ${params.operationId}`,
      )
    }
  }

  if (typeof raw.commentId === "string" && raw.commentId.trim().length > 0) {
    const parsedCommentId = SafeIdSchema.safeParse(raw.commentId.trim())
    if (parsedCommentId.success) {
      const comment = store.getComment(parsedCommentId.data)
      if (comment) {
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
            effectivePrincipal,
            comment.segmentIds,
            `observe anchor from comment "${comment.commentId}"`,
          )
        }
      }
    }
  }
}

export function resolveEffectiveObservationPrincipal(params: {
  readonly principal: AuthPrincipal
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly runId?: string
  readonly operationId: string
}): {
  readonly effectivePrincipal: AuthPrincipal
  readonly effectiveGrantId: string | null
} {
  let grant: CommentGrantRecord | null = null
  if (
    typeof params.principal.commentGrantId === "string" &&
    params.principal.commentGrantId.trim().length > 0
  ) {
    grant = params.store.getCommentGrant(params.principal.commentGrantId.trim())
  }
  if (params.runId) {
    const run = params.store.getResearchRun(params.runId)
    if (!run) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Research run "${params.runId}" does not exist.`,
        { details: { reason: "RUN_NOT_FOUND", runId: params.runId } },
      )
    }
    assertRunAuthorizedForPrincipal({
      principal: params.principal,
      store: params.store,
      projectId: params.projectId,
      run,
      actionVerb: `observe via ${params.operationId} in`,
    })
    if (!grant && run.commentGrantId) {
      grant = params.store.getCommentGrant(run.commentGrantId)
    }
  }
  return {
    effectivePrincipal: resolveEffectivePrincipalForGrant({
      principal: params.principal,
      grant,
      actionVerb: `observe via ${params.operationId}`,
    }),
    effectiveGrantId: grant?.grantId ?? null,
  }
}

export function selectAuthorizedSegmentsForObservation(params: {
  readonly segRef: ArtifactRef
  readonly allSegments: readonly LoadedSegmentForObs[]
  readonly requestedSegmentIds?: readonly string[]
  readonly effectivePrincipal: AuthPrincipal
  readonly operationId: string
}): LoadedSegmentForObs[] {
  const { segRef, allSegments, requestedSegmentIds, effectivePrincipal, operationId } =
    params
  const allowed = getPrincipalAllowedSegments(effectivePrincipal)

  if (requestedSegmentIds && requestedSegmentIds.length > 0) {
    assertSegmentsAllowedForPrincipal(
      effectivePrincipal,
      requestedSegmentIds,
      `observe via ${operationId}`,
    )
    const byId = new Map(allSegments.map((s) => [s.segmentId, s]))
    const selected: LoadedSegmentForObs[] = []
    for (const reqId of requestedSegmentIds) {
      const found = byId.get(reqId)
      if (!found) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Segment "${reqId}" does not exist in segmentation ${segRef.id}@${segRef.revision}.`,
          {
            details: {
              artifactId: segRef.id,
              revision: segRef.revision,
              segmentId: reqId,
            },
          },
        )
      }
      selected.push(found)
    }
    return selected
  }

  if (allowed !== null) {
    const allowedSet = new Set(allowed)
    return allSegments.filter((s) => allowedSet.has(s.segmentId))
  }

  return [...allSegments]
}

export function buildIndependentObservationViewState(params: {
  readonly ownerRunId?: string
  readonly plane: ObservationPlane
  readonly sliceIndex: number
  readonly coveredSliceIndices?: readonly number[]
  readonly windowWidth: number
  readonly windowLevel: number
  readonly zoom: number
  readonly rotateDeg: 0 | 90 | 180 | 270
  readonly flipHorizontal: boolean
  readonly flipVertical: boolean
  readonly cropOriginPx?: [number, number]
  readonly providerDownsampleScale?: number
}): ObservationViewState {
  return ObservationViewStateSchema.parse({
    independent: true,
    ownerRunId: params.ownerRunId ?? null,
    plane: params.plane,
    sliceIndex: params.sliceIndex,
    ...(params.coveredSliceIndices
      ? { coveredSliceIndices: [...params.coveredSliceIndices] }
      : {}),
    windowWidth: params.windowWidth,
    windowLevel: params.windowLevel,
    zoom: params.zoom,
    rotateDeg: params.rotateDeg,
    flipHorizontal: params.flipHorizontal,
    flipVertical: params.flipVertical,
    ...(params.cropOriginPx ? { cropOriginPx: params.cropOriginPx } : {}),
    providerDownsampleScale: params.providerDownsampleScale ?? 1,
    userViewportMutated: false,
  })
}

export function buildNarrowingErrorSpec(params: {
  readonly runId: string
  readonly operationId: string
  readonly plane: ObservationPlane
  readonly requestedSliceIndices: readonly number[]
  readonly requestedVoxelBounds: {
    xRange: [number, number]
    yRange: [number, number]
    zRange: [number, number]
  } | null
  readonly requestedPlanes?: readonly ObservationPlane[]
  readonly currentStride?: number
  readonly currentDownsampleFactor?: number
  readonly currentTileCount?: number
  readonly currentTilePixels?: number
  readonly currentWidthPx?: number
  readonly currentHeightPx?: number
  readonly exceededBudgetField: ObservationBudgetExceededDetails["exceededBudgetField"]
  readonly currentUsage: ObservationBudgetCounters
  readonly requestedDelta: ObservationBudgetCounters
  readonly limits: ResearchRunObservationLedger["limits"]
  readonly remainingBudget: ObservationBudgetRemaining
}): {
  readonly message: string
  readonly details: ObservationBudgetExceededDetails
  readonly suggestions: string[]
} {
  const options: ObservationNarrowingOption[] = []
  const remFrames = params.remainingBudget.frames
  const remPixels = params.remainingBudget.pixels
  const curDownsample = Math.max(1, params.currentDownsampleFactor ?? 1)

  if (params.operationId === "image.montage") {
    const reqTiles = Math.max(1, params.currentTileCount ?? params.requestedSliceIndices.length)
    const suggestedCount =
      remFrames !== null && remFrames >= 1
        ? Math.min(reqTiles - 1, remFrames)
        : Math.max(1, Math.floor(reqTiles / 2))
    const cols = Math.max(1, Math.ceil(Math.sqrt(Math.max(1, suggestedCount))))
    const rows = Math.max(1, Math.ceil(Math.max(1, suggestedCount) / cols))
    options.push({
      kind: "reduce_tile_count",
      description: `Reduce montage tile count from ${reqTiles} to ${Math.max(1, suggestedCount)} (${cols}x${rows} grid).`,
      suggestedCount: Math.max(1, suggestedCount),
      suggestedColumns: cols,
      suggestedRows: rows,
      preservesPreciseWriteEligibility: true,
    })

    const nextStride = Math.max(2, (params.currentStride ?? 1) * 2)
    options.push({
      kind: "increase_stride",
      description: `Increase slice stride to ${nextStride} to span the target range with fewer frames.`,
      suggestedStride: nextStride,
      preservesPreciseWriteEligibility: true,
    })

    if (remPixels !== null && reqTiles > 0) {
      const perTileBudget = Math.max(16, Math.floor(remPixels / reqTiles))
      const edge = Math.max(4, Math.floor(Math.sqrt(perTileBudget)))
      options.push({
        kind: "narrow_roi_crop",
        description: `Crop each montage tile to <= ${edge}x${edge} px around the target anchor (<= ${perTileBudget} px/tile) while keeping native resolution.`,
        suggestedSizePx: [edge, edge],
        suggestedMaxTilePixels: perTileBudget,
        preservesPreciseWriteEligibility: true,
      })
    }

    options.push({
      kind: "increase_downsample",
      description: `Increase downsampleFactor to ${Math.min(16, curDownsample * 2)} for coarse screening (inspect-only; not eligible for precise write).`,
      suggestedDownsampleFactor: Math.min(16, Math.max(2, curDownsample * 2)),
      preservesPreciseWriteEligibility: false,
    })
  } else if (params.operationId === "image.crop") {
    if (params.requestedPlanes && params.requestedPlanes.length > 1) {
      options.push({
        kind: "omit_orthogonal_planes",
        description:
          "Request only the primary plane first (includeOrthogonalPlanes=false) to save frames, pixels, and bytes.",
        includeOrthogonalPlanes: false,
        preservesPreciseWriteEligibility: true,
      })
    }
    const w = params.currentWidthPx ?? 64
    const h = params.currentHeightPx ?? 64
    const targetPixels =
      remPixels !== null && remPixels >= 16
        ? Math.min(w * h, remPixels)
        : Math.max(16, Math.floor((w * h) / 4))
    const scale = Math.sqrt(targetPixels / Math.max(1, w * h))
    const wFit = Math.max(4, Math.min(w, Math.floor(w * scale)))
    const hFit = Math.max(4, Math.min(h, Math.floor(h * scale)))
    options.push({
      kind: "narrow_roi_crop",
      description: `Narrow native-resolution ROI crop to ${wFit}x${hFit} px around the spatial anchor.`,
      suggestedSizePx: [wFit, hFit],
      preservesPreciseWriteEligibility: true,
    })
    options.push({
      kind: "increase_downsample",
      description: `Use downsampleFactor=${Math.min(16, Math.max(2, curDownsample * 2))} for coarse localization only (not eligible for precise write).`,
      suggestedDownsampleFactor: Math.min(16, Math.max(2, curDownsample * 2)),
      preservesPreciseWriteEligibility: false,
    })
  } else if (params.operationId === "image.overview") {
    options.push({
      kind: "increase_downsample",
      description: `Increase overview downsampleFactor to ${Math.min(16, Math.max(2, curDownsample * 2))}.`,
      suggestedDownsampleFactor: Math.min(16, Math.max(2, curDownsample * 2)),
      preservesPreciseWriteEligibility: false,
    })
    options.push({
      kind: "increase_stride",
      description: `Increase overview sliceStride to ${Math.max(2, (params.currentStride ?? 1) * 2)}.`,
      suggestedStride: Math.max(2, (params.currentStride ?? 1) * 2),
      preservesPreciseWriteEligibility: false,
    })
  } else {
    const w = params.currentWidthPx ?? 128
    const h = params.currentHeightPx ?? 128
    options.push({
      kind: "narrow_roi_crop",
      description: `Switch to image.crop with a smaller local ROI (e.g. ${Math.max(8, Math.floor(w / 2))}x${Math.max(8, Math.floor(h / 2))} px) around the region of interest.`,
      suggestedSizePx: [Math.max(8, Math.floor(w / 2)), Math.max(8, Math.floor(h / 2))],
      preservesPreciseWriteEligibility: true,
    })
    options.push({
      kind: "increase_downsample",
      description: `Increase downsampleFactor to ${Math.min(16, Math.max(2, curDownsample * 2))} for coarse screening.`,
      suggestedDownsampleFactor: Math.min(16, Math.max(2, curDownsample * 2)),
      preservesPreciseWriteEligibility: false,
    })
  }

  const uncoveredRange: ObservationUncoveredRange = {
    plane: params.plane,
    uncoveredSliceIndices: [...params.requestedSliceIndices],
    coveredSliceIndices: [],
    uncoveredVoxelBounds: params.requestedVoxelBounds,
    ...(params.requestedPlanes && params.requestedPlanes.length > 0
      ? { uncoveredPlanes: [...params.requestedPlanes] }
      : {}),
    reason: "BUDGET_EXCEEDED",
  }

  const details: ObservationBudgetExceededDetails = {
    reason: "OBSERVATION_BUDGET_EXCEEDED",
    runId: params.runId,
    exceededBudgetField: params.exceededBudgetField,
    currentUsage: params.currentUsage,
    requestedDelta: params.requestedDelta,
    limits: params.limits,
    remainingBudget: params.remainingBudget,
    narrowingOptions: options,
    uncoveredRange,
  }

  return {
    message: `Research run "${params.runId}" exceeded observation budget (${params.exceededBudgetField}) while executing ${params.operationId}; request halted with ${options.length} narrowing option(s) and explicit uncoveredRange.`,
    details,
    suggestions: options.map((o) => o.description),
  }
}

export function preflightRunObservationBudget(params: {
  readonly store: WorkspaceStore
  readonly projectId: string
  readonly runId: string
  readonly operationId: string
  readonly plane: ObservationPlane
  readonly requestedSliceIndices: readonly number[]
  readonly requestedVoxelBounds: {
    xRange: [number, number]
    yRange: [number, number]
    zRange: [number, number]
  } | null
  readonly requestedPlanes?: readonly ObservationPlane[]
  readonly currentStride?: number
  readonly currentDownsampleFactor?: number
  readonly currentTileCount?: number
  readonly currentTilePixels?: number
  readonly currentWidthPx?: number
  readonly currentHeightPx?: number
  readonly estimatedDelta: ObservationBudgetCounters
}): void {
  const run = params.store.getResearchRun(params.runId)
  if (!run) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Research run "${params.runId}" does not exist.`,
      { details: { reason: "RUN_NOT_FOUND", runId: params.runId } },
    )
  }
  if (run.projectId !== params.projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `Research run "${params.runId}" does not belong to project "${params.projectId}".`,
      { details: { reason: "CROSS_PROJECT_RUN", runId: params.runId, projectId: params.projectId } },
    )
  }
  if (run.status !== "running") {
    throw new CoreStoreError(
      "REVISION_CONFLICT",
      `Research run "${params.runId}" has status "${run.status}" and cannot accept new observations.`,
      { details: { reason: "RUN_NOT_ACTIVE", runId: params.runId, runStatus: run.status } },
    )
  }

  const ledger = params.store.computeResearchRunObservationLedger(params.runId)
  if (!ledger) return

  const check = (
    exceeded: boolean,
    field: ObservationBudgetExceededDetails["exceededBudgetField"],
  ) => {
    if (!exceeded) return
    const spec = buildNarrowingErrorSpec({
      ...params,
      exceededBudgetField: field,
      currentUsage: ledger.totals,
      requestedDelta: params.estimatedDelta,
      limits: ledger.limits,
      remainingBudget: ledger.remaining,
    })
    throw new CoreStoreError("LIMIT_EXCEEDED", spec.message, {
      details: spec.details,
      suggestions: spec.suggestions,
    })
  }

  check(run.budgetUsage.stepsUsed + 1 > run.budget.maxSteps, "maxSteps")
  check(
    ledger.totals.observations + params.estimatedDelta.observations >
      ledger.limits.maxObservations,
    "maxObservations",
  )
  check(
    ledger.limits.maxFrames !== null &&
      ledger.totals.frames + params.estimatedDelta.frames > ledger.limits.maxFrames,
    "maxObservationFrames",
  )
  check(
    ledger.limits.maxPixels !== null &&
      ledger.totals.pixels + params.estimatedDelta.pixels > ledger.limits.maxPixels,
    "maxObservationPixels",
  )
  check(
    ledger.limits.maxBytes !== null &&
      ledger.totals.bytes + params.estimatedDelta.bytes > ledger.limits.maxBytes,
    "maxObservationBytes",
  )
  check(
    ledger.limits.maxElapsedMs !== null &&
      ledger.totals.elapsedMs >= ledger.limits.maxElapsedMs,
    "maxObservationElapsedMs",
  )
  check(
    run.budgetUsage.elapsedMs > run.budget.maxDurationMs,
    "maxDurationMs",
  )
}

export function estimatePlaneDims(
  grid: RegularGrid,
  plane: ObservationPlane,
): { width: number; height: number; axisDim: number } {
  const [nx, ny, nz] = grid.dimensionsXYZ
  if (plane === "axial") return { width: nx, height: ny, axisDim: nz }
  if (plane === "coronal") return { width: nx, height: nz, axisDim: ny }
  return { width: ny, height: nz, axisDim: nx }
}

export function commitRenderedSliceObservation(params: {
  store: WorkspaceStore
  workspaceId: string
  projectId: string
  volume: ArtifactRef
  tmpDir: string
  render: WorkerObsRenderData
  samplingScale: ObservationSamplingScale
  ownerRunId?: string
  segmentIds?: readonly string[]
  commentGrantId?: string | null
  directAnchorUsed?: boolean
  resolvedAnchor?: ObservationResolvedAnchor
  runAccounting?: ObservationRunAccounting
}) {
  const { store, workspaceId, projectId, volume, tmpDir, render: r } = params
  const stagedPath = resolve(tmpDir, r.stagedPngFileName)
  const imageAsset = store.putDerivedObservationAsset({
    projectId,
    sourcePath: stagedPath,
    expectedSha256: r.pngSha256,
    expectedByteLength: r.pngByteLength,
    mediaType: r.mediaType,
    ...(params.segmentIds && params.segmentIds.length > 0
      ? { segmentIds: params.segmentIds }
      : {}),
    ...(params.commentGrantId ? { commentGrantId: params.commentGrantId } : {}),
    ...(params.ownerRunId ? { runId: params.ownerRunId } : {}),
  })
  const deliveredW = r.deliveredWidthPx ?? r.widthPx
  const deliveredH = r.deliveredHeightPx ?? r.heightPx
  const renderedW = r.renderedWidthPx ?? r.widthPx
  const renderedH = r.renderedHeightPx ?? r.heightPx
  const providerScale =
    r.providerDownsampleScale ?? r.transformsApplied.providerDownsampleScale ?? 1
  const providerRatio = r.providerDownsampleRatio ?? 1
  const downsampleFactor =
    r.downsampleFactor ?? r.transformsApplied.downsampleFactor ?? 1
  const isNative =
    r.isNativeResolution ??
    (!r.missingFrameFlag &&
      downsampleFactor === 1 &&
      Math.abs(r.transformsApplied.scaleFactor - 1) <= 1e-9 &&
      Math.abs(providerScale - 1) <= 1e-9)
  const suitableWrite =
    r.suitableForPreciseWrite ??
    (!r.missingFrameFlag &&
      downsampleFactor <= 1 &&
      r.transformsApplied.scaleFactor >= 1 - 1e-9 &&
      providerScale >= 1 - 1e-9)
  const cropOriginPx: [number, number] | undefined = r.cropBoundsPx
    ? [r.cropBoundsPx.uRange[0], r.cropBoundsPx.vRange[0]]
    : r.transformsApplied.cropOriginPx

  return {
    schemaVersion: SCHEMA_VERSION,
    observationId: makeObservationId(),
    workspaceId,
    projectId,
    volume,
    image: imageAsset,
    mediaType: r.mediaType,
    widthPx: deliveredW,
    heightPx: deliveredH,
    renderedWidthPx: renderedW,
    renderedHeightPx: renderedH,
    deliveredWidthPx: deliveredW,
    deliveredHeightPx: deliveredH,
    actualOutputDimensions: { widthPx: deliveredW, heightPx: deliveredH },
    providerDownsampleRatio: providerRatio,
    providerDownsampleScale: providerScale,
    downsampleFactor,
    samplingScale: params.samplingScale,
    isNativeResolution: isNative,
    suitableForPreciseWrite: suitableWrite,
    pixelConvention: r.pixelConvention,
    originLPS: r.originLPS,
    stepULPS: r.stepULPS,
    stepVLPS: r.stepVLPS,
    plane: r.plane,
    sliceIndex: r.sliceIndex,
    actualVoxelBounds: r.actualVoxelBounds,
    requestedVoxelBounds: r.requestedVoxelBounds,
    ...(r.cropBoundsPx ? { cropBoundsPx: r.cropBoundsPx } : {}),
    ...(r.cropBoundsIjk ? { cropBoundsIjk: r.cropBoundsIjk } : {}),
    clipped: r.clipped,
    missingFrameFlag: r.missingFrameFlag,
    transformsApplied: r.transformsApplied,
    windowWidth: r.windowWidth,
    windowLevel: r.windowLevel,
    ...(r.modality !== undefined ? { modality: r.modality } : {}),
    ...(r.intensityUnit !== undefined ? { intensityUnit: r.intensityUnit } : {}),
    ...(r.windowSource !== undefined ? { windowSource: r.windowSource } : {}),
    frameId: r.frameId,
    observationViewState: buildIndependentObservationViewState({
      ownerRunId: params.ownerRunId,
      plane: r.plane,
      sliceIndex: r.sliceIndex,
      windowWidth: r.windowWidth,
      windowLevel: r.windowLevel,
      zoom: r.transformsApplied.zoom ?? r.transformsApplied.scaleFactor,
      rotateDeg: r.transformsApplied.rotateDeg,
      flipHorizontal: r.transformsApplied.flipHorizontal,
      flipVertical: r.transformsApplied.flipVertical,
      cropOriginPx,
      providerDownsampleScale: providerScale,
    }),
    ...(params.directAnchorUsed !== undefined
      ? { directAnchorUsed: params.directAnchorUsed }
      : {}),
    ...(params.resolvedAnchor ? { resolvedAnchor: params.resolvedAnchor } : {}),
    ...(params.runAccounting ? { runAccounting: params.runAccounting } : {}),
    redaction: { applied: false, policyVersion: "v1" },
  }
}

export function buildReconstructionRecipe(
  operationId: string,
  inputs: readonly ArtifactRef[],
  params: Record<string, unknown>,
) {
  return {
    operationId,
    operationVersion: "1.0.0",
    inputRefs: [...inputs],
    params,
    canonicalDigestSha256: sha256CanonicalJson({
      operationId,
      inputs,
      params,
    }),
  }
}

export function registerBuiltinObservationOperations(
  registry: OperationRegistry,
  options?: ObservationOperationsOptions,
): OperationRegistry {
  const maxPixels =
    options?.budgets?.maxPixels ?? DEFAULT_MAX_OBSERVATION_PIXELS
  const maxScaleFactor =
    options?.budgets?.maxScaleFactor ?? DEFAULT_MAX_OBSERVATION_SCALE_FACTOR
  const maxSamplePoints =
    options?.budgets?.maxSamplePoints ?? DEFAULT_MAX_SAMPLE_POINTS
  const maxRoiVoxels =
    options?.budgets?.maxRoiVoxels ?? DEFAULT_MAX_SAMPLE_ROI_VOXELS

  // 1. image.overview (MS-40 / OBS-02.a: multi-scale overview with orientation, coverage, segment bboxes, stride & downsample)
  registry.register<ImageOverviewInput, ImageOverviewOutput>({
    id: "image.overview",
    version: "1.0.0",
    description:
      "Produces a deterministic multi-scale overview of a pinned volume (and optional authorized segmentation) with orientation, LPS coverage, per-segment bounding boxes, downsampleFactor, sliceStride, coveredSliceIndices, and thumbnail PNG (explicitly suitableForPreciseWrite=false).",
    inputSchema: ImageOverviewInputSchema,
    outputSchema: ImageOverviewOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({ principal, workspaceId, projectId, rawInput, resolveStore }) => {
      authorizeObservationInAuthHook({
        principal,
        workspaceId,
        projectId,
        rawInput,
        resolveStore,
        operationId: "image.overview",
      })
    },
    async execute(input, ctx) {
      const t0 = performance.now()
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "image.overview" requires a projectId.',
        )
      }
      if (
        !options?.observationWorkerAdapter ||
        typeof options.observationWorkerAdapter.executeImageOverview !== "function"
      ) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker observation adapter is not configured for image.overview.",
          { retryable: true },
        )
      }

      const projectId = ctx.projectId
      const { effectivePrincipal, effectiveGrantId } =
        resolveEffectiveObservationPrincipal({
          principal: ctx.principal,
          store: ctx.store,
          projectId,
          runId: input.runId,
          operationId: "image.overview",
        })

      const loadedVol = loadPinnedVolumeForObservation(
        ctx.store,
        projectId,
        input.volume,
      )
      const planeDims = estimatePlaneDims(loadedVol.regularGrid, input.plane)
      const estDownsample =
        input.downsampleFactor ??
        (Math.max(planeDims.width, planeDims.height) > 256
          ? Math.min(16, Math.ceil(Math.max(planeDims.width, planeDims.height) / 256))
          : Math.min(planeDims.width, planeDims.height) >= 4
            ? 2
            : 1)
      const estStride = input.sliceStride ?? Math.max(1, Math.floor(planeDims.axisDim / 8))
      const estW = Math.max(
        1,
        Math.round((planeDims.width / estDownsample) * input.providerDownsampleScale),
      )
      const estH = Math.max(
        1,
        Math.round((planeDims.height / estDownsample) * input.providerDownsampleScale),
      )
      const estCovered: number[] = []
      for (let i = 0; i < planeDims.axisDim; i += estStride) estCovered.push(i)

      if (input.runId) {
        preflightRunObservationBudget({
          store: ctx.store,
          projectId,
          runId: input.runId,
          operationId: "image.overview",
          plane: input.plane,
          requestedSliceIndices: estCovered,
          requestedVoxelBounds: {
            xRange: [0, loadedVol.regularGrid.dimensionsXYZ[0]],
            yRange: [0, loadedVol.regularGrid.dimensionsXYZ[1]],
            zRange: [0, loadedVol.regularGrid.dimensionsXYZ[2]],
          },
          currentStride: estStride,
          currentDownsampleFactor: estDownsample,
          currentWidthPx: estW,
          currentHeightPx: estH,
          estimatedDelta: {
            observations: 1,
            frames: 1,
            pixels: estW * estH,
            bytes: 0,
            elapsedMs: 0,
          },
        })
      }

      let segGrid: RegularGrid | undefined
      let workerSegments: WorkerObsSegmentSpec[] | undefined
      let authorizedSegIds: string[] = []
      if (input.segmentation) {
        const loadedSeg = loadPinnedSegmentationForObservation(
          ctx.store,
          projectId,
          input.segmentation,
        )
        assertVolumeAndSegmentationGridMatch(
          loadedVol.regularGrid,
          loadedSeg.regularGrid,
        )
        const selectedSegments = selectAuthorizedSegmentsForObservation({
          segRef: input.segmentation,
          allSegments: loadedSeg.segments,
          requestedSegmentIds: input.segmentIds,
          effectivePrincipal,
          operationId: "image.overview",
        })
        segGrid = loadedSeg.regularGrid
        authorizedSegIds = selectedSegments.map((s) => s.segmentId)
        workerSegments = selectedSegments.map((seg) => ({
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
          checkpointManifest: seg.checkpointManifest,
          checkpointPayloadPath: seg.checkpointPayloadPath,
          ...(input.segmentColors?.[seg.segmentId]
            ? { colorRgb: input.segmentColors[seg.segmentId] }
            : {}),
        }))
      }

      const display = resolveDisplayAliases(input)

      return withEphemeralObsOutputDir(ctx.store, async (tmpDir) => {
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
              plane: input.plane,
              ...(input.representativeSliceIndex !== undefined
                ? { representativeSliceIndex: input.representativeSliceIndex }
                : {}),
              ...(input.downsampleFactor !== undefined
                ? { downsampleFactor: input.downsampleFactor }
                : {}),
              ...(input.sliceStride !== undefined
                ? { sliceStride: input.sliceStride }
                : {}),
              opacity: input.opacity,
              ...(input.windowWidth !== undefined
                ? { windowWidth: input.windowWidth }
                : {}),
              ...(input.windowLevel !== undefined
                ? { windowLevel: input.windowLevel }
                : {}),
              rotateDeg: input.rotateDeg,
              flipHorizontal: display.flipHorizontal,
              flipVertical: display.flipVertical,
              providerDownsampleScale: input.providerDownsampleScale,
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
          ...(authorizedSegIds.length > 0 ? { segmentIds: authorizedSegIds } : {}),
          ...(effectiveGrantId ? { commentGrantId: effectiveGrantId } : {}),
          ...(input.runId ? { runId: input.runId } : {}),
        })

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

        let runAccounting: ObservationRunAccounting | undefined
        if (input.runId) {
          const elapsedMs = Math.max(1, Math.ceil(performance.now() - t0))
          const inputs: ArtifactRef[] = [
            input.volume,
            ...(input.segmentation ? [input.segmentation] : []),
          ]
          const delta: ObservationBudgetCounters = {
            observations: 1,
            frames: 1,
            pixels: r.deliveredWidthPx * r.deliveredHeightPx,
            bytes: r.pngByteLength,
            elapsedMs,
          }
          const sanitizedParams: Record<string, unknown> = {
            plane: r.plane,
            downsampleFactor: r.downsampleFactor,
            sliceStride: r.sliceStride,
            representativeSliceIndex: r.representativeSliceIndex,
            providerDownsampleScale: r.providerDownsampleScale,
          }
          const obsRef: ResearchRunObservationRef = {
            observationId,
            imageAssetId: imageAsset.assetId,
            samplingScale: "overview",
            plane: r.plane,
            sliceIndex: r.representativeSliceIndex,
            coveredSliceIndices: r.coveredSliceIndices,
            widthPx: r.deliveredWidthPx,
            heightPx: r.deliveredHeightPx,
            renderedWidthPx: r.renderedWidthPx,
            renderedHeightPx: r.renderedHeightPx,
            deliveredWidthPx: r.deliveredWidthPx,
            deliveredHeightPx: r.deliveredHeightPx,
            providerDownsampleRatio: r.providerDownsampleRatio,
            frameCount: 1,
            pixelCount: delta.pixels,
            byteLength: delta.bytes,
            missingFrameCount: 0,
            suitableForPreciseWrite: false,
            isNativeResolution: r.isNativeResolution,
            spatialMapping: {
              frameId: r.frameId,
              plane: r.plane,
              sliceIndex: r.representativeSliceIndex,
              pixelConvention: r.pixelConvention,
              originLPS: r.originLPS,
              stepULPS: r.stepULPS,
              stepVLPS: r.stepVLPS,
              actualVoxelBounds: null,
              requestedVoxelBounds: null,
              clipped: false,
              missingFrameFlag: false,
              windowWidth: r.windowWidth,
              windowLevel: r.windowLevel,
              transformsApplied: r.transformsApplied,
            },
            observationViewState: viewState,
            reconstructionRecipe: buildReconstructionRecipe(
              "image.overview",
              inputs,
              sanitizedParams,
            ),
            ...(authorizedSegIds.length > 0
              ? { segmentIds: authorizedSegIds }
              : {}),
            engineVersion: CORE_ENGINE_VERSION,
            durationMs: elapsedMs,
          }
          runAccounting = ctx.store.recordResearchRunObservation({
            projectId,
            runId: input.runId,
            actorId: ctx.principal.actorId,
            stepId: input.stepId,
            parentStepId: input.parentStepId ?? null,
            operationId: "image.overview",
            operationVersion: "1.0.0",
            params: sanitizedParams,
            inputs,
            observationRef: obsRef,
            delta,
            buildBudgetExceededError: (errCtx) =>
              buildNarrowingErrorSpec({
                runId: input.runId!,
                operationId: "image.overview",
                plane: r.plane,
                requestedSliceIndices: r.coveredSliceIndices,
                requestedVoxelBounds: {
                  xRange: [0, r.dimensionsXYZ[0]],
                  yRange: [0, r.dimensionsXYZ[1]],
                  zRange: [0, r.dimensionsXYZ[2]],
                },
                currentStride: r.sliceStride,
                currentDownsampleFactor: r.downsampleFactor,
                currentWidthPx: r.deliveredWidthPx,
                currentHeightPx: r.deliveredHeightPx,
                ...errCtx,
              }),
          })
        }

        return ImageOverviewOutputSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          observationId,
          workspaceId: ctx.workspaceId,
          projectId,
          volume: input.volume,
          ...(input.segmentation ? { segmentation: input.segmentation } : {}),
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
          ...(runAccounting ? { runAccounting } : {}),
          redaction: { applied: false, policyVersion: "v1" },
        })
      })
    },
  })

  // 2. image.montage (MS-40 / OBS-02.a: ordered multi-slice grid with exact per-tile LPS mapping & missing-frame flags)
  registry.register<ImageMontageInput, ImageMontageOutput>({
    id: "image.montage",
    version: "1.0.0",
    description:
      "Renders an ordered multi-slice montage PNG on axial, coronal, or sagittal planes with per-tile pixelRect, plane, sliceIndex, missingFrame flag (explicit blank, never silently clamped), exact per-tile LPS affine mapping, and per-run budget accounting.",
    inputSchema: ImageMontageInputSchema,
    outputSchema: ImageMontageOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({ principal, workspaceId, projectId, rawInput, resolveStore }) => {
      authorizeObservationInAuthHook({
        principal,
        workspaceId,
        projectId,
        rawInput,
        resolveStore,
        operationId: "image.montage",
      })
    },
    async execute(input, ctx) {
      const t0 = performance.now()
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "image.montage" requires a projectId.',
        )
      }
      if (
        !options?.observationWorkerAdapter ||
        typeof options.observationWorkerAdapter.executeImageMontage !== "function"
      ) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker observation adapter is not configured for image.montage.",
          { retryable: true },
        )
      }

      const display = resolveDisplayAliases(input)
      assertScaleBudget(display.scaleFactor, maxScaleFactor)
      const projectId = ctx.projectId
      const { effectivePrincipal, effectiveGrantId } =
        resolveEffectiveObservationPrincipal({
          principal: ctx.principal,
          store: ctx.store,
          projectId,
          runId: input.runId,
          operationId: "image.montage",
        })

      const sliceIndices: number[] = input.sliceIndices
        ? [...input.sliceIndices]
        : Array.from(
            { length: input.count! },
            (_, i) => input.startSlice! + i * input.stride,
          )
      const strideVal: number | null = input.sliceIndices ? null : input.stride
      const columns = input.columns ?? Math.ceil(Math.sqrt(sliceIndices.length))
      const rows = input.rows ?? Math.ceil(sliceIndices.length / columns)

      const loadedVol = loadPinnedVolumeForObservation(
        ctx.store,
        projectId,
        input.volume,
      )

      const planeDims = estimatePlaneDims(loadedVol.regularGrid, input.plane)
      const baseTileW = input.crop
        ? input.crop.uRange[1] - input.crop.uRange[0]
        : input.sizePx
          ? input.sizePx[0]
          : planeDims.width
      const baseTileH = input.crop
        ? input.crop.vRange[1] - input.crop.vRange[0]
        : input.sizePx
          ? input.sizePx[1]
          : planeDims.height
      const effScale = display.scaleFactor / input.downsampleFactor
      const rotSwap = input.rotateDeg === 90 || input.rotateDeg === 270
      const estTileW = Math.max(1, Math.round((rotSwap ? baseTileH : baseTileW) * effScale))
      const estTileH = Math.max(1, Math.round((rotSwap ? baseTileW : baseTileH) * effScale))
      const estW = Math.max(
        1,
        Math.round((columns * estTileW + (columns - 1) * input.gutterPx) * input.providerDownsampleScale),
      )
      const estH = Math.max(
        1,
        Math.round((rows * estTileH + (rows - 1) * input.gutterPx) * input.providerDownsampleScale),
      )

      if (input.runId) {
        const minSlice = Math.min(...sliceIndices)
        const maxSlice = Math.max(...sliceIndices)
        const uncoveredBounds =
          input.plane === "axial"
            ? {
                xRange: [0, loadedVol.regularGrid.dimensionsXYZ[0]] as [number, number],
                yRange: [0, loadedVol.regularGrid.dimensionsXYZ[1]] as [number, number],
                zRange: [minSlice, maxSlice + 1] as [number, number],
              }
            : input.plane === "coronal"
              ? {
                  xRange: [0, loadedVol.regularGrid.dimensionsXYZ[0]] as [number, number],
                  yRange: [minSlice, maxSlice + 1] as [number, number],
                  zRange: [0, loadedVol.regularGrid.dimensionsXYZ[2]] as [number, number],
                }
              : {
                  xRange: [minSlice, maxSlice + 1] as [number, number],
                  yRange: [0, loadedVol.regularGrid.dimensionsXYZ[1]] as [number, number],
                  zRange: [0, loadedVol.regularGrid.dimensionsXYZ[2]] as [number, number],
                }
        preflightRunObservationBudget({
          store: ctx.store,
          projectId,
          runId: input.runId,
          operationId: "image.montage",
          plane: input.plane,
          requestedSliceIndices: sliceIndices,
          requestedVoxelBounds: uncoveredBounds,
          currentStride: strideVal ?? 1,
          currentDownsampleFactor: input.downsampleFactor,
          currentTileCount: sliceIndices.length,
          currentTilePixels: estTileW * estTileH,
          currentWidthPx: estW,
          currentHeightPx: estH,
          estimatedDelta: {
            observations: 1,
            frames: sliceIndices.length,
            pixels: estW * estH,
            bytes: 0,
            elapsedMs: 0,
          },
        })
      }

      let segGrid: RegularGrid | undefined
      let workerSegments: WorkerObsSegmentSpec[] | undefined
      let authorizedSegIds: string[] = []
      if (input.segmentation) {
        const loadedSeg = loadPinnedSegmentationForObservation(
          ctx.store,
          projectId,
          input.segmentation,
        )
        assertVolumeAndSegmentationGridMatch(
          loadedVol.regularGrid,
          loadedSeg.regularGrid,
        )
        const selectedSegments = selectAuthorizedSegmentsForObservation({
          segRef: input.segmentation,
          allSegments: loadedSeg.segments,
          requestedSegmentIds: input.segmentIds,
          effectivePrincipal,
          operationId: "image.montage",
        })
        segGrid = loadedSeg.regularGrid
        authorizedSegIds = selectedSegments.map((s) => s.segmentId)
        workerSegments = selectedSegments.map((seg) => ({
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
          checkpointManifest: seg.checkpointManifest,
          checkpointPayloadPath: seg.checkpointPayloadPath,
          ...(input.segmentColors?.[seg.segmentId]
            ? { colorRgb: input.segmentColors[seg.segmentId] }
            : {}),
        }))
      }

      return withEphemeralObsOutputDir(ctx.store, async (tmpDir) => {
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
              plane: input.plane,
              sliceIndices,
              stride: strideVal,
              columns,
              rows,
              gutterPx: input.gutterPx,
              ...(input.crop !== undefined ? { crop: input.crop } : {}),
              ...(input.centerLPS !== undefined ? { centerLPS: input.centerLPS } : {}),
              ...(input.sizePx !== undefined ? { sizePx: input.sizePx } : {}),
              ...(input.extentMm !== undefined ? { extentMm: input.extentMm } : {}),
              opacity: input.opacity,
              ...(input.windowWidth !== undefined
                ? { windowWidth: input.windowWidth }
                : {}),
              ...(input.windowLevel !== undefined
                ? { windowLevel: input.windowLevel }
                : {}),
              rotateDeg: input.rotateDeg,
              flipHorizontal: display.flipHorizontal,
              flipVertical: display.flipVertical,
              scaleFactor: display.scaleFactor,
              downsampleFactor: input.downsampleFactor,
              providerDownsampleScale: input.providerDownsampleScale,
              allowMissingFrames: input.allowMissingFrames,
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
          ...(authorizedSegIds.length > 0 ? { segmentIds: authorizedSegIds } : {}),
          ...(effectiveGrantId ? { commentGrantId: effectiveGrantId } : {}),
          ...(input.runId ? { runId: input.runId } : {}),
        })

        const observationId = makeObservationId()
        const firstTile = r.tiles[0]
        const viewState = buildIndependentObservationViewState({
          ownerRunId: input.runId,
          plane: r.plane,
          sliceIndex: firstTile.sliceIndex,
          coveredSliceIndices: r.sliceIndices,
          windowWidth: r.windowWidth,
          windowLevel: r.windowLevel,
          zoom: firstTile.transformApplied.zoom,
          rotateDeg: firstTile.transformApplied.rotateDeg,
          flipHorizontal: firstTile.transformApplied.flipHorizontal,
          flipVertical: firstTile.transformApplied.flipVertical,
          cropOriginPx: firstTile.transformApplied.cropOriginPx,
          providerDownsampleScale: r.providerDownsampleScale,
        })

        let runAccounting: ObservationRunAccounting | undefined
        if (input.runId) {
          const elapsedMs = Math.max(1, Math.ceil(performance.now() - t0))
          const inputs: ArtifactRef[] = [
            input.volume,
            ...(input.segmentation ? [input.segmentation] : []),
          ]
          const delta: ObservationBudgetCounters = {
            observations: 1,
            frames: r.tileCount,
            pixels: r.deliveredWidthPx * r.deliveredHeightPx,
            bytes: r.pngByteLength,
            elapsedMs,
          }
          const sanitizedParams: Record<string, unknown> = {
            plane: r.plane,
            sliceIndices: r.sliceIndices,
            columns: r.columns,
            rows: r.rows,
            downsampleFactor: r.downsampleFactor,
            providerDownsampleScale: r.providerDownsampleScale,
          }
          const obsRef: ResearchRunObservationRef = {
            observationId,
            imageAssetId: imageAsset.assetId,
            samplingScale: "montage",
            plane: r.plane,
            sliceIndex: firstTile.sliceIndex,
            coveredSliceIndices: r.sliceIndices,
            widthPx: r.deliveredWidthPx,
            heightPx: r.deliveredHeightPx,
            renderedWidthPx: r.renderedWidthPx,
            renderedHeightPx: r.renderedHeightPx,
            deliveredWidthPx: r.deliveredWidthPx,
            deliveredHeightPx: r.deliveredHeightPx,
            providerDownsampleRatio: r.providerDownsampleRatio,
            frameCount: r.tileCount,
            pixelCount: delta.pixels,
            byteLength: delta.bytes,
            missingFrameCount: r.missingFrameCount,
            suitableForPreciseWrite: r.suitableForPreciseWrite,
            isNativeResolution: r.isNativeResolution,
            spatialMapping: {
              frameId: r.frameId,
              plane: r.plane,
              sliceIndex: firstTile.sliceIndex,
              pixelConvention: firstTile.pixelConvention,
              originLPS: firstTile.originLPS,
              stepULPS: firstTile.stepULPS,
              stepVLPS: firstTile.stepVLPS,
              actualVoxelBounds: firstTile.actualVoxelBounds,
              requestedVoxelBounds: firstTile.requestedVoxelBounds,
              clipped: firstTile.clipped,
              missingFrameFlag: r.missingFrameCount > 0,
              windowWidth: r.windowWidth,
              windowLevel: r.windowLevel,
              transformsApplied: {
                rotateDeg: firstTile.transformApplied.rotateDeg,
                flipHorizontal: firstTile.transformApplied.flipHorizontal,
                flipVertical: firstTile.transformApplied.flipVertical,
                scaleFactor: firstTile.transformApplied.scaleFactor,
                downsampleFactor: firstTile.transformApplied.downsampleFactor,
                providerDownsampleScale:
                  firstTile.transformApplied.providerDownsampleScale,
              },
            },
            observationViewState: viewState,
            reconstructionRecipe: buildReconstructionRecipe(
              "image.montage",
              inputs,
              sanitizedParams,
            ),
            ...(authorizedSegIds.length > 0
              ? { segmentIds: authorizedSegIds }
              : {}),
            engineVersion: CORE_ENGINE_VERSION,
            durationMs: elapsedMs,
          }
          runAccounting = ctx.store.recordResearchRunObservation({
            projectId,
            runId: input.runId,
            actorId: ctx.principal.actorId,
            stepId: input.stepId,
            parentStepId: input.parentStepId ?? null,
            operationId: "image.montage",
            operationVersion: "1.0.0",
            params: sanitizedParams,
            inputs,
            observationRef: obsRef,
            delta,
            buildBudgetExceededError: (errCtx) =>
              buildNarrowingErrorSpec({
                runId: input.runId!,
                operationId: "image.montage",
                plane: r.plane,
                requestedSliceIndices: r.sliceIndices,
                requestedVoxelBounds: firstTile.requestedVoxelBounds,
                currentStride: r.stride ?? 1,
                currentDownsampleFactor: r.downsampleFactor,
                currentTileCount: r.tileCount,
                currentWidthPx: r.deliveredWidthPx,
                currentHeightPx: r.deliveredHeightPx,
                ...errCtx,
              }),
          })
        }

        return ImageMontageOutputSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          observationId,
          workspaceId: ctx.workspaceId,
          projectId,
          volume: input.volume,
          ...(input.segmentation ? { segmentation: input.segmentation } : {}),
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
          ...(r.visibleSegments ? { visibleSegments: r.visibleSegments } : {}),
          observationViewState: viewState,
          ...(runAccounting ? { runAccounting } : {}),
          redaction: { applied: false, policyVersion: "v1" },
        })
      })
    },
  })

  // 3. image.slice (sync read, zero-browser lossless PNG + exact LPS back-projection + independent view state + run budget)
  registry.register<ImageSliceInput, ImageSliceOutput>({
    id: "image.slice",
    version: "1.0.0",
    description:
      "Headlessly renders an axial, coronal, or sagittal lossless PNG slice of a pinned volume revision with exact zero-based pixel-center LPS back-projection metadata (originLPS, stepULPS, stepVLPS).",
    inputSchema: ImageSliceInputSchema,
    outputSchema: ImageSliceOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({ principal, workspaceId, projectId, rawInput, resolveStore }) => {
      authorizeObservationInAuthHook({
        principal,
        workspaceId,
        projectId,
        rawInput,
        resolveStore,
        operationId: "image.slice",
      })
    },
    async execute(input, ctx) {
      const t0 = performance.now()
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "image.slice" requires a projectId.',
        )
      }
      if (!options?.observationWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker observation adapter is not configured for image.slice.",
          { retryable: true },
        )
      }

      const display = resolveDisplayAliases(input)
      assertScaleBudget(display.scaleFactor, maxScaleFactor)
      const projectId = ctx.projectId
      const { effectiveGrantId } = resolveEffectiveObservationPrincipal({
        principal: ctx.principal,
        store: ctx.store,
        projectId,
        runId: input.runId,
        operationId: "image.slice",
      })

      const loaded = loadPinnedVolumeForObservation(
        ctx.store,
        projectId,
        input.volume,
      )
      const planeDims = estimatePlaneDims(loaded.regularGrid, input.plane)
      const effScale = display.scaleFactor / input.downsampleFactor
      const rotSwap = input.rotateDeg === 90 || input.rotateDeg === 270
      const estW = Math.max(
        1,
        Math.round((rotSwap ? planeDims.height : planeDims.width) * effScale * input.providerDownsampleScale),
      )
      const estH = Math.max(
        1,
        Math.round((rotSwap ? planeDims.width : planeDims.height) * effScale * input.providerDownsampleScale),
      )

      if (input.runId) {
        preflightRunObservationBudget({
          store: ctx.store,
          projectId,
          runId: input.runId,
          operationId: "image.slice",
          plane: input.plane,
          requestedSliceIndices: [input.sliceIndex],
          requestedVoxelBounds: null,
          currentDownsampleFactor: input.downsampleFactor,
          currentWidthPx: estW,
          currentHeightPx: estH,
          estimatedDelta: {
            observations: 1,
            frames: 1,
            pixels: estW * estH,
            bytes: 0,
            elapsedMs: 0,
          },
        })
      }

      return withEphemeralObsOutputDir(ctx.store, async (tmpDir) => {
        const workerRes =
          await options.observationWorkerAdapter!.executeImageSlice(
            {
              schemaVersion: SCHEMA_VERSION,
              volume: loaded.workerSpec,
              outputDir: tmpDir,
              allowedInputRoot: ctx.store.paths.assetsRootDir,
              allowedOutputRoot: tmpDir,
              plane: input.plane,
              sliceIndex: input.sliceIndex,
              ...(input.windowWidth !== undefined
                ? { windowWidth: input.windowWidth }
                : {}),
              ...(input.windowLevel !== undefined
                ? { windowLevel: input.windowLevel }
                : {}),
              rotateDeg: input.rotateDeg,
              flipHorizontal: display.flipHorizontal,
              flipVertical: display.flipVertical,
              scaleFactor: display.scaleFactor,
              downsampleFactor: input.downsampleFactor,
              providerDownsampleScale: input.providerDownsampleScale,
              allowMissingFrame: input.allowMissingFrame,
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
          samplingScale: "slice",
          ownerRunId: input.runId,
          commentGrantId: effectiveGrantId,
        })

        let runAccounting: ObservationRunAccounting | undefined
        if (input.runId) {
          const elapsedMs = Math.max(1, Math.ceil(performance.now() - t0))
          const delta: ObservationBudgetCounters = {
            observations: 1,
            frames: 1,
            pixels: base.widthPx * base.heightPx,
            bytes: r.pngByteLength,
            elapsedMs,
          }
          const sanitizedParams: Record<string, unknown> = {
            plane: base.plane,
            sliceIndex: base.sliceIndex,
            downsampleFactor: base.downsampleFactor,
            providerDownsampleScale: base.providerDownsampleScale,
          }
          runAccounting = ctx.store.recordResearchRunObservation({
            projectId,
            runId: input.runId,
            actorId: ctx.principal.actorId,
            stepId: input.stepId,
            parentStepId: input.parentStepId ?? null,
            operationId: "image.slice",
            operationVersion: "1.0.0",
            params: sanitizedParams,
            inputs: [input.volume],
            observationRef: {
              observationId: base.observationId,
              imageAssetId: base.image.assetId,
              samplingScale: "slice",
              plane: base.plane,
              sliceIndex: base.sliceIndex,
              coveredSliceIndices: [base.sliceIndex],
              widthPx: base.widthPx,
              heightPx: base.heightPx,
              renderedWidthPx: base.renderedWidthPx,
              renderedHeightPx: base.renderedHeightPx,
              deliveredWidthPx: base.deliveredWidthPx,
              deliveredHeightPx: base.deliveredHeightPx,
              providerDownsampleRatio: base.providerDownsampleRatio,
              frameCount: 1,
              pixelCount: delta.pixels,
              byteLength: delta.bytes,
              missingFrameCount: base.missingFrameFlag ? 1 : 0,
              suitableForPreciseWrite: base.suitableForPreciseWrite,
              isNativeResolution: base.isNativeResolution,
              spatialMapping: {
                frameId: base.frameId,
                plane: base.plane,
                sliceIndex: base.sliceIndex,
                pixelConvention: base.pixelConvention,
                originLPS: base.originLPS,
                stepULPS: base.stepULPS,
                stepVLPS: base.stepVLPS,
                actualVoxelBounds: base.actualVoxelBounds,
                requestedVoxelBounds: base.requestedVoxelBounds,
                clipped: base.clipped,
                missingFrameFlag: base.missingFrameFlag,
                windowWidth: base.windowWidth,
                windowLevel: base.windowLevel,
                transformsApplied: base.transformsApplied,
              },
              observationViewState: base.observationViewState,
              reconstructionRecipe: buildReconstructionRecipe(
                "image.slice",
                [input.volume],
                sanitizedParams,
              ),
              engineVersion: CORE_ENGINE_VERSION,
              durationMs: elapsedMs,
            },
            delta,
            buildBudgetExceededError: (errCtx) =>
              buildNarrowingErrorSpec({
                runId: input.runId!,
                operationId: "image.slice",
                plane: base.plane,
                requestedSliceIndices: [base.sliceIndex],
                requestedVoxelBounds: base.requestedVoxelBounds,
                currentDownsampleFactor: base.downsampleFactor,
                currentWidthPx: base.widthPx,
                currentHeightPx: base.heightPx,
                ...errCtx,
              }),
          })
        }

        return ImageSliceOutputSchema.parse({
          ...base,
          ...(runAccounting ? { runAccounting } : {}),
        })
      })
    },
  })

  // 4. image.crop (sync read, native-res ROI + anchor-direct anchorLPS/commentId + orthogonal companion planes + run budget)
  registry.register<ImageCropInput, ImageCropOutput>({
    id: "image.crop",
    version: "1.0.0",
    description:
      "Headlessly renders a native-resolution ROI PNG on axial, coronal, or sagittal planes (supporting direct spatial anchors via anchorLPS or commentId and optional orthogonal companion planes) with exact pixel-center LPS mapping, write-eligibility flags, and per-run budget accounting.",
    inputSchema: ImageCropInputSchema,
    outputSchema: ImageCropOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({ principal, workspaceId, projectId, rawInput, resolveStore }) => {
      authorizeObservationInAuthHook({
        principal,
        workspaceId,
        projectId,
        rawInput,
        resolveStore,
        operationId: "image.crop",
      })
    },
    async execute(input, ctx) {
      const t0 = performance.now()
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "image.crop" requires a projectId.',
        )
      }
      if (!options?.observationWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker observation adapter is not configured for image.crop.",
          { retryable: true },
        )
      }

      const display = resolveDisplayAliases(input)
      assertScaleBudget(display.scaleFactor, maxScaleFactor)
      const projectId = ctx.projectId
      const { effectivePrincipal, effectiveGrantId } =
        resolveEffectiveObservationPrincipal({
          principal: ctx.principal,
          store: ctx.store,
          projectId,
          runId: input.runId,
          operationId: "image.crop",
        })

      const loaded = loadPinnedVolumeForObservation(
        ctx.store,
        projectId,
        input.volume,
      )

      // Resolve direct spatial anchor (anchorLPS / commentId) or centerLPS / explicit crop
      let resolvedCenterLPS: Vec3 | undefined = input.centerLPS
      let resolvedSizePx: [number, number] | undefined = input.sizePx
      let resolvedExtentMm: [number, number] | undefined = input.extentMm
      let resolvedPlane: ObservationPlane = input.plane
      let resolvedSliceIndex: number | undefined = input.sliceIndex
      let directAnchorUsed = false
      let resolvedAnchor: ObservationResolvedAnchor | undefined

      if (input.anchorLPS !== undefined) {
        resolvedCenterLPS = input.anchorLPS
        if (!resolvedSizePx && !resolvedExtentMm) {
          resolvedSizePx = DEFAULT_ANCHOR_ROI_SIZE_PX
        }
        directAnchorUsed = true
        resolvedAnchor = {
          kind: "anchorLPS",
          anchorLPS: input.anchorLPS,
        }
      } else if (input.commentId !== undefined) {
        const comment = ctx.store.getComment(input.commentId)
        if (!comment) {
          throw new CoreStoreError(
            "RESOURCE_NOT_FOUND",
            `Spatial comment "${input.commentId}" does not exist.`,
            { details: { reason: "COMMENT_NOT_FOUND", commentId: input.commentId } },
          )
        }
        if (comment.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Spatial comment "${comment.commentId}" does not belong to project "${projectId}".`,
            {
              details: {
                reason: "CROSS_PROJECT_COMMENT",
                commentId: comment.commentId,
                projectId,
              },
            },
          )
        }
        if (comment.segmentIds.length > 0) {
          assertSegmentsAllowedForPrincipal(
            effectivePrincipal,
            comment.segmentIds,
            `observe anchor from comment "${comment.commentId}"`,
          )
        }
        if (comment.frameId !== loaded.regularGrid.spatial.frameId) {
          throw new CoreStoreError(
            "SPATIAL_MISMATCH",
            `Comment "${comment.commentId}" frameId "${comment.frameId}" does not match volume frameId "${loaded.regularGrid.spatial.frameId}".`,
            {
              details: {
                reason: "FRAME_ID_MISMATCH",
                commentFrameId: comment.frameId,
                volumeFrameId: loaded.regularGrid.spatial.frameId,
              },
            },
          )
        }
        if (comment.anchor.kind === "point") {
          resolvedCenterLPS = comment.anchor.pointLPS
          if (!resolvedSizePx && !resolvedExtentMm) {
            resolvedSizePx = DEFAULT_ANCHOR_ROI_SIZE_PX
          }
        } else {
          // sliceROI anchor: compute centroid in LPS and tight bounding crop around bboxIjk
          const poly = comment.anchor.polygonLPS
          let sx = 0
          let sy = 0
          let sz = 0
          for (const v of poly) {
            sx += v[0]
            sy += v[1]
            sz += v[2]
          }
          resolvedCenterLPS = [
            sx / poly.length,
            sy / poly.length,
            sz / poly.length,
          ]
          if (comment.anchor.plane && input.sliceIndex === undefined) {
            resolvedPlane = comment.anchor.plane
          }
          if (comment.anchor.sliceIndex !== undefined && input.sliceIndex === undefined) {
            resolvedSliceIndex = comment.anchor.sliceIndex
          }
          if (!resolvedSizePx && !resolvedExtentMm) {
            const [bx0, bx1, by0, by1, bz0, bz1] = comment.anchor.bboxIjk
            const pad = 8
            if (resolvedPlane === "axial") {
              resolvedSizePx = [Math.max(16, bx1 - bx0 + pad * 2), Math.max(16, by1 - by0 + pad * 2)]
            } else if (resolvedPlane === "coronal") {
              resolvedSizePx = [Math.max(16, bx1 - bx0 + pad * 2), Math.max(16, bz1 - bz0 + pad * 2)]
            } else {
              resolvedSizePx = [Math.max(16, by1 - by0 + pad * 2), Math.max(16, bz1 - bz0 + pad * 2)]
            }
          }
        }
        directAnchorUsed = true
        resolvedAnchor = {
          kind: "commentId",
          commentId: comment.commentId,
          anchorLPS: resolvedCenterLPS,
        }
      } else if (input.centerLPS !== undefined) {
        resolvedAnchor = {
          kind: "centerLPS",
          anchorLPS: input.centerLPS,
        }
      } else {
        resolvedAnchor = { kind: "crop" }
      }

      const companionPlanes: ObservationPlane[] = []
      if (
        (input.includeOrthogonalPlanes || input.orthogonalPlanes !== undefined) &&
        resolvedCenterLPS !== undefined
      ) {
        const candidates: ObservationPlane[] =
          input.orthogonalPlanes ?? ["axial", "coronal", "sagittal"]
        for (const p of candidates) {
          if (p !== resolvedPlane && !companionPlanes.includes(p)) {
            companionPlanes.push(p)
          }
        }
      }

      const allRequestedPlanes: ObservationPlane[] = [
        resolvedPlane,
        ...companionPlanes,
      ]
      const effScale = display.scaleFactor / input.downsampleFactor
      const estW = Math.max(
        1,
        Math.round(
          (input.crop
            ? input.crop.uRange[1] - input.crop.uRange[0]
            : (resolvedSizePx?.[0] ?? 64)) *
            effScale *
            input.providerDownsampleScale,
        ),
      )
      const estH = Math.max(
        1,
        Math.round(
          (input.crop
            ? input.crop.vRange[1] - input.crop.vRange[0]
            : (resolvedSizePx?.[1] ?? 64)) *
            effScale *
            input.providerDownsampleScale,
        ),
      )

      if (input.runId) {
        preflightRunObservationBudget({
          store: ctx.store,
          projectId,
          runId: input.runId,
          operationId: "image.crop",
          plane: resolvedPlane,
          requestedSliceIndices:
            resolvedSliceIndex !== undefined ? [resolvedSliceIndex] : [],
          requestedVoxelBounds: null,
          requestedPlanes: allRequestedPlanes,
          currentDownsampleFactor: input.downsampleFactor,
          currentWidthPx: estW,
          currentHeightPx: estH,
          estimatedDelta: {
            observations: 1,
            frames: allRequestedPlanes.length,
            pixels: estW * estH * allRequestedPlanes.length,
            bytes: 0,
            elapsedMs: 0,
          },
        })
      }

      return withEphemeralObsOutputDir(ctx.store, async (tmpDir) => {
        const renderOnePlane = async (
          plane: ObservationPlane,
          isPrimary: boolean,
        ): Promise<WorkerObsRenderData> => {
          const workerRes =
            await options.observationWorkerAdapter!.executeImageCrop(
              {
                schemaVersion: SCHEMA_VERSION,
                volume: loaded.workerSpec,
                outputDir: tmpDir,
                allowedInputRoot: ctx.store.paths.assetsRootDir,
                allowedOutputRoot: tmpDir,
                plane,
                ...(isPrimary && resolvedSliceIndex !== undefined
                  ? { sliceIndex: resolvedSliceIndex }
                  : {}),
                ...(isPrimary && input.crop !== undefined
                  ? { crop: input.crop }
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
                ...(input.windowWidth !== undefined
                  ? { windowWidth: input.windowWidth }
                  : {}),
                ...(input.windowLevel !== undefined
                  ? { windowLevel: input.windowLevel }
                  : {}),
                rotateDeg: input.rotateDeg,
                flipHorizontal: display.flipHorizontal,
                flipVertical: display.flipVertical,
                scaleFactor: display.scaleFactor,
                downsampleFactor: input.downsampleFactor,
                providerDownsampleScale: input.providerDownsampleScale,
                allowMissingFrame: input.allowMissingFrame,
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
          return workerRes.result
        }

        const primaryRender = await renderOnePlane(resolvedPlane, true)
        const companionRenders: WorkerObsRenderData[] = []
        for (const cp of companionPlanes) {
          companionRenders.push(await renderOnePlane(cp, false))
        }

        const primaryObs = commitRenderedSliceObservation({
          store: ctx.store,
          workspaceId: ctx.workspaceId,
          projectId,
          volume: input.volume,
          tmpDir,
          render: primaryRender,
          samplingScale: "crop",
          ownerRunId: input.runId,
          commentGrantId: effectiveGrantId,
          directAnchorUsed,
          resolvedAnchor,
        })

        const orthogonalViews = companionRenders.map((cr) =>
          commitRenderedSliceObservation({
            store: ctx.store,
            workspaceId: ctx.workspaceId,
            projectId,
            volume: input.volume,
            tmpDir,
            render: cr,
            samplingScale: "crop",
            ownerRunId: input.runId,
            commentGrantId: effectiveGrantId,
            directAnchorUsed,
            resolvedAnchor,
          }),
        )

        let runAccounting: ObservationRunAccounting | undefined
        if (input.runId) {
          const elapsedMs = Math.max(1, Math.ceil(performance.now() - t0))
          const allRenders = [primaryRender, ...companionRenders]
          const totalPixels = allRenders.reduce(
            (acc, r) =>
              acc +
              (r.deliveredWidthPx ?? r.widthPx) *
                (r.deliveredHeightPx ?? r.heightPx),
            0,
          )
          const totalBytes = allRenders.reduce(
            (acc, r) => acc + r.pngByteLength,
            0,
          )
          const missingCount = allRenders.filter((r) => r.missingFrameFlag).length
          const delta: ObservationBudgetCounters = {
            observations: 1,
            frames: allRenders.length,
            pixels: totalPixels,
            bytes: totalBytes,
            elapsedMs,
          }
          const sanitizedParams: Record<string, unknown> = {
            plane: primaryObs.plane,
            sliceIndex: primaryObs.sliceIndex,
            cropBoundsIjk: primaryObs.cropBoundsIjk,
            directAnchorUsed,
            orthogonalPlanes: companionPlanes,
            downsampleFactor: primaryObs.downsampleFactor,
            providerDownsampleScale: primaryObs.providerDownsampleScale,
          }
          runAccounting = ctx.store.recordResearchRunObservation({
            projectId,
            runId: input.runId,
            actorId: ctx.principal.actorId,
            stepId: input.stepId,
            parentStepId: input.parentStepId ?? null,
            operationId: "image.crop",
            operationVersion: "1.0.0",
            params: sanitizedParams,
            inputs: [input.volume],
            observationRef: {
              observationId: primaryObs.observationId,
              imageAssetId: primaryObs.image.assetId,
              ...(orthogonalViews.length > 0
                ? {
                    companionImageAssetIds: orthogonalViews.map(
                      (v) => v.image.assetId,
                    ),
                  }
                : {}),
              samplingScale: "crop",
              plane: primaryObs.plane,
              sliceIndex: primaryObs.sliceIndex,
              coveredSliceIndices: [primaryObs.sliceIndex],
              widthPx: primaryObs.widthPx,
              heightPx: primaryObs.heightPx,
              renderedWidthPx: primaryObs.renderedWidthPx,
              renderedHeightPx: primaryObs.renderedHeightPx,
              deliveredWidthPx: primaryObs.deliveredWidthPx,
              deliveredHeightPx: primaryObs.deliveredHeightPx,
              providerDownsampleRatio: primaryObs.providerDownsampleRatio,
              frameCount: allRenders.length,
              pixelCount: totalPixels,
              byteLength: totalBytes,
              missingFrameCount: missingCount,
              suitableForPreciseWrite:
                primaryObs.suitableForPreciseWrite &&
                orthogonalViews.every((v) => v.suitableForPreciseWrite),
              isNativeResolution: primaryObs.isNativeResolution,
              spatialMapping: {
                frameId: primaryObs.frameId,
                plane: primaryObs.plane,
                sliceIndex: primaryObs.sliceIndex,
                pixelConvention: primaryObs.pixelConvention,
                originLPS: primaryObs.originLPS,
                stepULPS: primaryObs.stepULPS,
                stepVLPS: primaryObs.stepVLPS,
                actualVoxelBounds: primaryObs.actualVoxelBounds,
                requestedVoxelBounds: primaryObs.requestedVoxelBounds,
                clipped: primaryObs.clipped,
                missingFrameFlag: primaryObs.missingFrameFlag,
                windowWidth: primaryObs.windowWidth,
                windowLevel: primaryObs.windowLevel,
                transformsApplied: primaryObs.transformsApplied,
              },
              observationViewState: primaryObs.observationViewState,
              reconstructionRecipe: buildReconstructionRecipe(
                "image.crop",
                [input.volume],
                sanitizedParams,
              ),
              engineVersion: CORE_ENGINE_VERSION,
              durationMs: elapsedMs,
            },
            delta,
            buildBudgetExceededError: (errCtx) =>
              buildNarrowingErrorSpec({
                runId: input.runId!,
                operationId: "image.crop",
                plane: primaryObs.plane,
                requestedSliceIndices: [primaryObs.sliceIndex],
                requestedVoxelBounds: primaryObs.requestedVoxelBounds,
                requestedPlanes: allRequestedPlanes,
                currentDownsampleFactor: primaryObs.downsampleFactor,
                currentWidthPx: primaryObs.widthPx,
                currentHeightPx: primaryObs.heightPx,
                ...errCtx,
              }),
          })
        }

        return ImageCropOutputSchema.parse({
          ...primaryObs,
          ...(orthogonalViews.length > 0 ? { orthogonalViews } : {}),
          ...(runAccounting ? { runAccounting } : {}),
        })
      })
    },
  })

  // 5. image.sample (sync read, raw calibrated HU/intensity independent of display W/L + optional run budget)
  registry.register<ImageSampleInput, ImageSampleOutput>({
    id: "image.sample",
    version: "1.0.0",
    description:
      "Samples raw calibrated physical intensity values (e.g. HU) at patient LPS points, voxel indices, or bounded 3D ROIs — strictly independent of any display Window/Level settings.",
    inputSchema: ImageSampleInputSchema,
    outputSchema: ImageSampleOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({ principal, workspaceId, projectId, rawInput, resolveStore }) => {
      authorizeObservationInAuthHook({
        principal,
        workspaceId,
        projectId,
        rawInput,
        resolveStore,
        operationId: "image.sample",
      })
    },
    async execute(input, ctx) {
      const t0 = performance.now()
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "image.sample" requires a projectId.',
        )
      }
      if (!options?.observationWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker observation adapter is not configured for image.sample.",
          { retryable: true },
        )
      }

      const totalPoints =
        (input.pointsLPS?.length ?? 0) + (input.voxelsIjk?.length ?? 0)
      if (totalPoints > maxSamplePoints) {
        throw new CoreStoreError(
          "LIMIT_EXCEEDED",
          `Requested ${totalPoints} sample points, exceeding maximum budget of ${maxSamplePoints}.`,
          {
            details: { requestedPoints: totalPoints, maxSamplePoints },
            suggestions: [
              `Reduce sample points to <= ${maxSamplePoints} per call.`,
            ],
          },
        )
      }

      if (input.roiIjk) {
        const [x0, x1, y0, y1, z0, z1] = input.roiIjk
        const roiVoxels = (x1 - x0) * (y1 - y0) * (z1 - z0)
        if (roiVoxels > maxRoiVoxels) {
          throw new CoreStoreError(
            "LIMIT_EXCEEDED",
            `Requested roiIjk contains ${roiVoxels} voxels, exceeding maximum budget of ${maxRoiVoxels}.`,
            {
              details: { requestedVoxels: roiVoxels, maxRoiVoxels },
              suggestions: [`Shrink roiIjk to <= ${maxRoiVoxels} voxels.`],
            },
          )
        }
      }

      const projectId = ctx.projectId
      resolveEffectiveObservationPrincipal({
        principal: ctx.principal,
        store: ctx.store,
        projectId,
        runId: input.runId,
        operationId: "image.sample",
      })

      if (input.runId) {
        preflightRunObservationBudget({
          store: ctx.store,
          projectId,
          runId: input.runId,
          operationId: "image.sample",
          plane: "axial",
          requestedSliceIndices: [],
          requestedVoxelBounds: input.roiIjk
            ? {
                xRange: [input.roiIjk[0], input.roiIjk[1]],
                yRange: [input.roiIjk[2], input.roiIjk[3]],
                zRange: [input.roiIjk[4], input.roiIjk[5]],
              }
            : null,
          estimatedDelta: {
            observations: 1,
            frames: 0,
            pixels: 0,
            bytes: 0,
            elapsedMs: 0,
          },
        })
      }

      const loaded = loadPinnedVolumeForObservation(
        ctx.store,
        projectId,
        input.volume,
      )

      const workerRes =
        await options.observationWorkerAdapter.executeImageSample(
          {
            schemaVersion: SCHEMA_VERSION,
            volume: loaded.workerSpec,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            ...(input.pointsLPS ? { pointsLPS: input.pointsLPS } : {}),
            ...(input.voxelsIjk ? { voxelsIjk: input.voxelsIjk } : {}),
            ...(input.roiIjk ? { roiIjk: input.roiIjk } : {}),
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

      const r = workerRes.result
      let runAccounting: ObservationRunAccounting | undefined
      if (input.runId) {
        const elapsedMs = Math.max(1, Math.ceil(performance.now() - t0))
        const delta: ObservationBudgetCounters = {
          observations: 1,
          frames: 0,
          pixels: 0,
          bytes: 0,
          elapsedMs,
        }
        const sanitizedParams: Record<string, unknown> = {
          pointCount: r.samples.length,
          hasRoi: Boolean(r.roiStats),
        }
        runAccounting = ctx.store.recordResearchRunObservation({
          projectId,
          runId: input.runId,
          actorId: ctx.principal.actorId,
          stepId: input.stepId,
          parentStepId: input.parentStepId ?? null,
          operationId: "image.sample",
          operationVersion: "1.0.0",
          params: sanitizedParams,
          inputs: [input.volume],
          observationRef: {
            observationId: makeObservationId(),
            frameCount: 0,
            pixelCount: 0,
            byteLength: 0,
            missingFrameCount: 0,
            engineVersion: CORE_ENGINE_VERSION,
            durationMs: elapsedMs,
          },
          delta,
          buildBudgetExceededError: (errCtx) =>
            buildNarrowingErrorSpec({
              runId: input.runId!,
              operationId: "image.sample",
              plane: "axial",
              requestedSliceIndices: [],
              requestedVoxelBounds: r.roiStats?.actualVoxelBounds ?? null,
              ...errCtx,
            }),
        })
      }

      return ImageSampleOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId,
        volume: input.volume,
        frameId: r.frameId,
        ...(r.modality !== undefined ? { modality: r.modality } : {}),
        unit: r.unit,
        intensityUnit: r.intensityUnit ?? r.unit,
        displayWindowLevelApplied: false,
        samples: r.samples,
        ...(r.roiStats ? { roiStats: r.roiStats } : {}),
        ...(runAccounting ? { runAccounting } : {}),
      })
    },
  })

  // 6. segmentation.overlay (sync read, composite PNG of volume + pinned authorized segmentation + independent view state + run budget)
  registry.register<SegmentationOverlayInput, SegmentationOverlayOutput>({
    id: "segmentation.overlay",
    version: "1.0.0",
    description:
      "Headlessly renders a lossless RGB PNG overlay of a pinned volume and pinned segmentation (DICOM SEG or NIfTI mask) on axial, coronal, or sagittal planes with strict grid equality validation, principal segment-scope filtering, exact LPS back-projection, per-segment hit counts, and overlap counts.",
    inputSchema: SegmentationOverlayInputSchema,
    outputSchema: SegmentationOverlayOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({ principal, workspaceId, projectId, rawInput, resolveStore }) => {
      authorizeObservationInAuthHook({
        principal,
        workspaceId,
        projectId,
        rawInput,
        resolveStore,
        operationId: "segmentation.overlay",
      })
    },
    async execute(input, ctx) {
      const t0 = performance.now()
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "segmentation.overlay" requires a projectId.',
        )
      }
      if (!options?.observationWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker observation adapter is not configured for segmentation.overlay.",
          { retryable: true },
        )
      }

      const display = resolveDisplayAliases(input)
      assertScaleBudget(display.scaleFactor, maxScaleFactor)
      const projectId = ctx.projectId
      const { effectivePrincipal, effectiveGrantId } =
        resolveEffectiveObservationPrincipal({
          principal: ctx.principal,
          store: ctx.store,
          projectId,
          runId: input.runId,
          operationId: "segmentation.overlay",
        })

      const loadedVol = loadPinnedVolumeForObservation(
        ctx.store,
        projectId,
        input.volume,
      )
      const loadedSeg = loadPinnedSegmentationForObservation(
        ctx.store,
        projectId,
        input.segmentation,
      )

      // Strictly enforce volume/segmentation spatial grid & frame equality BEFORE worker dispatch!
      assertVolumeAndSegmentationGridMatch(
        loadedVol.regularGrid,
        loadedSeg.regularGrid,
      )

      const selectedSegments = selectAuthorizedSegmentsForObservation({
        segRef: input.segmentation,
        allSegments: loadedSeg.segments,
        requestedSegmentIds: input.segmentIds,
        effectivePrincipal,
        operationId: "segmentation.overlay",
      })

      const planeDims = estimatePlaneDims(loadedVol.regularGrid, input.plane)
      const effScale = display.scaleFactor / input.downsampleFactor
      const estW = Math.max(
        1,
        Math.round(
          (input.crop
            ? input.crop.uRange[1] - input.crop.uRange[0]
            : (input.sizePx?.[0] ?? planeDims.width)) *
            effScale *
            input.providerDownsampleScale,
        ),
      )
      const estH = Math.max(
        1,
        Math.round(
          (input.crop
            ? input.crop.vRange[1] - input.crop.vRange[0]
            : (input.sizePx?.[1] ?? planeDims.height)) *
            effScale *
            input.providerDownsampleScale,
        ),
      )

      if (input.runId) {
        preflightRunObservationBudget({
          store: ctx.store,
          projectId,
          runId: input.runId,
          operationId: "segmentation.overlay",
          plane: input.plane,
          requestedSliceIndices:
            input.sliceIndex !== undefined ? [input.sliceIndex] : [],
          requestedVoxelBounds: null,
          currentDownsampleFactor: input.downsampleFactor,
          currentWidthPx: estW,
          currentHeightPx: estH,
          estimatedDelta: {
            observations: 1,
            frames: 1,
            pixels: estW * estH,
            bytes: 0,
            elapsedMs: 0,
          },
        })
      }

      const workerSegments: WorkerObsSegmentSpec[] = selectedSegments.map(
        (seg) => {
          const overrideColor = input.segmentColors?.[seg.segmentId]
          return {
            segmentId: seg.segmentId,
            segmentNumber: seg.segmentNumber,
            label: seg.label,
            checkpointManifest: seg.checkpointManifest,
            checkpointPayloadPath: seg.checkpointPayloadPath,
            ...(overrideColor ? { colorRgb: overrideColor } : {}),
          }
        },
      )

      return withEphemeralObsOutputDir(ctx.store, async (tmpDir) => {
        const workerRes =
          await options.observationWorkerAdapter!.executeSegmentationOverlay(
            {
              schemaVersion: SCHEMA_VERSION,
              volume: loadedVol.workerSpec,
              segmentationGrid: loadedSeg.regularGrid,
              segments: workerSegments,
              outputDir: tmpDir,
              allowedInputRoot: ctx.store.paths.assetsRootDir,
              allowedOutputRoot: tmpDir,
              plane: input.plane,
              ...(input.sliceIndex !== undefined
                ? { sliceIndex: input.sliceIndex }
                : {}),
              ...(input.crop !== undefined ? { crop: input.crop } : {}),
              ...(input.centerLPS !== undefined
                ? { centerLPS: input.centerLPS }
                : {}),
              ...(input.sizePx !== undefined ? { sizePx: input.sizePx } : {}),
              ...(input.extentMm !== undefined
                ? { extentMm: input.extentMm }
                : {}),
              opacity: input.opacity,
              ...(input.windowWidth !== undefined
                ? { windowWidth: input.windowWidth }
                : {}),
              ...(input.windowLevel !== undefined
                ? { windowLevel: input.windowLevel }
                : {}),
              rotateDeg: input.rotateDeg,
              flipHorizontal: display.flipHorizontal,
              flipVertical: display.flipVertical,
              scaleFactor: display.scaleFactor,
              downsampleFactor: input.downsampleFactor,
              providerDownsampleScale: input.providerDownsampleScale,
              allowMissingFrame: input.allowMissingFrame,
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
          segmentIds: selectedSegments.map((s) => s.segmentId),
          commentGrantId: effectiveGrantId,
        })

        let runAccounting: ObservationRunAccounting | undefined
        if (input.runId) {
          const elapsedMs = Math.max(1, Math.ceil(performance.now() - t0))
          const delta: ObservationBudgetCounters = {
            observations: 1,
            frames: 1,
            pixels: base.widthPx * base.heightPx,
            bytes: r.pngByteLength,
            elapsedMs,
          }
          const sanitizedParams: Record<string, unknown> = {
            plane: base.plane,
            sliceIndex: base.sliceIndex,
            downsampleFactor: base.downsampleFactor,
            providerDownsampleScale: base.providerDownsampleScale,
          }
          runAccounting = ctx.store.recordResearchRunObservation({
            projectId,
            runId: input.runId,
            actorId: ctx.principal.actorId,
            stepId: input.stepId,
            parentStepId: input.parentStepId ?? null,
            operationId: "segmentation.overlay",
            operationVersion: "1.0.0",
            params: sanitizedParams,
            inputs: [input.volume, input.segmentation],
            observationRef: {
              observationId: base.observationId,
              imageAssetId: base.image.assetId,
              samplingScale: "overlay",
              plane: base.plane,
              sliceIndex: base.sliceIndex,
              coveredSliceIndices: [base.sliceIndex],
              widthPx: base.widthPx,
              heightPx: base.heightPx,
              renderedWidthPx: base.renderedWidthPx,
              renderedHeightPx: base.renderedHeightPx,
              deliveredWidthPx: base.deliveredWidthPx,
              deliveredHeightPx: base.deliveredHeightPx,
              providerDownsampleRatio: base.providerDownsampleRatio,
              frameCount: 1,
              pixelCount: delta.pixels,
              byteLength: delta.bytes,
              missingFrameCount: base.missingFrameFlag ? 1 : 0,
              suitableForPreciseWrite: base.suitableForPreciseWrite,
              isNativeResolution: base.isNativeResolution,
              segmentIds: selectedSegments.map((s) => s.segmentId),
              observationViewState: base.observationViewState,
              reconstructionRecipe: buildReconstructionRecipe(
                "segmentation.overlay",
                [input.volume, input.segmentation],
                sanitizedParams,
              ),
              engineVersion: CORE_ENGINE_VERSION,
              durationMs: elapsedMs,
            },
            delta,
            buildBudgetExceededError: (errCtx) =>
              buildNarrowingErrorSpec({
                runId: input.runId!,
                operationId: "segmentation.overlay",
                plane: base.plane,
                requestedSliceIndices: [base.sliceIndex],
                requestedVoxelBounds: base.requestedVoxelBounds,
                currentDownsampleFactor: base.downsampleFactor,
                currentWidthPx: base.widthPx,
                currentHeightPx: base.heightPx,
                ...errCtx,
              }),
          })
        }

        return SegmentationOverlayOutputSchema.parse({
          ...base,
          ...(runAccounting ? { runAccounting } : {}),
          segmentation: input.segmentation,
          visibleSegments: r.visibleSegments,
          hitCountsOnSlice: r.hitCountsOnSlice,
          overlapPixelCount: r.overlapPixelCount,
        })
      })
    },
  })

  // 7. viewer.snapshot (sync read, enforces live session view-share authorization & returns UI_SESSION_UNAVAILABLE when disconnected)
  registry.register<ViewerSnapshotInput, ViewerSnapshotOutput>({
    id: "viewer.snapshot",
    version: "1.0.0",
    description:
      "Captures a live browser viewport snapshot from the render layer only (excluding activity bar, virtual cursor, hover tooltips) under an active ViewShareGrant; consumes share_once grants immediately, independently checks model pixel access, and returns UI_SESSION_UNAVAILABLE when no live UI session is attached without disrupting headless observations.",
    inputSchema: ViewerSnapshotInputSchema,
    outputSchema: ViewerSnapshotOutputSchema,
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
        operationId: "viewer.snapshot",
      })
      if (
        projectId &&
        options?.viewSessionRegistry &&
        rawInput !== null &&
        typeof rawInput === "object"
      ) {
        const raw = rawInput as { sessionId?: unknown; grantId?: unknown }
        const sessionId =
          typeof raw.sessionId === "string" && raw.sessionId.trim().length > 0
            ? raw.sessionId.trim()
            : undefined
        const grantId =
          typeof raw.grantId === "string" && raw.grantId.trim().length > 0
            ? raw.grantId.trim()
            : undefined
        options.viewSessionRegistry.assertSnapshotRequestScope({
          workspaceId,
          projectId,
          sessionId,
          grantId,
        })
      }
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "viewer.snapshot" requires a projectId.',
        )
      }
      const projectId = ctx.projectId
      const { effectivePrincipal, effectiveGrantId } =
        resolveEffectiveObservationPrincipal({
          principal: ctx.principal,
          store: ctx.store,
          projectId,
          operationId: "viewer.snapshot",
        })

      if (options?.viewSessionRegistry) {
        const observationId = makeObservationId()
        return withEphemeralObsOutputDir(ctx.store, async (tmpDir) =>
          options.viewSessionRegistry!.captureAuthorizedSnapshot({
            principal: effectivePrincipal,
            effectiveGrantId,
            store: ctx.store,
            workspaceId: ctx.workspaceId,
            projectId,
            input,
            tmpDir,
            observationId,
          }),
        )
      }

      const hasLive =
        options?.hasLiveUiSession?.({
          workspaceId: ctx.workspaceId,
          projectId,
          viewportId: input.viewportId,
          sessionId: input.sessionId,
        }) ?? false

      if (!hasLive) {
        throw new CoreStoreError(
          "UI_SESSION_UNAVAILABLE",
          "No live browser UI session is currently attached to capture a viewport snapshot. Headless observations (image.overview, image.montage, image.slice, image.crop, image.sample, segmentation.overlay) remain available.",
          {
            retryable: true,
            details: {
              reason: "NO_LIVE_UI_SESSION",
              workspaceId: ctx.workspaceId,
              projectId,
              ...(input.viewportId ? { viewportId: input.viewportId } : {}),
              ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            },
            suggestions: [
              "Use headless observation operations (image.overview, image.montage, image.slice, image.crop, image.sample, segmentation.overlay) which require zero browser process.",
              "Attach a live browser viewer session before calling viewer.snapshot.",
            ],
          },
        )
      }

      throw new CoreStoreError(
        "UI_SESSION_UNAVAILABLE",
        "Live viewer snapshot transport is not attached in this headless Core runtime.",
        {
          retryable: true,
          details: {
            reason: "VIEWER_SNAPSHOT_TRANSPORT_UNAVAILABLE",
            workspaceId: ctx.workspaceId,
            projectId,
          },
        },
      )
    },
  })

  return registry
}
