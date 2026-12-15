import { existsSync } from "node:fs"
import { resolve } from "node:path"
import {
  type ApiError,
  type ArtifactRef,
  type MaskCheckpointManifest,
  type MeshPayload,
  MeshPayloadSchema,
  type MeshRole,
  type RegularGrid,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SPATIAL_RECONSTRUCT_ALGORITHM_ID,
  SPATIAL_RECONSTRUCT_ALGORITHM_VERSION,
  SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
  SPATIAL_RECONSTRUCT_ISOVALUE,
  SURFACE_BINARY_MEDIA_TYPE,
  SURFACE_VTP_MEDIA_TYPE,
  type SegmentationSegmentRecord,
  type SpatialInspectMeshInput,
  SpatialInspectMeshInputSchema,
  type SpatialInspectMeshOutput,
  SpatialInspectMeshOutputSchema,
  type SpatialReconstructInput,
  SpatialReconstructInputSchema,
  type SpatialReconstructOutput,
  SpatialReconstructOutputSchema,
  type WorkerProgressMessage,
  type WorkerResourceLimits,
  type WorkerSpatialReconstructData,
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
  StoreFaultHooks,
  WorkspaceStore,
} from "./store.js"

export interface SpatialReconstructWorkerRequest {
  readonly sourceSegmentation: ArtifactRef
  readonly grid: RegularGrid
  readonly segmentationType: string
  readonly segmentId: string
  readonly segmentNumber: number
  readonly label: string
  readonly maskRepresentation?: string
  readonly checkpointAssetId: string | null
  readonly checkpointPayloadPath: string | null
  readonly checkpointManifest: MaskCheckpointManifest
  readonly sourceLogicalMaskSha256: string
  readonly meshRole: MeshRole
  readonly smoothingIterations: number
  readonly smoothingPassBand: number
  readonly decimationTargetReduction: number
  readonly includeVtp: boolean
  readonly includeBrowserBinary: boolean
  readonly outputDir: string
  readonly allowedRoot?: string
  readonly allowedInputRoot?: string
  readonly allowedOutputRoot?: string
  readonly limits?: WorkerResourceLimits
}

export type SpatialReconstructWorkerResult =
  | { readonly ok: true; readonly result: WorkerSpatialReconstructData }
  | { readonly ok: false; readonly error: ApiError }

export interface SpatialReconstructWorkerAdapter {
  executeSpatialReconstruct(
    request: SpatialReconstructWorkerRequest,
    options?: {
      onProgress?: (progress: WorkerProgressMessage) => void
      signal?: AbortSignal
    },
  ): Promise<SpatialReconstructWorkerResult>
}

export interface SurfaceOperationsOptions {
  readonly spatialReconstructWorkerAdapter?: SpatialReconstructWorkerAdapter
  readonly getFaultHooks?: () => StoreFaultHooks | undefined
  readonly resourceBudget?: Partial<CoreResourceBudget>
}

export function estimateSurfaceReconstructBytes(
  manifest: MaskCheckpointManifest,
  meshRole: MeshRole,
  decimationTargetReduction: number,
): { readonly estimatedBytes: number; readonly boundingBoxDimensionsXYZ: [number, number, number] } {
  if (manifest.empty || !manifest.bboxXYZ) {
    return { estimatedBytes: 65_536, boundingBoxDimensionsXYZ: [0, 0, 0] }
  }
  const [x0, x1, y0, y1, z0, z1] = manifest.bboxXYZ
  const lx = Math.max(0, x1 - x0)
  const ly = Math.max(0, y1 - y0)
  const lz = Math.max(0, z1 - z0)
  if (lx <= 0 || ly <= 0 || lz <= 0) {
    return { estimatedBytes: 65_536, boundingBoxDimensionsXYZ: [0, 0, 0] }
  }
  const paddedVoxels = (lx + 2) * (ly + 2) * (lz + 2)
  const multiplier =
    meshRole === "preview" || decimationTargetReduction >= 0.3 ? 6 : 8
  let maxChunkBytes = 0
  for (const ch of manifest.chunks) {
    if (ch.uncompressedByteLength > maxChunkBytes) {
      maxChunkBytes = ch.uncompressedByteLength
    }
  }
  return {
    estimatedBytes: Math.max(65_536, paddedVoxels * multiplier + maxChunkBytes * 2),
    boundingBoxDimensionsXYZ: [lx, ly, lz],
  }
}

