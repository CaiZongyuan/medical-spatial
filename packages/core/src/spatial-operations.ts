import { existsSync } from "node:fs"
import { resolve } from "node:path"
import {
  type ApiError,
  type ArtifactRef,
  MeasurementPayloadSchema,
  type RegularGrid,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  type SegmentationSegmentRecord,
  type SpatialVolumeInput,
  SpatialVolumeInputSchema,
  type SpatialVolumeOutput,
  SpatialVolumeOutputSchema,
  type WorkerProgressMessage,
  type WorkerResourceLimits,
  type WorkerSpatialVolumeData,
  type WorkerSpatialVolumeSegmentInput,
} from "@medical-spatial/contracts"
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
import type { StoreFaultHooks, WorkspaceStore } from "./store.js"

const AFFINE_SINGULARITY_EPSILON = 1e-12
const AFFINE_BOTTOM_ROW_EPSILON = 1e-12

export interface SpatialVolumeWorkerRequest {
  readonly sourceSegmentation: ArtifactRef
  readonly grid: RegularGrid
  readonly segmentationType: string
  readonly segments: readonly WorkerSpatialVolumeSegmentInput[]
  readonly outputDir: string
  readonly allowedRoot?: string
  readonly allowedInputRoot?: string
  readonly allowedOutputRoot?: string
  readonly limits?: WorkerResourceLimits
}

export type SpatialVolumeWorkerResult =
  | { readonly ok: true; readonly result: WorkerSpatialVolumeData }
  | { readonly ok: false; readonly error: ApiError }

