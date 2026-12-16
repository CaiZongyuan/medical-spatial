import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import {
  type ApiError,
  type ArtifactRef,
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
  type RegularGrid,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  type SegmentationOverlayInput,
  SegmentationOverlayInputSchema,
  type SegmentationOverlayOutput,
  SegmentationOverlayOutputSchema,
  SegmentationPayloadSchema,
  type ViewerSnapshotInput,
  ViewerSnapshotInputSchema,
  type ViewerSnapshotOutput,
  ViewerSnapshotOutputSchema,
  VolumePayloadSchema,
  type WorkerImageCropPayload,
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
import { assertCommentGrantAuthorizedInAuthHook } from "./comment-operations.js"
import { CoreStoreError } from "./errors.js"
import type { OperationRegistry } from "./operation-registry.js"
import { resolveContainedPath } from "./paths.js"
import type { WorkspaceStore } from "./store.js"

export type ObservationRenderWorkerResult =
  | { readonly ok: true; readonly result: WorkerObsRenderData }
  | { readonly ok: false; readonly error: ApiError }

export type ObservationSampleWorkerResult =
  | { readonly ok: true; readonly result: WorkerImageSampleData }
  | { readonly ok: false; readonly error: ApiError }

export type ObservationOverlayWorkerResult =
  | { readonly ok: true; readonly result: WorkerSegmentationOverlayData }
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
  readonly hasLiveUiSession?: (ctx: {
    readonly workspaceId: string
    readonly projectId: string
    readonly viewportId?: string
    readonly sessionId?: string
  }) => boolean
}

interface LoadedVolumeForObs {
  readonly regularGrid: RegularGrid
  readonly workerSpec: WorkerObsVolumeSpec
}

interface LoadedSegmentForObs {
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly checkpointManifest: MaskCheckpointManifest
  readonly checkpointPayloadPath: string | null
}

interface LoadedSegmentationForObs {
  readonly regularGrid: RegularGrid
  readonly segments: readonly LoadedSegmentForObs[]
}

function loadPinnedVolumeForObservation(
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
  } else {
    const niftiParsed = NiftiVolumePayloadSchema.safeParse(rev.payload)
    if (niftiParsed.success) {
      regularGrid = niftiParsed.data.regularGrid
      computeAssetId = niftiParsed.data.computeAssetId
      rescaleSlope = niftiParsed.data.rescaleSlope
      rescaleIntercept = niftiParsed.data.rescaleIntercept
      intensityUnit = niftiParsed.data.intensityUnit ?? null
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
    workerSpec: {
      volumeBinaryPath: resolvedAsset.diskPath,
      regularGrid,
      ...(rescaleSlope !== undefined ? { rescaleSlope } : {}),
      ...(rescaleIntercept !== undefined ? { rescaleIntercept } : {}),
      ...(sliceRescale !== undefined ? { sliceRescale } : {}),
      intensityUnit,
    },
  }
}

function loadPinnedSegmentationForObservation(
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
    }
  }

  throw new CoreStoreError(
    "CORRUPT_ASSET",
    `Segmentation ${segRef.id}@${segRef.revision} payload failed schema validation.`,
    { details: { artifactId: segRef.id, revision: segRef.revision } },
  )
}