export function computeMeshCacheKeySha256(params: {
  readonly sourceSegmentation: ArtifactRef
  readonly segmentId: string
  readonly sourceLogicalMaskSha256: string
  readonly meshRole: MeshRole
  readonly smoothingIterations: number
  readonly smoothingPassBand: number
  readonly decimationTargetReduction: number
  readonly includeVtp: boolean
  readonly includeBrowserBinary: boolean
}): string {
  return sha256CanonicalJson({
    cacheKeyVersion: 1,
    sourceSegmentation: {
      id: params.sourceSegmentation.id,
      revision: params.sourceSegmentation.revision,
    },
    segmentId: params.segmentId,
    sourceLogicalMaskSha256: params.sourceLogicalMaskSha256,
    meshRole: params.meshRole,
    algorithmId: SPATIAL_RECONSTRUCT_ALGORITHM_ID,
    algorithmVersion: SPATIAL_RECONSTRUCT_ALGORITHM_VERSION,
    isovalue: SPATIAL_RECONSTRUCT_ISOVALUE,
    boundaryPadVoxels: SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
    parameters: {
      smoothingIterations: params.smoothingIterations,
      smoothingPassBand: Math.round(params.smoothingPassBand * 1e8) / 1e8,
      decimationTargetReduction:
        Math.round(params.decimationTargetReduction * 1e8) / 1e8,
    },
    includeVtp: params.includeVtp,
    includeBrowserBinary: params.includeBrowserBinary,
  })
}