export interface SpatialVolumeWorkerAdapter {
  executeSpatialVolume(
    request: SpatialVolumeWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SpatialVolumeWorkerResult>
}

export interface SpatialComputeOperationsOptions {
  readonly spatialVolumeWorkerAdapter?: SpatialVolumeWorkerAdapter
  readonly getFaultHooks?: () => StoreFaultHooks | undefined
  readonly resourceBudget?: Partial<CoreResourceBudget>
}

export function estimateSpatialVolumeBytes(
  segments: readonly SegmentationSegmentRecord[],
): {
  readonly estimatedTotalBytes: number
  readonly maxPerSegmentBytes: number
} {
  let maxPerSegmentBytes = 0
  let totalBytes = 0
  for (const seg of segments) {
    let segMaxChunk = 0
    for (const ch of seg.checkpointIndex.chunks) {
      const working = ch.compressedByteLength + ch.uncompressedByteLength * 2
      if (working > segMaxChunk) {
        segMaxChunk = working
      }
    }
    const perSeg = Math.max(4096, segMaxChunk)
    if (perSeg > maxPerSegmentBytes) {
      maxPerSegmentBytes = perSeg
    }
    totalBytes += perSeg
  }
  return {
    estimatedTotalBytes: Math.max(4096, totalBytes),
    maxPerSegmentBytes: Math.max(4096, maxPerSegmentBytes),
  }
}

function det3x3(m: readonly number[]): number {
  if (m.length !== 16) return Number.NaN
  return (
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[1] * (m[4] * m[10] - m[6] * m[8]) +
    m[2] * (m[4] * m[9] - m[5] * m[8])
  )
}

export function inspectRawSegmentationPayloadGuards(
  store: WorkspaceStore,
  projectId: string,
  segRef: { readonly id: string; readonly revision: number },
  operationLabel = "spatial.volume",
): void {
  const rev = store.getRevision(segRef)
  if (!rev) {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Segmentation revision ${segRef.id}@${segRef.revision} does not exist.`,
      {
        details: {
          artifactId: segRef.id,
          revision: segRef.revision,
        },
      },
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

  const rawPayload = rev.payload as Record<string, unknown>

  // 1. Guard fractional / non-binary segmentation types explicitly with UNSUPPORTED_FORMAT
  const sourceSeg = rawPayload.sourceSeg as Record<string, unknown> | undefined
  const rawSegType =
    typeof sourceSeg?.segmentationType === "string"
      ? sourceSeg.segmentationType
      : typeof rawPayload.segmentationType === "string"
        ? rawPayload.segmentationType
        : undefined
  if (rawSegType !== undefined && rawSegType !== "BINARY") {
    throw new CoreStoreError(
      "UNSUPPORTED_FORMAT",
      `Segmentation ${segRef.id}@${segRef.revision} has unsupported segmentationType "${rawSegType}"; ${operationLabel} only supports BINARY masks.`,
      {
        details: {
          reason: "UNSUPPORTED_SEGMENTATION_TYPE",
          artifactId: segRef.id,
          revision: segRef.revision,
          segmentationType: rawSegType,
        },
        suggestions: [
          "Explicitly threshold or convert fractional/non-binary masks into a BINARY segmentation before measuring volume.",
        ],
      },
    )
  }

  // 2. Guard non-regular / unstandardized / singular / non-patient grids explicitly with SPATIAL_MISMATCH
  const rawGrid = (rawPayload.regularGrid ??
    rawPayload.referenceGrid ??
    rawPayload.grid) as Record<string, unknown> | undefined
  if (!rawGrid || typeof rawGrid !== "object") {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Segmentation ${segRef.id}@${segRef.revision} does not declare a standardized regular grid.`,
      {
        details: {
          reason: "NON_REGULAR_GRID",
          artifactId: segRef.id,
          revision: segRef.revision,
        },
      },
    )
  }
  if (
    (rawGrid.gridKind !== undefined && rawGrid.gridKind !== "regular") ||
    rawGrid.isRegular === false ||
    rawGrid.irregularSlices === true
  ) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Segmentation ${segRef.id}@${segRef.revision} uses a non-regular grid; standardize onto a regular grid before measuring volume.`,
      {
        details: {
          reason: "NON_REGULAR_GRID",
          artifactId: segRef.id,
          revision: segRef.revision,
        },
      },
    )
  }
  if (rawGrid.standardized === false) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Segmentation ${segRef.id}@${segRef.revision} uses an unstandardized grid; standardize before measuring volume.`,
      {
        details: {
          reason: "UNSTANDARDIZED_GRID",
          artifactId: segRef.id,
          revision: segRef.revision,
        },
      },
    )
  }

  const rawSpatial = rawGrid.spatial as Record<string, unknown> | undefined
  if (
    !rawSpatial ||
    rawSpatial.kind !== "patient" ||
    rawSpatial.coordinateSystem !== "LPS" ||
    rawSpatial.unit !== "mm"
  ) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Segmentation ${segRef.id}@${segRef.revision} must use a patient LPS mm spatial reference for physical volume measurement.`,
      {
        details: {
          reason: "NON_PATIENT_SPATIAL_REFERENCE",
          artifactId: segRef.id,
          revision: segRef.revision,
        },
      },
    )
  }

  const rawAffine = rawGrid.voxelToWorld
  if (
    !Array.isArray(rawAffine) ||
    rawAffine.length !== 16 ||
    !rawAffine.every((v) => typeof v === "number" && Number.isFinite(v))
  ) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Segmentation ${segRef.id}@${segRef.revision} has an invalid or non-finite 4x4 voxelToWorld affine.`,
      {
        details: {
          reason: "INVALID_AFFINE",
          artifactId: segRef.id,
          revision: segRef.revision,
        },
      },
    )
  }
  const affine = rawAffine as number[]
  if (
    Math.abs(affine[12]) > AFFINE_BOTTOM_ROW_EPSILON ||
    Math.abs(affine[13]) > AFFINE_BOTTOM_ROW_EPSILON ||
    Math.abs(affine[14]) > AFFINE_BOTTOM_ROW_EPSILON ||
    Math.abs(affine[15] - 1) > AFFINE_BOTTOM_ROW_EPSILON
  ) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Segmentation ${segRef.id}@${segRef.revision} has a non-affine voxelToWorld bottom row (expected [0, 0, 0, 1]).`,
      {
        details: {
          reason: "NON_AFFINE_GRID",
          artifactId: segRef.id,
          revision: segRef.revision,
        },
      },
    )
  }
  const det = det3x3(affine)
  if (!Number.isFinite(det) || Math.abs(det) <= AFFINE_SINGULARITY_EPSILON) {
    throw new CoreStoreError(
      "SPATIAL_MISMATCH",
      `Segmentation ${segRef.id}@${segRef.revision} has a singular voxelToWorld affine (|det| <= 1e-12).`,
      {
        details: {
          reason: "SINGULAR_AFFINE",
          artifactId: segRef.id,
          revision: segRef.revision,
        },
      },
    )
  }
}

function selectSegmentsForVolume(
  segPayload: NormalizedSegmentationPayload,
  input: SpatialVolumeInput,
): SegmentationSegmentRecord[] {
  const requestedIds =
    input.segmentIds !== undefined
      ? input.segmentIds
      : input.segmentId !== undefined
        ? [input.segmentId]
        : null

  if (!requestedIds) {
    return [...segPayload.segments].sort(
      (a, b) => a.segmentNumber - b.segmentNumber,
    )
  }

  const byId = new Map<string, SegmentationSegmentRecord>()
  for (const seg of segPayload.segments) {
    byId.set(seg.segmentId, seg)
  }

  const selected: SegmentationSegmentRecord[] = []
  for (const segId of requestedIds) {
    const match = byId.get(segId)
    if (!match) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Segment "${segId}" does not exist in segmentation ${input.segmentation.id}@${input.segmentation.revision}.`,
        {
          details: {
            reason: "SEGMENT_NOT_FOUND",
            artifactId: input.segmentation.id,
            revision: input.segmentation.revision,
            segmentId: segId,
            availableSegmentIds: segPayload.segments.map((s) => s.segmentId),
          },
          suggestions: [
            "Inspect the segmentation via segmentation.inspect to list valid segmentIds.",
          ],
        },
      )
    }
    selected.push(match)
  }

  return selected
}