function assertVolumeAndSegmentationGridMatch(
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

function withEphemeralObsOutputDir<T>(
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

function assertScaleBudget(scaleFactor: number, maxScaleFactor: number): void {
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

function makeObservationId(): string {
  return `obs-${randomUUID().replaceAll("-", "").slice(0, 16)}`
}

function commitRenderedSliceObservation(params: {
  store: WorkspaceStore
  workspaceId: string
  projectId: string
  volume: ArtifactRef
  tmpDir: string
  render: WorkerObsRenderData
}) {
  const { store, workspaceId, projectId, volume, tmpDir, render: r } = params
  const stagedPath = resolve(tmpDir, r.stagedPngFileName)
  const imageAsset = store.putDerivedObservationAsset({
    projectId,
    sourcePath: stagedPath,
    expectedSha256: r.pngSha256,
    expectedByteLength: r.pngByteLength,
    mediaType: r.mediaType,
  })
  return {
    schemaVersion: SCHEMA_VERSION,
    observationId: makeObservationId(),
    workspaceId,
    projectId,
    volume,
    image: imageAsset,
    mediaType: r.mediaType,
    widthPx: r.widthPx,
    heightPx: r.heightPx,
    pixelConvention: r.pixelConvention,
    originLPS: r.originLPS,
    stepULPS: r.stepULPS,
    stepVLPS: r.stepVLPS,
    plane: r.plane,
    sliceIndex: r.sliceIndex,
    actualVoxelBounds: r.actualVoxelBounds,
    requestedVoxelBounds: r.requestedVoxelBounds,
    clipped: r.clipped,
    missingFrameFlag: r.missingFrameFlag,
    transformsApplied: r.transformsApplied,
    windowWidth: r.windowWidth,
    windowLevel: r.windowLevel,
    frameId: r.frameId,
    redaction: { applied: false, policyVersion: "v1" },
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

  // 1. image.slice (sync read, zero-browser lossless PNG + exact LPS back-projection)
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
    assertAuthorized: ({ principal, workspaceId, projectId, resolveStore }) => {
      assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "image.slice",
        operationKind: "observe",
      })
    },
    async execute(input, ctx) {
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

      assertScaleBudget(input.scaleFactor, maxScaleFactor)
      const projectId = ctx.projectId
      const loaded = loadPinnedVolumeForObservation(
        ctx.store,
        projectId,
        input.volume,
      )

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
              flipHorizontal: input.flipHorizontal,
              flipVertical: input.flipVertical,
              scaleFactor: input.scaleFactor,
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

        return ImageSliceOutputSchema.parse(
          commitRenderedSliceObservation({
            store: ctx.store,
            workspaceId: ctx.workspaceId,
            projectId,
            volume: input.volume,
            tmpDir,
            render: workerRes.result,
          }),
        )
      })
    },
  })

  // 2. image.crop (sync read, high-resolution ROI crop with edge clamping & LPS mapping)
  registry.register<ImageCropInput, ImageCropOutput>({
    id: "image.crop",
    version: "1.0.0",
    description:
      "Headlessly renders a cropped high-resolution ROI PNG on an axial, coronal, or sagittal plane with edge clamping, actual/requested voxel bounds, and updated pixel-center LPS back-projection mapping.",
    inputSchema: ImageCropInputSchema,
    outputSchema: ImageCropOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({ principal, workspaceId, projectId, resolveStore }) => {
      assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "image.crop",
        operationKind: "observe",
      })
    },
    async execute(input, ctx) {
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

      assertScaleBudget(input.scaleFactor, maxScaleFactor)
      const projectId = ctx.projectId
      const loaded = loadPinnedVolumeForObservation(
        ctx.store,
        projectId,
        input.volume,
      )

      return withEphemeralObsOutputDir(ctx.store, async (tmpDir) => {
        const workerRes =
          await options.observationWorkerAdapter!.executeImageCrop(
            {
              schemaVersion: SCHEMA_VERSION,
              volume: loaded.workerSpec,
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
              ...(input.windowWidth !== undefined
                ? { windowWidth: input.windowWidth }
                : {}),
              ...(input.windowLevel !== undefined
                ? { windowLevel: input.windowLevel }
                : {}),
              rotateDeg: input.rotateDeg,
              flipHorizontal: input.flipHorizontal,
              flipVertical: input.flipVertical,
              scaleFactor: input.scaleFactor,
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

        return ImageCropOutputSchema.parse(
          commitRenderedSliceObservation({
            store: ctx.store,
            workspaceId: ctx.workspaceId,
            projectId,
            volume: input.volume,
            tmpDir,
            render: workerRes.result,
          }),
        )
      })
    },
  })

  // 3. image.sample (sync read, raw calibrated HU/intensity independent of display W/L)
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
    assertAuthorized: ({ principal, workspaceId, projectId, resolveStore }) => {
      assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "image.sample",
        operationKind: "observe",
      })
    },
    async execute(input, ctx) {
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
      return ImageSampleOutputSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId,
        volume: input.volume,
        frameId: r.frameId,
        unit: r.unit,
        displayWindowLevelApplied: false,
        samples: r.samples,
        ...(r.roiStats ? { roiStats: r.roiStats } : {}),
      })
    },
  })

  // 4. segmentation.overlay (sync read, composite PNG of volume + pinned segmentation)
  registry.register<SegmentationOverlayInput, SegmentationOverlayOutput>({
    id: "segmentation.overlay",
    version: "1.0.0",
    description:
      "Headlessly renders a lossless RGB PNG overlay of a pinned volume and pinned segmentation (DICOM SEG or NIfTI mask) on axial, coronal, or sagittal planes with strict grid equality validation, exact LPS back-projection, per-segment hit counts, and overlap counts.",
    inputSchema: SegmentationOverlayInputSchema,
    outputSchema: SegmentationOverlayOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({ principal, workspaceId, projectId, resolveStore }) => {
      assertCommentGrantAuthorizedInAuthHook({
        principal,
        workspaceId,
        projectId,
        resolveStore,
        operationId: "segmentation.overlay",
        operationKind: "observe",
      })
    },
    async execute(input, ctx) {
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

      assertScaleBudget(input.scaleFactor, maxScaleFactor)
      const projectId = ctx.projectId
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

      let selectedSegments = [...loadedSeg.segments]
      if (input.segmentIds && input.segmentIds.length > 0) {
        const byId = new Map(selectedSegments.map((s) => [s.segmentId, s]))
        const filtered: LoadedSegmentForObs[] = []
        for (const reqId of input.segmentIds) {
          const found = byId.get(reqId)
          if (!found) {
            throw new CoreStoreError(
              "RESOURCE_NOT_FOUND",
              `Segment "${reqId}" does not exist in segmentation ${input.segmentation.id}@${input.segmentation.revision}.`,
              {
                details: {
                  artifactId: input.segmentation.id,
                  revision: input.segmentation.revision,
                  segmentId: reqId,
                },
              },
            )
          }
          filtered.push(found)
        }
        selectedSegments = filtered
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
              flipHorizontal: input.flipHorizontal,
              flipVertical: input.flipVertical,
              scaleFactor: input.scaleFactor,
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
        return SegmentationOverlayOutputSchema.parse({
          ...commitRenderedSliceObservation({
            store: ctx.store,
            workspaceId: ctx.workspaceId,
            projectId,
            volume: input.volume,
            tmpDir,
            render: r,
          }),
          segmentation: input.segmentation,
          visibleSegments: r.visibleSegments,
          hitCountsOnSlice: r.hitCountsOnSlice,
          overlapPixelCount: r.overlapPixelCount,
        })
      })
    },
  })

  // 5. viewer.snapshot (sync read, explicitly reports UI_SESSION_UNAVAILABLE when no live UI session exists)
  registry.register<ViewerSnapshotInput, ViewerSnapshotOutput>({
    id: "viewer.snapshot",
    version: "1.0.0",
    description:
      "Captures a live browser viewport snapshot with its current rendering state and LPS mapping; returns UI_SESSION_UNAVAILABLE when no live browser UI session is attached without disrupting headless observations.",
    inputSchema: ViewerSnapshotInputSchema,
    outputSchema: ViewerSnapshotOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "viewer.snapshot" requires a projectId.',
        )
      }
      const hasLive =
        options?.hasLiveUiSession?.({
          workspaceId: ctx.workspaceId,
          projectId: ctx.projectId,
          viewportId: input.viewportId,
          sessionId: input.sessionId,
        }) ?? false

      if (!hasLive) {
        throw new CoreStoreError(
          "UI_SESSION_UNAVAILABLE",
          "No live browser UI session is currently attached to capture a viewport snapshot. Headless observations (image.slice, image.crop, image.sample, segmentation.overlay) remain available.",
          {
            retryable: true,
            details: {
              reason: "NO_LIVE_UI_SESSION",
              workspaceId: ctx.workspaceId,
              projectId: ctx.projectId,
              ...(input.viewportId ? { viewportId: input.viewportId } : {}),
              ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            },
            suggestions: [
              "Use headless observation operations (image.slice, image.crop, image.sample, segmentation.overlay) which require zero browser process.",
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
            projectId: ctx.projectId,
          },
        },
      )
    },
  })

  return registry
}