function selectSegmentForReconstruct(
  segPayload: NormalizedSegmentationPayload,
  segRef: ArtifactRef,
  segmentId: string,
): SegmentationSegmentRecord {
  const match = segPayload.segments.find((s) => s.segmentId === segmentId)
  if (!match) {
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
  return match
}

function computeLiveSourceStatus(
  store: WorkspaceStore,
  sourceSegmentation: ArtifactRef,
): { readonly isHistorical: boolean; readonly latestSourceRevision: number } {
  const latestFromStore = store.getArtifactLatestRevision(sourceSegmentation.id)
  const latestSourceRevision = Math.max(
    sourceSegmentation.revision,
    latestFromStore,
  )
  return {
    isHistorical: latestSourceRevision > sourceSegmentation.revision,
    latestSourceRevision,
  }
}

function findVerifiedCachedMeshRevision(
  store: WorkspaceStore,
  projectId: string,
  cacheKeySha256: string,
  sourceSegmentation: ArtifactRef,
  segmentId: string,
  requestedMeshArtifactId?: string,
): {
  readonly ref: ArtifactRef
  readonly payload: MeshPayload
} | null {
  const meshArtifacts = store.listArtifacts({ projectId, kind: "mesh" })
  for (const artifact of meshArtifacts) {
    if (
      requestedMeshArtifactId !== undefined &&
      artifact.id !== requestedMeshArtifactId
    ) {
      continue
    }
    const revisions = store.listRevisions(artifact.id)
    for (let i = revisions.length - 1; i >= 0; i -= 1) {
      const rev = revisions[i]
      const parsed = MeshPayloadSchema.safeParse(rev.payload)
      if (!parsed.success) continue
      const payload = parsed.data
      if (
        payload.cacheKeySha256 !== cacheKeySha256 ||
        payload.sourceSegmentation.id !== sourceSegmentation.id ||
        payload.sourceSegmentation.revision !== sourceSegmentation.revision ||
        payload.segmentId !== segmentId
      ) {
        continue
      }

      // Independently verify every referenced CAS asset before accepting cache hit
      try {
        if (payload.vtpAssetRef) {
          const vtp = store.readAsset(payload.vtpAssetRef.assetId)
          if (vtp.asset.sha256 !== payload.vtpAssetRef.sha256) continue
        }
        if (payload.binaryGeometryAssetRef) {
          const bin = store.readAsset(payload.binaryGeometryAssetRef.assetId)
          if (bin.asset.sha256 !== payload.binaryGeometryAssetRef.sha256) {
            continue
          }
        }
      } catch {
        continue
      }

      return {
        ref: { id: rev.id, revision: rev.revision },
        payload,
      }
    }
  }
  return null
}

function assertWorkerReconstructOutputValid(
  computed: WorkerSpatialReconstructData,
  segment: SegmentationSegmentRecord,
  input: SpatialReconstructInput,
): void {
  if (computed.sourceLogicalMaskSha256 !== segment.logicalMaskSha256) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      "Worker surface output logicalMaskSha256 does not match pinned source segment.",
      {
        details: {
          reason: "SOURCE_DIGEST_MISMATCH",
          expectedLogicalMaskSha256: segment.logicalMaskSha256,
          actualLogicalMaskSha256: computed.sourceLogicalMaskSha256,
        },
      },
    )
  }
  if (computed.sourceMaskVoxelCount !== segment.voxelCount) {
    throw new CoreStoreError(
      "WORKER_FAILED",
      `Worker surface output sourceMaskVoxelCount (${computed.sourceMaskVoxelCount}) does not match pinned segment voxelCount (${segment.voxelCount}).`,
      {
        details: {
          reason: "SOURCE_MASK_VOXEL_MISMATCH",
          expectedVoxelCount: segment.voxelCount,
          actualVoxelCount: computed.sourceMaskVoxelCount,
        },
      },
    )
  }
  if (computed.degenerateTriangleCount > 0) {
    throw new CoreStoreError(
      "WORKER_FAILED",
      `Worker surface output still contains ${computed.degenerateTriangleCount} degenerate triangle(s).`,
      {
        details: {
          reason: "DEGENERATE_TRIANGLES_REMAINING",
          degenerateTriangleCount: computed.degenerateTriangleCount,
        },
      },
    )
  }
  if (computed.isEmpty) {
    if (
      computed.vertexCount !== 0 ||
      computed.triangleCount !== 0 ||
      computed.boundsLPS !== null
    ) {
      throw new CoreStoreError(
        "WORKER_FAILED",
        "Empty mesh output reported inconsistent non-empty geometry fields.",
        { details: { reason: "INVALID_EMPTY_MESH" } },
      )
    }
  } else {
    if (
      computed.vertexCount <= 0 ||
      computed.triangleCount <= 0 ||
      computed.boundsLPS === null
    ) {
      throw new CoreStoreError(
        "WORKER_FAILED",
        "Non-empty mask produced an invalid empty mesh; refusing to publish.",
        { details: { reason: "INVALID_OUTPUT_MESH" } },
      )
    }
  }
  if (
    input.includeVtp &&
    (!computed.stagedVtpFileName ||
      !computed.stagedVtpSha256 ||
      computed.stagedVtpByteLength === null)
  ) {
    throw new CoreStoreError(
      "WORKER_FAILED",
      "Worker did not stage the requested VTP surface asset.",
      { details: { reason: "MISSING_STAGED_VTP" } },
    )
  }
  if (
    input.includeBrowserBinary &&
    (!computed.stagedBinaryFileName ||
      !computed.stagedBinarySha256 ||
      computed.stagedBinaryByteLength === null)
  ) {
    throw new CoreStoreError(
      "WORKER_FAILED",
      "Worker did not stage the requested WebGL2 binary geometry asset.",
      { details: { reason: "MISSING_STAGED_BINARY" } },
    )
  }
}

function assertRawArtifactRefOwnedByProject(
  store: WorkspaceStore,
  projectId: string,
  rawRef: unknown,
  label: string,
): void {
  if (rawRef === null || typeof rawRef !== "object") {
    return
  }
  const refObj = rawRef as { id?: unknown; revision?: unknown }
  if (typeof refObj.id !== "string" || refObj.id.trim().length === 0) {
    return
  }
  const artifactId = refObj.id.trim()
  if (
    typeof refObj.revision === "number" &&
    Number.isInteger(refObj.revision) &&
    refObj.revision >= 1
  ) {
    const rev = store.getRevision({ id: artifactId, revision: refObj.revision })
    if (rev && rev.projectId !== projectId) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        `${label} ${artifactId}@${refObj.revision} does not belong to project "${projectId}".`,
        {
          details: {
            projectId,
            artifactId,
            revision: refObj.revision,
          },
        },
      )
    }
  }
  const art = store.getArtifact(artifactId)
  if (art && art.projectId !== projectId) {
    throw new CoreStoreError(
      "PERMISSION_DENIED",
      `${label} "${artifactId}" does not belong to project "${projectId}".`,
      {
        details: {
          projectId,
          artifactId,
        },
      },
    )
  }
}