export function registerBuiltinSpatialComputeOperations(
  registry: OperationRegistry,
  options?: SpatialComputeOperationsOptions,
): OperationRegistry {
  registry.register<SpatialVolumeInput, SpatialVolumeOutput>({
    id: "spatial.volume",
    version: "1.0.0",
    description:
      "Asynchronously computes deterministic physical volumes (voxelCount, det, mm^3, mL) for pinned BINARY segmentation object(s) over read-only D05 checkpoints, publishing an immutable measurement artifact and receipt.",
    inputSchema: SpatialVolumeInputSchema,
    outputSchema: SpatialVolumeOutputSchema,
    mode: "job",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => input.measurementArtifactId,
    assertAuthorized: ({ workspaceId, projectId, rawInput, resolveStore }) => {
      // D03 Step 1: enforce cross-project artifact ownership BEFORE idempotency replay or conflict!
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as {
        segmentation?: unknown
        measurementArtifactId?: unknown
      }

      if (body.segmentation !== null && typeof body.segmentation === "object") {
        const segObj = body.segmentation as { id?: unknown; revision?: unknown }
        if (typeof segObj.id === "string" && segObj.id.trim().length > 0) {
          const segId = segObj.id.trim()
          if (
            typeof segObj.revision === "number" &&
            Number.isInteger(segObj.revision) &&
            segObj.revision >= 1
          ) {
            const rev = store.getRevision({ id: segId, revision: segObj.revision })
            if (rev && rev.projectId !== projectId) {
              throw new CoreStoreError(
                "PERMISSION_DENIED",
                `Segmentation ${segId}@${segObj.revision} does not belong to project "${projectId}".`,
                {
                  details: {
                    projectId,
                    artifactId: segId,
                    revision: segObj.revision,
                  },
                },
              )
            }
          }
          const segArtifact = store.getArtifact(segId)
          if (segArtifact && segArtifact.projectId !== projectId) {
            throw new CoreStoreError(
              "PERMISSION_DENIED",
              `Segmentation "${segId}" does not belong to project "${projectId}".`,
              {
                details: {
                  projectId,
                  artifactId: segId,
                },
              },
            )
          }
        }
      }

      if (
        typeof body.measurementArtifactId === "string" &&
        body.measurementArtifactId.trim().length > 0
      ) {
        const measId = body.measurementArtifactId.trim()
        const measArtifact = store.getArtifact(measId)
        if (measArtifact && measArtifact.projectId !== projectId) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Measurement artifact "${measId}" does not belong to project "${projectId}".`,
            {
              details: {
                projectId,
                artifactId: measId,
              },
            },
          )
        }
      }
    },
    validateBeforeEnqueue: (input, ctx) => {
      inspectRawSegmentationPayloadGuards(
        ctx.store,
        ctx.projectId,
        input.segmentation,
      )
      const { segPayload } = loadPinnedSegmentationForProject(
        ctx.store,
        ctx.projectId,
        input.segmentation,
      )
      selectSegmentsForVolume(segPayload, input)
    },
    async execute(input, ctx) {
      if (!options?.spatialVolumeWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker adapter is not configured for spatial.volume.",
          { retryable: true },
        )
      }
      if (!ctx.stagingDir || !ctx.projectId) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Missing job staging directory or projectId for spatial.volume.",
        )
      }

      const projectId = ctx.projectId
      inspectRawSegmentationPayloadGuards(
        ctx.store,
        projectId,
        input.segmentation,
      )
      const { revision: segRevision, segPayload } =
        loadPinnedSegmentationForProject(
          ctx.store,
          projectId,
          input.segmentation,
        )

      const selectedSegments = selectSegmentsForVolume(segPayload, input)

      // Pre-allocation resource budget guard (shrink batch size if needed, or fail BEFORE allocating!)
      const resolvedBudget = resolveCoreResourceBudget(options?.resourceBudget)
      const volumeEst = estimateSpatialVolumeBytes(selectedSegments)
      const budgetPlan = evaluateHeavyMemoryBudget({
        estimatedBytes: volumeEst.estimatedTotalBytes,
        budget: resolvedBudget,
        requestedBatchSize: selectedSegments.length,
        perItemBytes: volumeEst.maxPerSegmentBytes,
        contextLabel: `spatial.volume (${selectedSegments.length} segment(s))`,
        details: {
          segmentCount: selectedSegments.length,
        },
        suggestions: [
          "Narrow segmentIds to a smaller subset of segments.",
          "Increase worker memory budget (maxWorkerBytes) or reduce reservedInteractiveBytes.",
        ],
      })

      const pinnedAssetIds: string[] = []
      const workerSegments: WorkerSpatialVolumeSegmentInput[] =
        selectedSegments.map((seg) => {
          let checkpointPayloadPath: string | null = null
          if (!seg.checkpointIndex.empty) {
            const ckptAsset =
              seg.checkpointAsset ??
              (seg.checkpointAssetId
                ? ctx.store.getAssetMetadata(seg.checkpointAssetId)
                : null)
            if (!ckptAsset) {
              throw new CoreStoreError(
                "CORRUPT_ASSET",
                `Non-empty segment "${seg.segmentId}" in ${input.segmentation.id}@${input.segmentation.revision} is missing its checkpoint asset.`,
                {
                  details: {
                    artifactId: input.segmentation.id,
                    revision: input.segmentation.revision,
                    segmentId: seg.segmentId,
                  },
                },
              )
            }
            const diskPath = assetDiskPath(
              ctx.store.paths.rootDir,
              ckptAsset.sha256,
            )
            if (!existsSync(diskPath)) {
              throw new CoreStoreError(
                "CORRUPT_ASSET",
                `Checkpoint asset "${ckptAsset.assetId}" for segment "${seg.segmentId}" is missing from immutable storage.`,
                {
                  details: {
                    artifactId: input.segmentation.id,
                    revision: input.segmentation.revision,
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
            maskRepresentation: "d05-binary-checkpoint",
            checkpointAssetId: seg.checkpointAssetId,
            checkpointPayloadPath,
            checkpointManifest: seg.checkpointIndex,
            sourceLogicalMaskSha256: seg.logicalMaskSha256,
          }
        })

      if (ctx.jobId && pinnedAssetIds.length > 0) {
        ctx.store.pinJobAssets(ctx.jobId, pinnedAssetIds)
      }

      const workerResult =
        await options.spatialVolumeWorkerAdapter.executeSpatialVolume(
          {
            sourceSegmentation: input.segmentation,
            grid: segPayload.regularGrid,
            segmentationType: segPayload.sourceSeg?.segmentationType ?? "BINARY",
            segments: workerSegments,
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
      const displayName =
        input.name?.trim() ||
        `Volume Measurement (${input.segmentation.id}@${input.segmentation.revision})`

      return {
        kind: "staged-artifacts",
        files: [
          {
            key: "measurement-report",
            sourcePath: resolve(ctx.stagingDir, computed.stagedResultFileName),
            expectedSha256: computed.stagedResultSha256,
            expectedByteLength: computed.stagedResultByteLength,
            mediaType: "application/json",
            role: "measurement-report",
            moveSource: true,
          },
        ],
        primaryArtifactKey: "measurement",
        expectedRevisionArtifactKey: "measurement",
        faults: options.getFaultHooks?.(),
        artifacts: [
          {
            key: "measurement",
            artifactId: input.measurementArtifactId,
            kind: "measurement",
            name: displayName,
            spatial: segPayload.regularGrid.spatial,
            externalSources: [input.segmentation],
            assetKeys: ["measurement-report"],
            buildPayload: () =>
              MeasurementPayloadSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                kind: "measurement",
                measurementKind: "spatial.volume",
                sourceSegmentation: input.segmentation,
                sourceSegmentationContentSha256: segRevision.contentSha256,
                sourceSegmentationLogicalDigestSha256:
                  segPayload.segmentationLogicalDigestSha256,
                grid: segPayload.regularGrid,
                algorithmId: computed.algorithmId,
                algorithmVersion: computed.algorithmVersion,
                definition: computed.definition,
                toleranceMm3: computed.toleranceMm3,
                overlapPolicy: computed.overlapPolicy,
                affineDeterminant: computed.affineDeterminant,
                voxelVolumeMm3: computed.voxelVolumeMm3,
                segments: computed.segments,
                totalMeasuredSegments: computed.totalMeasuredSegments,
                computedAt: computed.computedAt,
              }),
          },
        ],
        buildOutput: ({ refsByKey, assetsByKey }) =>
          SpatialVolumeOutputSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            workspaceId: ctx.workspaceId,
            projectId,
            measurement: refsByKey.measurement,
            measurementAsset: assetsByKey["measurement-report"],
            sourceSegmentation: input.segmentation,
            sourceSegmentationContentSha256: segRevision.contentSha256,
            sourceSegmentationLogicalDigestSha256:
              segPayload.segmentationLogicalDigestSha256,
            grid: segPayload.regularGrid,
            algorithmId: computed.algorithmId,
            algorithmVersion: computed.algorithmVersion,
            definition: computed.definition,
            toleranceMm3: computed.toleranceMm3,
            overlapPolicy: computed.overlapPolicy,
            affineDeterminant: computed.affineDeterminant,
            voxelVolumeMm3: computed.voxelVolumeMm3,
            segments: computed.segments,
            totalMeasuredSegments: computed.totalMeasuredSegments,
            computedAt: computed.computedAt,
          }),
      }
    },
  })

  return registry
}