function buildReconstructOutput(params: {
  readonly workspaceId: string
  readonly projectId: string
  readonly mesh: ArtifactRef
  readonly cacheHit: boolean
  readonly cachedFromMesh: ArtifactRef | null
  readonly isHistorical: boolean
  readonly latestSourceRevision: number
  readonly payload: MeshPayload
}): SpatialReconstructOutput {
  const { kind: _kind, ...meshFields } = params.payload
  return SpatialReconstructOutputSchema.parse({
    ...meshFields,
    schemaVersion: SCHEMA_VERSION,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    mesh: params.mesh,
    cacheHit: params.cacheHit,
    cachedFromMesh: params.cachedFromMesh,
    isHistorical: params.isHistorical,
    latestSourceRevision: params.latestSourceRevision,
  })
}

export function registerBuiltinSurfaceOperations(
  registry: OperationRegistry,
  options?: SurfaceOperationsOptions,
): OperationRegistry {
  registry.register<SpatialReconstructInput, SpatialReconstructOutput>({
    id: "spatial.reconstruct",
    version: "1.0.0",
    description:
      "Asynchronously reconstructs a patient-LPS 3D triangle surface from a pinned BINARY segmentation object via VTK Flying Edges 3D (0.5 isosurface, 1-voxel background padding), reusing verified identical cache entries and publishing immutable mesh artifacts strictly bound to the submitted revision.",
    inputSchema: SpatialReconstructInputSchema,
    outputSchema: SpatialReconstructOutputSchema,
    mode: "job",
    effect: "derive",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    ],
    idempotencyRequired: true,
    projectScoped: true,
    resolveTargetArtifactId: (input) => input.meshArtifactId,
    assertAuthorized: ({ workspaceId, projectId, rawInput, resolveStore }) => {
      // D03 Step 1: enforce cross-project ownership BEFORE idempotency replay or conflict!
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      const store = resolveStore(workspaceId)
      const body = rawInput as {
        segmentation?: unknown
        meshArtifactId?: unknown
      }

      assertRawArtifactRefOwnedByProject(
        store,
        projectId,
        body.segmentation,
        "Segmentation",
      )

      if (
        typeof body.meshArtifactId === "string" &&
        body.meshArtifactId.trim().length > 0
      ) {
        assertRawArtifactRefOwnedByProject(
          store,
          projectId,
          { id: body.meshArtifactId.trim() },
          "Mesh artifact",
        )
      }
    },
    validateBeforeEnqueue: (input, ctx) => {
      inspectRawSegmentationPayloadGuards(
        ctx.store,
        ctx.projectId,
        input.segmentation,
        "spatial.reconstruct",
      )
      const { segPayload } = loadPinnedSegmentationForProject(
        ctx.store,
        ctx.projectId,
        input.segmentation,
      )
      selectSegmentForReconstruct(segPayload, input.segmentation, input.segmentId)
    },
    async execute(input, ctx) {
      if (!ctx.stagingDir || !ctx.projectId || !ctx.jobId) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Missing job context (stagingDir, projectId, or jobId) for spatial.reconstruct.",
        )
      }

      const projectId = ctx.projectId
      const jobId = ctx.jobId

      // Strictly read the exact submission revision — NEVER rebind to latest segmentation revision!
      inspectRawSegmentationPayloadGuards(
        ctx.store,
        projectId,
        input.segmentation,
        "spatial.reconstruct",
      )
      const { revision: segRevision, segPayload } =
        loadPinnedSegmentationForProject(
          ctx.store,
          projectId,
          input.segmentation,
        )
      const segment = selectSegmentForReconstruct(
        segPayload,
        input.segmentation,
        input.segmentId,
      )

      const cacheKeySha256 = computeMeshCacheKeySha256({
        sourceSegmentation: input.segmentation,
        segmentId: segment.segmentId,
        sourceLogicalMaskSha256: segment.logicalMaskSha256,
        meshRole: input.meshRole,
        smoothingIterations: input.smoothingIterations,
        smoothingPassBand: input.smoothingPassBand,
        decimationTargetReduction: input.decimationTargetReduction,
        includeVtp: input.includeVtp,
        includeBrowserBinary: input.includeBrowserBinary,
      })

      // 1. Verified cache reuse for identical (project, sourceSegmentation@rev, segment, params)
      const cached = findVerifiedCachedMeshRevision(
        ctx.store,
        projectId,
        cacheKeySha256,
        input.segmentation,
        segment.segmentId,
        input.meshArtifactId,
      )
      if (cached) {
        ctx.reportProgress({
          percent: 100,
          phase: "cache-hit",
          message: `Reused verified cached mesh ${cached.ref.id}@${cached.ref.revision}.`,
        })
        const { isHistorical, latestSourceRevision } = computeLiveSourceStatus(
          ctx.store,
          cached.payload.sourceSegmentation,
        )
        return buildReconstructOutput({
          workspaceId: ctx.workspaceId,
          projectId,
          mesh: cached.ref,
          cacheHit: true,
          cachedFromMesh: cached.ref,
          isHistorical,
          latestSourceRevision,
          payload: cached.payload,
        })
      }

      // 2. Cache miss -> verify pre-allocation resource budget BEFORE dispatching background worker!
      const resolvedBudget = resolveCoreResourceBudget(options?.resourceBudget)
      const { estimatedBytes, boundingBoxDimensionsXYZ } =
        estimateSurfaceReconstructBytes(
          segment.checkpointIndex,
          input.meshRole,
          input.decimationTargetReduction,
        )
      evaluateHeavyMemoryBudget({
        estimatedBytes,
        budget: resolvedBudget,
        contextLabel: `spatial.reconstruct (${segment.segmentId})`,
        details: {
          segmentId: segment.segmentId,
          meshRole: input.meshRole,
          boundingBoxDimensionsXYZ,
        },
        suggestions: [
          'Use meshRole="preview" or increase decimationTargetReduction (e.g. 0.5) to reduce surface memory footprint.',
          "Restrict reconstruction to a smaller segment or ROI.",
          "Increase worker memory budget (maxWorkerBytes) if workstation RAM permits.",
        ],
      })

      if (!options?.spatialReconstructWorkerAdapter) {
        throw new CoreStoreError(
          "WORKER_UNAVAILABLE",
          "Spatial worker adapter is not configured for spatial.reconstruct.",
          { retryable: true },
        )
      }

      let checkpointPayloadPath: string | null = null
      if (!segment.checkpointIndex.empty) {
        const ckptAsset =
          segment.checkpointAsset ??
          (segment.checkpointAssetId
            ? ctx.store.getAssetMetadata(segment.checkpointAssetId)
            : null)
        if (!ckptAsset) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Non-empty segment "${segment.segmentId}" in ${input.segmentation.id}@${input.segmentation.revision} is missing its checkpoint asset.`,
            {
              details: {
                artifactId: input.segmentation.id,
                revision: input.segmentation.revision,
                segmentId: segment.segmentId,
              },
            },
          )
        }
        const diskPath = assetDiskPath(ctx.store.paths.rootDir, ckptAsset.sha256)
        if (!existsSync(diskPath)) {
          throw new CoreStoreError(
            "CORRUPT_ASSET",
            `Checkpoint asset "${ckptAsset.assetId}" for segment "${segment.segmentId}" is missing from immutable storage.`,
            {
              details: {
                artifactId: input.segmentation.id,
                revision: input.segmentation.revision,
                segmentId: segment.segmentId,
                assetId: ckptAsset.assetId,
              },
            },
          )
        }
        checkpointPayloadPath = diskPath
        ctx.store.pinJobAssets(jobId, [ckptAsset.assetId])
      }

      const workerResult =
        await options.spatialReconstructWorkerAdapter.executeSpatialReconstruct(
          {
            sourceSegmentation: input.segmentation,
            grid: segPayload.regularGrid,
            segmentationType: segPayload.sourceSeg?.segmentationType ?? "BINARY",
            segmentId: segment.segmentId,
            segmentNumber: segment.segmentNumber,
            label: segment.label,
            maskRepresentation: "d05-binary-checkpoint",
            checkpointAssetId: segment.checkpointAssetId,
            checkpointPayloadPath,
            checkpointManifest: segment.checkpointIndex,
            sourceLogicalMaskSha256: segment.logicalMaskSha256,
            meshRole: input.meshRole,
            smoothingIterations: input.smoothingIterations,
            smoothingPassBand: input.smoothingPassBand,
            decimationTargetReduction: input.decimationTargetReduction,
            includeVtp: input.includeVtp,
            includeBrowserBinary: input.includeBrowserBinary,
            outputDir: ctx.stagingDir,
            allowedInputRoot: ctx.store.paths.assetsRootDir,
            allowedOutputRoot: ctx.stagingDir,
            limits: {
              maxMemoryBytes: resolvedBudget.maxWorkerBytes,
              reservedInteractiveBytes: resolvedBudget.reservedInteractiveBytes,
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
      assertWorkerReconstructOutputValid(computed, segment, input)

      const stagedFiles: StagedCasFileInput[] = [
        {
          key: "surface-manifest",
          sourcePath: resolve(ctx.stagingDir, computed.stagedManifestFileName),
          expectedSha256: computed.stagedManifestSha256,
          expectedByteLength: computed.stagedManifestByteLength,
          mediaType: "application/json",
          role: "surface-manifest",
          moveSource: true,
        },
      ]
      const assetKeys: string[] = ["surface-manifest"]

      if (
        computed.stagedVtpFileName !== null &&
        computed.stagedVtpSha256 !== null &&
        computed.stagedVtpByteLength !== null
      ) {
        stagedFiles.push({
          key: "surface-vtp",
          sourcePath: resolve(ctx.stagingDir, computed.stagedVtpFileName),
          expectedSha256: computed.stagedVtpSha256,
          expectedByteLength: computed.stagedVtpByteLength,
          mediaType: SURFACE_VTP_MEDIA_TYPE,
          role: "surface-vtp",
          moveSource: true,
        })
        assetKeys.push("surface-vtp")
      }

      if (
        computed.stagedBinaryFileName !== null &&
        computed.stagedBinarySha256 !== null &&
        computed.stagedBinaryByteLength !== null
      ) {
        stagedFiles.push({
          key: "surface-binary",
          sourcePath: resolve(ctx.stagingDir, computed.stagedBinaryFileName),
          expectedSha256: computed.stagedBinarySha256,
          expectedByteLength: computed.stagedBinaryByteLength,
          mediaType: SURFACE_BINARY_MEDIA_TYPE,
          role: "surface-binary",
          moveSource: true,
        })
        assetKeys.push("surface-binary")
      }

      const roleTag = input.meshRole === "preview" ? "Preview" : "Formal"
      const displayName =
        input.name?.trim() ||
        `${roleTag} Surface — ${segment.label} (${input.segmentation.id}@${input.segmentation.revision})`

      let builtMeshPayload: MeshPayload | null = null

      return {
        kind: "staged-artifacts",
        files: stagedFiles,
        primaryArtifactKey: "mesh",
        expectedRevisionArtifactKey: "mesh",
        faults: options.getFaultHooks?.(),
        artifacts: [
          {
            key: "mesh",
            artifactId: input.meshArtifactId,
            kind: "mesh",
            name: displayName,
            spatial: segPayload.regularGrid.spatial,
            externalSources: [input.segmentation],
            assetKeys,
            buildPayload: ({ assetsByKey }) => {
              builtMeshPayload = MeshPayloadSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                kind: "mesh",
                meshRole: computed.meshRole,
                sourceSegmentation: input.segmentation,
                sourceSegmentationContentSha256: segRevision.contentSha256,
                sourceSegmentationLogicalDigestSha256:
                  segPayload.segmentationLogicalDigestSha256,
                sourceLogicalMaskSha256: computed.sourceLogicalMaskSha256,
                segmentId: computed.segmentId,
                segmentNumber: computed.segmentNumber,
                label: computed.label,
                frameId: computed.frameId,
                unit: computed.unit,
                coordinateSystem: computed.coordinateSystem,
                grid: segPayload.regularGrid,
                algorithmId: computed.algorithmId,
                algorithmVersion: computed.algorithmVersion,
                vtkVersion: computed.vtkVersion,
                isovalue: computed.isovalue,
                boundaryPadVoxels: computed.boundaryPadVoxels,
                parameters: computed.parameters,
                cacheKeySha256,
                isEmpty: computed.isEmpty,
                vertexCount: computed.vertexCount,
                triangleCount: computed.triangleCount,
                rawDegenerateTriangleCount: computed.rawDegenerateTriangleCount,
                degenerateTriangleCount: computed.degenerateTriangleCount,
                boundsLPS: computed.boundsLPS,
                cropGeometry: computed.cropGeometry,
                surfaceAreaMm2: computed.surfaceAreaMm2,
                meshEnclosedVolumeMm3: computed.meshEnclosedVolumeMm3,
                sourceMaskVoxelCount: computed.sourceMaskVoxelCount,
                sourceMaskVolumeMm3: computed.sourceMaskVolumeMm3,
                sourceMaskVolumeMl: computed.sourceMaskVolumeMl,
                volumeMeasurementNote: computed.volumeMeasurementNote,
                surfaceSha256: computed.surfaceSha256,
                vtpAssetRef: assetsByKey["surface-vtp"] ?? null,
                binaryGeometryAssetRef: assetsByKey["surface-binary"] ?? null,
                jobId,
                computedAt: computed.computedAt,
              })
              return builtMeshPayload
            },
          },
        ],
        buildOutput: ({ refsByKey, revisionsByKey }) => {
          // Evaluate live source staleness at publish time so late-arriving jobs are immediately flagged historical!
          const { isHistorical, latestSourceRevision } = computeLiveSourceStatus(
            ctx.store,
            input.segmentation,
          )
          const payload =
            builtMeshPayload ?? MeshPayloadSchema.parse(revisionsByKey.mesh.payload)
          return buildReconstructOutput({
            workspaceId: ctx.workspaceId,
            projectId,
            mesh: refsByKey.mesh,
            cacheHit: false,
            cachedFromMesh: null,
            isHistorical,
            latestSourceRevision,
            payload,
          })
        },
      }
    },
  })

  registry.register<SpatialInspectMeshInput, SpatialInspectMeshOutput>({
    id: "spatial.inspectMesh",
    version: "1.0.0",
    description:
      "Inspects a pinned mesh@rev artifact, returning full provenance, geometry bounds, asset references, and live isHistorical / latestSourceRevision status relative to its source segmentation.",
    inputSchema: SpatialInspectMeshInputSchema,
    outputSchema: SpatialInspectMeshOutputSchema,
    mode: "sync",
    effect: "read",
    permissions: [SERVICE_PERMISSIONS.ARTIFACT_READ],
    idempotencyRequired: false,
    projectScoped: true,
    assertAuthorized: ({ workspaceId, projectId, rawInput, resolveStore }) => {
      if (!projectId || rawInput === null || typeof rawInput !== "object") {
        return
      }
      assertRawArtifactRefOwnedByProject(
        resolveStore(workspaceId),
        projectId,
        (rawInput as { mesh?: unknown }).mesh,
        "Mesh",
      )
    },
    async execute(input, ctx) {
      if (!ctx.projectId) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          'Operation "spatial.inspectMesh" requires a projectId.',
          { details: { operationId: "spatial.inspectMesh", field: "projectId" } },
        )
      }

      const rev = ctx.store.getRevision(input.mesh)
      if (!rev) {
        throw new CoreStoreError(
          "RESOURCE_NOT_FOUND",
          `Mesh revision ${input.mesh.id}@${input.mesh.revision} does not exist.`,
          {
            details: {
              artifactId: input.mesh.id,
              revision: input.mesh.revision,
            },
          },
        )
      }
      if (rev.projectId !== ctx.projectId) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Mesh ${input.mesh.id}@${input.mesh.revision} does not belong to project "${ctx.projectId}".`,
          {
            details: {
              projectId: ctx.projectId,
              artifactId: input.mesh.id,
              revision: input.mesh.revision,
            },
          },
        )
      }
      if (rev.kind !== "mesh") {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Artifact ${input.mesh.id}@${input.mesh.revision} has kind "${rev.kind}", expected "mesh".`,
          {
            details: {
              artifactId: input.mesh.id,
              revision: input.mesh.revision,
              actualKind: rev.kind,
            },
          },
        )
      }

      const payload = MeshPayloadSchema.parse(rev.payload)
      const { isHistorical, latestSourceRevision } = computeLiveSourceStatus(
        ctx.store,
        payload.sourceSegmentation,
      )
      const { kind: _kind, ...meshFields } = payload

      return SpatialInspectMeshOutputSchema.parse({
        ...meshFields,
        schemaVersion: SCHEMA_VERSION,
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        mesh: { id: rev.id, revision: rev.revision },
        name: rev.name,
        contentSha256: rev.contentSha256,
        isHistorical,
        latestSourceRevision,
      })
    },
  })

  return registry
}
