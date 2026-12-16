import { existsSync, readFileSync } from "node:fs"
import {
  type AlgorithmReadRoiInputOutput,
  type AlgorithmSubmitResultOutput,
  type ArtifactRef,
  type AuthPrincipal,
  ALGORITHM_READ_ROI_OP_ID,
  ALGORITHM_SUBMIT_OP_ID,
  CtVolumePayloadSchema,
  type ErrorCode,
  type ExecAuthorizationCard,
  type MaskBboxXYZHalfOpen,
  NiftiVolumePayloadSchema,
  type PhysicalBoundsLPS,
  type RegularGrid,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  VolumePayloadSchema,
  type VoxelDtype,
} from "@medical-spatial/contracts"
import { voxelToWorldLPS, worldLPSToVoxel } from "@medical-spatial/spatial"
import { sha256Bytes, sha256CanonicalJson } from "./canonical.js"
import { CoreStoreError } from "./errors.js"
import type {
  CollectedResearchOutput,
  ExecDataStageBridge,
  StagedResearchInputs,
  StagedResearchSegmentInput,
  ValidatedResearchPublishResult,
} from "./exec-adapter.js"
import type { OperationRegistry } from "./operation-registry.js"
import { loadPinnedSegmentationForProject } from "./seg-operations.js"
import { getPrincipalAllowedSegments } from "./segment-scope.js"
import type { WorkspaceStore } from "./store.js"
import {
  createUploadSession,
  removeUploadSessionDir,
  stageUploadFileFromStream,
} from "./uploads.js"

function bytesPerVoxel(dtype: VoxelDtype): number {
  if (dtype === "float32") return 4
  if (dtype === "int16" || dtype === "uint16") return 2
  return 1
}

function bytesToReadableStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

function resolveRoiIjkFromBounds(params: {
  readonly grid: RegularGrid
  readonly roiBoundsIjk: MaskBboxXYZHalfOpen | null
  readonly roiBoundsLPS: PhysicalBoundsLPS | null
}): MaskBboxXYZHalfOpen {
  const [nx, ny, nz] = params.grid.dimensionsXYZ
  if (params.roiBoundsIjk) {
    return params.roiBoundsIjk
  }
  if (params.roiBoundsLPS) {
    const [minX, minY, minZ] = params.roiBoundsLPS.minLPS
    const [maxX, maxY, maxZ] = params.roiBoundsLPS.maxLPS
    const xs = [minX, maxX]
    const ys = [minY, maxY]
    const zs = [minZ, maxZ]
    let loX = Number.POSITIVE_INFINITY
    let hiX = Number.NEGATIVE_INFINITY
    let loY = Number.POSITIVE_INFINITY
    let hiY = Number.NEGATIVE_INFINITY
    let loZ = Number.POSITIVE_INFINITY
    let hiZ = Number.NEGATIVE_INFINITY
    for (const x of xs) {
      for (const y of ys) {
        for (const z of zs) {
          const [vx, vy, vz] = worldLPSToVoxel(params.grid, [x, y, z])
          loX = Math.min(loX, vx)
          hiX = Math.max(hiX, vx)
          loY = Math.min(loY, vy)
          hiY = Math.max(hiY, vy)
          loZ = Math.min(loZ, vz)
          hiZ = Math.max(hiZ, vz)
        }
      }
    }
    const x0 = Math.max(0, Math.min(nx - 1, Math.floor(loX)))
    const x1 = Math.max(x0 + 1, Math.min(nx, Math.ceil(hiX) + 1))
    const y0 = Math.max(0, Math.min(ny - 1, Math.floor(loY)))
    const y1 = Math.max(y0 + 1, Math.min(ny, Math.ceil(hiY) + 1))
    const z0 = Math.max(0, Math.min(nz - 1, Math.floor(loZ)))
    const z1 = Math.max(z0 + 1, Math.min(nz, Math.ceil(hiZ) + 1))
    return [x0, x1, y0, y1, z0, z1]
  }
  return [0, nx, 0, ny, 0, nz]
}

function buildShiftedRoiGrid(
  sourceGrid: RegularGrid,
  roiIjk: MaskBboxXYZHalfOpen,
): RegularGrid {
  const [x0, x1, y0, y1, z0, z1] = roiIjk
  const m = sourceGrid.voxelToWorld
  const shiftedOrigin = voxelToWorldLPS(sourceGrid, [x0, y0, z0])
  const shiftedVoxelToWorld: RegularGrid["voxelToWorld"] = [
    m[0],
    m[1],
    m[2],
    shiftedOrigin[0],
    m[4],
    m[5],
    m[6],
    shiftedOrigin[1],
    m[8],
    m[9],
    m[10],
    shiftedOrigin[2],
    0,
    0,
    0,
    1,
  ]
  return {
    ...sourceGrid,
    dimensionsXYZ: [x1 - x0, y1 - y0, z1 - z0],
    voxelToWorld: shiftedVoxelToWorld,
  }
}

function extractRawVolumeSubboxFallback(params: {
  readonly store: WorkspaceStore
  readonly volumeRef: ArtifactRef
  readonly roiBoundsIjk: MaskBboxXYZHalfOpen | null
  readonly roiBoundsLPS: PhysicalBoundsLPS | null
}): {
  readonly sourceVolumeDigestSha256: string
  readonly sourceVolumeContentSha256: string
  readonly sourceGrid: RegularGrid
  readonly intensityUnit: string
  readonly volumeDtype: VoxelDtype
  readonly rescaleSlope?: number
  readonly rescaleIntercept?: number
  readonly roiIjk: MaskBboxXYZHalfOpen
  readonly roiGrid: RegularGrid
  readonly volumeRoiBytes: Uint8Array
  readonly volumeRoiSha256: string
} {
  const rev = params.store.getRevision(params.volumeRef)
  if (!rev || rev.kind !== "volume") {
    throw new CoreStoreError(
      "RESOURCE_NOT_FOUND",
      `Volume revision ${params.volumeRef.id}@${params.volumeRef.revision} not found.`,
    )
  }

  let grid: RegularGrid
  let assetId: string | undefined
  let volumeDigest: string | undefined
  let intensityUnit = "HU"
  let rescaleSlope: number | undefined
  let rescaleIntercept: number | undefined

  const ctParsed = CtVolumePayloadSchema.safeParse(rev.payload)
  if (ctParsed.success) {
    grid = ctParsed.data.regularGrid
    assetId = ctParsed.data.computeAssetId
    volumeDigest = ctParsed.data.ctRawBinarySha256
    intensityUnit = ctParsed.data.intensityUnit
    rescaleSlope = ctParsed.data.rescaleSlope
    rescaleIntercept = ctParsed.data.rescaleIntercept
  } else {
    const niftiParsed = NiftiVolumePayloadSchema.safeParse(rev.payload)
    if (niftiParsed.success) {
      grid = niftiParsed.data.regularGrid
      assetId = niftiParsed.data.computeAssetId
      volumeDigest = niftiParsed.data.rawBinarySha256
      intensityUnit = niftiParsed.data.intensityUnit ?? "arbitrary"
      rescaleSlope = niftiParsed.data.rescaleSlope
      rescaleIntercept = niftiParsed.data.rescaleIntercept
    } else {
      const volParsed = VolumePayloadSchema.parse(rev.payload)
      grid = volParsed.grid
      const binding =
        rev.assetBindings.find((b) => b.role === "volume-data") ??
        rev.assetBindings[0]
      assetId = binding?.asset.assetId ?? rev.assets[0]?.assetId
      intensityUnit = volParsed.intensityUnit ?? "arbitrary"
      rescaleSlope = volParsed.rescaleSlope
      rescaleIntercept = volParsed.rescaleIntercept
    }
  }

  if (!assetId) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume ${params.volumeRef.id}@${params.volumeRef.revision} has no binary asset.`,
    )
  }
  const disk = params.store.getAssetDiskPath(assetId)
  if (!disk || !existsSync(disk.diskPath)) {
    throw new CoreStoreError(
      "CORRUPT_ASSET",
      `Volume binary asset "${assetId}" is missing.`,
    )
  }

  const roiIjk = resolveRoiIjkFromBounds({
    grid,
    roiBoundsIjk: params.roiBoundsIjk,
    roiBoundsLPS: params.roiBoundsLPS,
  })
  const [nx, ny, nz] = grid.dimensionsXYZ
  const [x0, x1, y0, y1, z0, z1] = roiIjk
  if (x1 > nx || y1 > ny || z1 > nz) {
    throw new CoreStoreError(
      "INVALID_ARGUMENT",
      `Authorized ROI [${roiIjk.join(", ")}] exceeds volume grid [${nx}, ${ny}, ${nz}].`,
      { details: { reason: "OUT_OF_GRID_BOUNDS" } },
    )
  }

  const bpv = bytesPerVoxel(grid.dtype)
  const fullBytes = new Uint8Array(readFileSync(disk.diskPath))
  const rx = x1 - x0
  const ry = y1 - y0
  const rz = z1 - z0
  const roiBytes = new Uint8Array(rx * ry * rz * bpv)
  let dstOffset = 0
  for (let z = z0; z < z1; z += 1) {
    for (let y = y0; y < y1; y += 1) {
      const srcStart = ((z * ny + y) * nx + x0) * bpv
      const rowBytes = rx * bpv
      roiBytes.set(fullBytes.subarray(srcStart, srcStart + rowBytes), dstOffset)
      dstOffset += rowBytes
    }
  }

  return {
    sourceVolumeDigestSha256: volumeDigest ?? disk.asset.sha256,
    sourceVolumeContentSha256: rev.contentSha256,
    sourceGrid: grid,
    intensityUnit,
    volumeDtype: grid.dtype,
    rescaleSlope,
    rescaleIntercept,
    roiIjk,
    roiGrid: buildShiftedRoiGrid(grid, roiIjk),
    volumeRoiBytes: roiBytes,
    volumeRoiSha256: sha256Bytes(roiBytes),
  }
}

function buildInternalDelegatePrincipal(params: {
  readonly effectivePrincipal: AuthPrincipal
  readonly workspaceId: string
  readonly projectId: string
  readonly cardAllowedSegments: readonly string[]
  readonly permissions: readonly string[]
}): AuthPrincipal {
  const principalAllowed = getPrincipalAllowedSegments(params.effectivePrincipal)
  const principalAllowedSet =
    principalAllowed !== null ? new Set(principalAllowed) : null
  let intersectedSegments: string[] | undefined
  if (principalAllowedSet !== null && params.cardAllowedSegments.length > 0) {
    intersectedSegments = params.cardAllowedSegments.filter((s) =>
      principalAllowedSet.has(s),
    )
  } else if (principalAllowedSet !== null) {
    intersectedSegments = [...principalAllowedSet].sort()
  } else if (params.cardAllowedSegments.length > 0) {
    intersectedSegments = [...params.cardAllowedSegments].sort()
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    actorId: params.effectivePrincipal.actorId,
    actorType: params.effectivePrincipal.actorType ?? "human",
    principalKind: params.effectivePrincipal.principalKind,
    allowedWorkspaces: [params.workspaceId],
    allowedProjects: [`${params.workspaceId}:${params.projectId}`],
    permissions: [...params.permissions],
    ...(intersectedSegments !== undefined
      ? { allowedSegments: intersectedSegments }
      : {}),
  }
}

/**
 * Constructs a controlled Core data bridge for `IsolatedPythonResearchExecutorAdapter`:
 * - Input staging reads ONLY authorized pinned revisions, allowed segments, and ROI bounds
 *   via Core's `algorithm.readRoiInput` operation (with a raw-volume fallback when no spatial
 *   worker is attached in pure-core unit tests).
 * - Output validation delegates derived measurements and bounded ROI candidate masks
 *   through Core's unified `algorithm.submitResult` pipeline (enforcing digests, RegularGrid
 *   equality, actual per-voxel ROI bounds, segment scope, `expectedHead`, `writeIntent`,
 *   and `approvedHeadMutated: false`).
 */
export function buildExecDataStageBridge(params: {
  readonly registry: OperationRegistry
  readonly store: WorkspaceStore
  readonly workspaceId: string
  readonly projectId: string
  readonly executionId: string
  readonly card: ExecAuthorizationCard
  readonly effectivePrincipal: AuthPrincipal
  readonly nowMs: () => number
}): ExecDataStageBridge {
  const {
    registry,
    store,
    workspaceId,
    projectId,
    executionId,
    card,
    effectivePrincipal,
    nowMs,
  } = params

  let cachedInputs: StagedResearchInputs | null = null

  const findPinnedVolumeAndSeg = (): {
    readonly volumeRef: ArtifactRef | null
    readonly segRef: ArtifactRef | null
  } => {
    let volumeRef: ArtifactRef | null = null
    let segRef: ArtifactRef | null = null
    for (const item of card.inputScope.inputRevisions) {
      const rev = store.getRevision({ id: item.id, revision: item.revision })
      if (!rev) continue
      if (rev.kind === "volume" && !volumeRef) {
        volumeRef = { id: rev.id, revision: rev.revision }
      } else if (rev.kind === "segmentation" && !segRef) {
        segRef = { id: rev.id, revision: rev.revision }
      }
    }
    return { volumeRef, segRef }
  }

  const readAuthorizedInputs = async (): Promise<StagedResearchInputs> => {
    const { volumeRef, segRef } = findPinnedVolumeAndSeg()
    if (!volumeRef) {
      cachedInputs = {
        sourceVolume: null,
        sourceVolumeDigestSha256: null,
        sourceVolumeContentSha256: null,
        sourceGrid: null,
        intensityUnit: null,
        volumeDtype: null,
        sourceSegmentation: segRef,
        sourceSegmentationContentDigestSha256: null,
        roiIjk: card.inputScope.roiBoundsIjk ?? null,
        roiOffsetIjk: null,
        roiDimensionsXYZ: null,
        roiGrid: null,
        volumeRoiBytes: null,
        volumeRoiSha256: null,
        segments: [],
        verifiedInputDigestSha256: sha256CanonicalJson({
          version: 1,
          inputRevisions: card.inputScope.inputRevisions,
          allowedSegments: card.inputScope.allowedSegments,
        }),
      }
      return cachedInputs
    }

    const volRev = store.getRevision(volumeRef)
    if (!volRev) {
      throw new CoreStoreError(
        "RESOURCE_NOT_FOUND",
        `Pinned volume ${volumeRef.id}@${volumeRef.revision} not found.`,
      )
    }

    // Resolve target grid to compute roiIjk (supports explicit roiBoundsIjk, roiBoundsLPS, or full volume)
    let baseGrid: RegularGrid
    const ctParsed = CtVolumePayloadSchema.safeParse(volRev.payload)
    if (ctParsed.success) {
      baseGrid = ctParsed.data.regularGrid
    } else {
      const niftiParsed = NiftiVolumePayloadSchema.safeParse(volRev.payload)
      if (niftiParsed.success) {
        baseGrid = niftiParsed.data.regularGrid
      } else {
        baseGrid = VolumePayloadSchema.parse(volRev.payload).grid
      }
    }

    const roiIjk = resolveRoiIjkFromBounds({
      grid: baseGrid,
      roiBoundsIjk: card.inputScope.roiBoundsIjk ?? null,
      roiBoundsLPS: card.inputScope.roiBoundsLPS ?? null,
    })

    // Determine which segment IDs are authorized & present in the pinned segmentation
    let segIdsToStage: string[] = []
    let loadedSegPayload: ReturnType<typeof loadPinnedSegmentationForProject>["segPayload"] | null =
      null
    if (segRef) {
      loadedSegPayload = loadPinnedSegmentationForProject(
        store,
        projectId,
        segRef,
      ).segPayload
      const presentIds = new Set(
        loadedSegPayload.segments.map((s) => s.segmentId),
      )
      if (card.inputScope.allowedSegments.length > 0) {
        segIdsToStage = card.inputScope.allowedSegments.filter((id) =>
          presentIds.has(id),
        )
      } else {
        const pAllowed = getPrincipalAllowedSegments(effectivePrincipal)
        const pAllowedSet = pAllowed !== null ? new Set(pAllowed) : null
        segIdsToStage = loadedSegPayload.segments
          .map((s) => s.segmentId)
          .filter((id) => pAllowedSet === null || pAllowedSet.has(id))
      }
    }

    const readPrincipal = buildInternalDelegatePrincipal({
      effectivePrincipal,
      workspaceId,
      projectId,
      cardAllowedSegments: card.inputScope.allowedSegments,
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ASSET_READ,
      ],
    })

    // Prefer Core's unified `algorithm.readRoiInput` operation (uses Spatial Worker)
    try {
      const segments: StagedResearchSegmentInput[] = []
      let primaryData: AlgorithmReadRoiInputOutput | null = null

      if (segRef && segIdsToStage.length > 0) {
        for (let i = 0; i < segIdsToStage.length; i += 1) {
          const segId = segIdsToStage[i]!
          const res = await registry.execute({
            operationId: ALGORITHM_READ_ROI_OP_ID,
            principal: readPrincipal,
            workspaceId,
            projectId,
            input: {
              sourceVolume: volumeRef,
              sourceSegmentation: segRef,
              segmentId: segId,
              roiIjk,
              includeVolumeData: i === 0,
              maskEncoding: "u8-base64",
            },
          })
          if (res.kind !== "sync") {
            throw new CoreStoreError(
              "INTERNAL_ERROR",
              "Unexpected async response from algorithm.readRoiInput.",
            )
          }
          const data = res.response.data as AlgorithmReadRoiInputOutput
          if (i === 0) {
            primaryData = data
          }
          if (data.maskRoi && data.sourceSegmentLogicalMaskSha256) {
            const maskBytes = new Uint8Array(
              Buffer.from(data.maskRoi.dataBase64, "base64"),
            )
            const segMeta = loadedSegPayload?.segments.find(
              (s) => s.segmentId === segId,
            )
            segments.push({
              segmentId: segId,
              segmentNumber: segMeta?.segmentNumber ?? i + 1,
              label: segMeta?.label ?? segId,
              logicalMaskSha256: data.sourceSegmentLogicalMaskSha256,
              maskBytes,
              maskSha256: data.maskRoi.sha256,
            })
          }
        }
      } else {
        const res = await registry.execute({
          operationId: ALGORITHM_READ_ROI_OP_ID,
          principal: readPrincipal,
          workspaceId,
          projectId,
          input: {
            sourceVolume: volumeRef,
            roiIjk,
            includeVolumeData: true,
            maskEncoding: "u8-base64",
          },
        })
        if (res.kind !== "sync") {
          throw new CoreStoreError(
            "INTERNAL_ERROR",
            "Unexpected async response from algorithm.readRoiInput.",
          )
        }
        primaryData = res.response.data as AlgorithmReadRoiInputOutput
      }

      if (!primaryData) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          "Failed to read authorized ROI inputs via algorithm.readRoiInput.",
        )
      }

      const volumeRoiBytes = primaryData.volumeRoi
        ? new Uint8Array(
            Buffer.from(primaryData.volumeRoi.dataBase64, "base64"),
          )
        : null

      cachedInputs = {
        sourceVolume: primaryData.sourceVolume,
        sourceVolumeDigestSha256: primaryData.sourceVolumeDigestSha256,
        sourceVolumeContentSha256: primaryData.sourceVolumeContentSha256,
        sourceGrid: primaryData.sourceGrid,
        intensityUnit: primaryData.intensityUnit,
        volumeDtype: primaryData.volumeDtype,
        rescaleSlope: primaryData.volumeRoi?.rescaleSlope,
        rescaleIntercept: primaryData.volumeRoi?.rescaleIntercept,
        sourceSegmentation: primaryData.sourceSegmentation,
        sourceSegmentationContentDigestSha256:
          primaryData.sourceSegmentationContentDigestSha256,
        roiIjk: primaryData.roiIjk,
        roiOffsetIjk: primaryData.roiOffsetIjk,
        roiDimensionsXYZ: primaryData.roiDimensionsXYZ,
        roiGrid: primaryData.roiGrid,
        volumeRoiBytes,
        volumeRoiSha256: primaryData.volumeRoi?.sha256 ?? null,
        segments,
        verifiedInputDigestSha256: primaryData.verifiedInputDigestSha256,
      }
      return cachedInputs
    } catch (err) {
      // Pure-core fallback ONLY when spatial worker adapter is not configured
      if (
        !(err instanceof CoreStoreError) ||
        err.code !== "WORKER_UNAVAILABLE"
      ) {
        throw err
      }

      const fallback = extractRawVolumeSubboxFallback({
        store,
        volumeRef,
        roiBoundsIjk: card.inputScope.roiBoundsIjk ?? null,
        roiBoundsLPS: card.inputScope.roiBoundsLPS ?? null,
      })

      const [x0, x1, y0, y1, z0, z1] = fallback.roiIjk
      const rx = x1 - x0
      const ry = y1 - y0
      const rz = z1 - z0
      const fallbackSegments: StagedResearchSegmentInput[] = []
      let segContentDigest: string | null = null
      if (loadedSegPayload) {
        segContentDigest = loadedSegPayload.contentDigestSha256
        for (const segId of segIdsToStage) {
          const segMeta = loadedSegPayload.segments.find(
            (s) => s.segmentId === segId,
          )
          if (segMeta && segMeta.checkpointIndex.empty) {
            const emptyMask = new Uint8Array(rx * ry * rz)
            fallbackSegments.push({
              segmentId: segMeta.segmentId,
              segmentNumber: segMeta.segmentNumber,
              label: segMeta.label,
              logicalMaskSha256: segMeta.logicalMaskSha256,
              maskBytes: emptyMask,
              maskSha256: sha256Bytes(emptyMask),
            })
          }
        }
      }

      const verifiedInputDigestSha256 = sha256CanonicalJson({
        version: 1,
        sourceVolume: volumeRef,
        sourceVolumeDigestSha256: fallback.sourceVolumeDigestSha256,
        sourceSegmentation: segRef ?? null,
        sourceSegmentationContentDigestSha256: segContentDigest,
        roiIjk: fallback.roiIjk,
        volumeRoiSha256: fallback.volumeRoiSha256,
        segments: fallbackSegments.map((s) => ({
          segmentId: s.segmentId,
          maskSha256: s.maskSha256,
        })),
      })

      cachedInputs = {
        sourceVolume: volumeRef,
        sourceVolumeDigestSha256: fallback.sourceVolumeDigestSha256,
        sourceVolumeContentSha256: fallback.sourceVolumeContentSha256,
        sourceGrid: fallback.sourceGrid,
        intensityUnit: fallback.intensityUnit,
        volumeDtype: fallback.volumeDtype,
        rescaleSlope: fallback.rescaleSlope,
        rescaleIntercept: fallback.rescaleIntercept,
        sourceSegmentation: segRef,
        sourceSegmentationContentDigestSha256: segContentDigest,
        roiIjk: fallback.roiIjk,
        roiOffsetIjk: [x0, y0, z0],
        roiDimensionsXYZ: [rx, ry, rz],
        roiGrid: fallback.roiGrid,
        volumeRoiBytes: fallback.volumeRoiBytes,
        volumeRoiSha256: fallback.volumeRoiSha256,
        segments: fallbackSegments,
        verifiedInputDigestSha256,
      }
      return cachedInputs
    }
  }

  const submitViaAlgorithmGateway = async (submitParams: {
    readonly fileName: string
    readonly mediaType: string
    readonly fileBytes: Uint8Array
    readonly submitInput: Record<string, unknown>
    readonly idempotencySuffix: string
  }): Promise<AlgorithmSubmitResultOutput> => {
    const uploadSession = createUploadSession(store, {
      projectId,
      actorId: effectivePrincipal.actorId,
      ttlSeconds: 300,
      nowMs,
    })

    try {
      const staged = await stageUploadFileFromStream(store, {
        uploadSessionId: uploadSession.uploadSessionId,
        fileName: submitParams.fileName,
        mediaType: submitParams.mediaType,
        stream: bytesToReadableStream(submitParams.fileBytes),
        expectedContentLength: submitParams.fileBytes.byteLength,
        nowMs,
      })

      const submitPrincipal = buildInternalDelegatePrincipal({
        effectivePrincipal,
        workspaceId,
        projectId,
        cardAllowedSegments: card.inputScope.allowedSegments,
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.WORKSPACE_WRITE,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_WRITE,
          SERVICE_PERMISSIONS.ASSET_READ,
        ],
      })

      const execRes = await registry.execute({
        operationId: ALGORITHM_SUBMIT_OP_ID,
        principal: submitPrincipal,
        workspaceId,
        projectId,
        idempotencyKey: `exec-submit-${executionId}-${submitParams.idempotencySuffix}`,
        input: {
          ...submitParams.submitInput,
          upload: {
            uploadSessionId: uploadSession.uploadSessionId,
            fileName: staged.file.fileName,
            expectedSha256: staged.file.sha256,
            expectedByteLength: staged.file.byteLength,
          },
        },
      })

      if (execRes.kind === "sync") {
        return execRes.response.data as AlgorithmSubmitResultOutput
      }

      const jobId = execRes.response.jobId
      await registry.waitForJob(jobId)
      const finishedJob = store.getJob(jobId)
      if (!finishedJob) {
        throw new CoreStoreError(
          "INTERNAL_ERROR",
          `Algorithm validation job "${jobId}" disappeared before completion.`,
        )
      }
      if (finishedJob.status !== "succeeded" || !finishedJob.result) {
        const err = finishedJob.error
        throw new CoreStoreError(
          (err?.code as ErrorCode | undefined) ?? "INVALID_ARGUMENT",
          err?.message ??
            `Algorithm validation job "${jobId}" failed with status "${finishedJob.status}".`,
          {
            retryable: err?.retryable ?? false,
            details: err?.details,
            suggestions: err?.suggestions,
          },
        )
      }

      return finishedJob.result as AlgorithmSubmitResultOutput
    } finally {
      removeUploadSessionDir(store.paths.rootDir, uploadSession.uploadSessionId)
    }
  }

  const validateAndPublishOutput = async (
    collected: CollectedResearchOutput,
  ): Promise<ValidatedResearchPublishResult> => {
    // 1. Strict writeIntent enforcement: read_only_stats can NEVER emit mask/draft changes!
    if (
      card.inputScope.writeIntent === "read_only_stats" &&
      collected.maskCandidate
    ) {
      throw new CoreStoreError(
        "PERMISSION_DENIED",
        'Execution card has writeIntent="read_only_stats" and cannot produce mask or draft candidate outputs.',
        {
          details: {
            reason: "EXEC_WRITE_INTENT_VIOLATION",
            writeIntent: card.inputScope.writeIntent,
            targetSegmentId: collected.maskCandidate.targetSegmentId,
          },
          suggestions: [
            'Request a new execution authorization with writeIntent="draft_candidate" to emit bounded ROI mask candidates.',
          ],
        },
      )
    }

    // 2. Enforce segment scope on emitted measurement or maskCandidate
    if (card.inputScope.allowedSegments.length > 0) {
      const allowed = new Set(card.inputScope.allowedSegments)
      if (
        collected.maskCandidate &&
        !allowed.has(collected.maskCandidate.targetSegmentId)
      ) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Script attempted to emit mask candidate for segment "${collected.maskCandidate.targetSegmentId}", which is outside authorized allowedSegments.`,
          {
            details: {
              reason: "SEGMENT_NOT_AUTHORIZED",
              segmentId: collected.maskCandidate.targetSegmentId,
            },
          },
        )
      }
      if (
        collected.measurement?.segmentId &&
        !allowed.has(collected.measurement.segmentId)
      ) {
        throw new CoreStoreError(
          "PERMISSION_DENIED",
          `Script attempted to emit measurement for segment "${collected.measurement.segmentId}", which is outside authorized allowedSegments.`,
          {
            details: {
              reason: "SEGMENT_NOT_AUTHORIZED",
              segmentId: collected.measurement.segmentId,
            },
          },
        )
      }
    }

    if (!collected.measurement && !collected.maskCandidate) {
      return {
        outputArtifacts: [],
        validationSummary: {
          validated: true,
          pipeline: "summary-only",
          writeIntent: card.inputScope.writeIntent,
          artifactsPublished: 0,
        },
      }
    }

    const inputs = cachedInputs ?? (await readAuthorizedInputs())
    if (
      !inputs.sourceVolume ||
      !inputs.sourceVolumeDigestSha256 ||
      !inputs.sourceGrid
    ) {
      throw new CoreStoreError(
        "INVALID_ARGUMENT",
        "Publishing medical measurement or mask candidate outputs requires a pinned source volume in inputScope.",
        { details: { reason: "MISSING_SOURCE_VOLUME" } },
      )
    }

    // B4: Enforce effective ROI bounds whether the card specified roiBoundsIjk OR roiBoundsLPS!
    const effectiveRoiIjk =
      card.inputScope.roiBoundsIjk ??
      (card.inputScope.roiBoundsLPS ? inputs.roiIjk : null)

    const publishedArtifacts: ArtifactRef[] = []
    const validationReport: Record<string, unknown> = {
      validated: true,
      pipeline: ALGORITHM_SUBMIT_OP_ID,
      writeIntent: card.inputScope.writeIntent,
      approvedHeadMutated: false,
      ...(effectiveRoiIjk ? { authorizedRoiIjk: effectiveRoiIjk } : {}),
    }

    const declaredAlgorithmBase = {
      algorithmName: card.environmentLock.runtimeName,
      algorithmVersion: `exec-${card.codeSha256.slice(0, 12)}`,
      environment: `python-${card.environmentLock.pythonVersion} (uv.lock:${card.environmentLock.lockfileSha256.slice(0, 12)})`,
      parameters: {
        authorizationId: card.authorizationId,
        executionId,
        runId: card.runId,
        bindingDigestSha256: card.bindingDigestSha256,
        codeSha256: card.codeSha256,
        lockfileSha256: card.environmentLock.lockfileSha256,
      },
      description: card.purpose,
    }

    // B5: Pre-validate ALL outputs BEFORE committing ANY artifact (no orphaned partial publishes!)
    let measJsonBytes: Uint8Array | null = null
    if (collected.measurement) {
      measJsonBytes = new Uint8Array(
        Buffer.from(JSON.stringify(collected.measurement.data), "utf8"),
      )
    }

    if (collected.maskCandidate) {
      const mc = collected.maskCandidate
      const [nx, ny, nz] = inputs.sourceGrid.dimensionsXYZ
      const [rx, ry, rz] = mc.dimensionsXYZ
      const [ox, oy, oz] = mc.offsetIjk
      if (ox + rx > nx || oy + ry > ny || oz + rz > nz) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Submitted mask ROI [${ox}..${ox + rx}, ${oy}..${oy + ry}, ${oz}..${oz + rz}] exceeds targetGrid dimensions [${nx}, ${ny}, ${nz}].`,
          {
            details: {
              reason: "OUT_OF_GRID_BOUNDS",
              submittedRoiIjk: [ox, ox + rx, oy, oy + ry, oz, oz + rz],
              dimensionsXYZ: [nx, ny, nz],
            },
          },
        )
      }

      const expectedMaskBytes =
        mc.format === "raw-u8" ? rx * ry * rz : rz * ry * Math.ceil(rx / 8)
      if (mc.maskBytes.byteLength !== expectedMaskBytes) {
        throw new CoreStoreError(
          "INVALID_ARGUMENT",
          `Mask candidate byte length (${mc.maskBytes.byteLength}) does not match declared dimensionsXYZ [${rx}, ${ry}, ${rz}] (expected ${expectedMaskBytes} bytes).`,
          { details: { reason: "MASK_BYTE_LENGTH_MISMATCH" } },
        )
      }

      // Defense-in-depth ROI & binary value validation BEFORE committing ANY artifact (B4 + B5)
      if (effectiveRoiIjk && mc.format === "raw-u8") {
        const [ax0, ax1, ay0, ay1, az0, az1] = effectiveRoiIjk
        let outOfRoiVoxels = 0
        for (let z = 0; z < rz; z += 1) {
          const gz = oz + z
          for (let y = 0; y < ry; y += 1) {
            const gy = oy + y
            const rowBase = (z * ry + y) * rx
            for (let x = 0; x < rx; x += 1) {
              const v = mc.maskBytes[rowBase + x]!
              if (v !== 0 && v !== 1) {
                throw new CoreStoreError(
                  "INVALID_ARGUMENT",
                  `Mask candidate contains non-binary value ${v}; binary masks require values strictly in {0, 1}.`,
                  { details: { reason: "NON_BINARY_MASK_VALUE" } },
                )
              }
              if (v === 1) {
                const gx = ox + x
                if (
                  gx < ax0 ||
                  gx >= ax1 ||
                  gy < ay0 ||
                  gy >= ay1 ||
                  gz < az0 ||
                  gz >= az1
                ) {
                  outOfRoiVoxels += 1
                }
              }
            }
          }
        }
        if (outOfRoiVoxels > 0) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Research script mask candidate sets ${outOfRoiVoxels} foreground voxel(s) outside authorized ROI [${effectiveRoiIjk.join(", ")}]; entire submission rejected.`,
            {
              details: {
                reason: "OUT_OF_ROI_BOUNDS",
                outOfRoiChangedVoxelCount: outOfRoiVoxels,
                authorizedRoiIjk: effectiveRoiIjk,
              },
            },
          )
        }
      } else if (effectiveRoiIjk && mc.format === "bitpacked") {
        const [ax0, ax1, ay0, ay1, az0, az1] = effectiveRoiIjk
        const rowStride = Math.ceil(rx / 8)
        let outOfRoiVoxels = 0
        for (let z = 0; z < rz; z += 1) {
          const gz = oz + z
          for (let y = 0; y < ry; y += 1) {
            const gy = oy + y
            const rowBase = (z * ry + y) * rowStride
            for (let x = 0; x < rx; x += 1) {
              const bit = (mc.maskBytes[rowBase + (x >> 3)]! >> (x & 7)) & 1
              if (bit === 1) {
                const gx = ox + x
                if (
                  gx < ax0 ||
                  gx >= ax1 ||
                  gy < ay0 ||
                  gy >= ay1 ||
                  gz < az0 ||
                  gz >= az1
                ) {
                  outOfRoiVoxels += 1
                }
              }
            }
          }
        }
        if (outOfRoiVoxels > 0) {
          throw new CoreStoreError(
            "PERMISSION_DENIED",
            `Research script bitpacked mask candidate sets ${outOfRoiVoxels} foreground voxel(s) outside authorized ROI [${effectiveRoiIjk.join(", ")}]; entire submission rejected.`,
            {
              details: {
                reason: "OUT_OF_ROI_BOUNDS",
                outOfRoiChangedVoxelCount: outOfRoiVoxels,
                authorizedRoiIjk: effectiveRoiIjk,
              },
            },
          )
        }
      }
    }

    // B5: Submit fallible maskCandidate FIRST (worker ROI/draft/CAS validation) BEFORE committing measurement!
    if (collected.maskCandidate) {
      const mc = collected.maskCandidate
      const resultType = mc.draftId ? "local-mask-draft" : "derived-segmentation"
      const segInput = inputs.segments.find(
        (s) => s.segmentId === mc.targetSegmentId,
      )
      const submitted = await submitViaAlgorithmGateway({
        fileName: mc.maskFileName.endsWith(".bin")
          ? mc.maskFileName
          : "research-mask.bin",
        mediaType: "application/octet-stream",
        fileBytes: mc.maskBytes,
        idempotencySuffix: "mask",
        submitInput: {
          resultType,
          name: mc.name ?? `Research candidate (${mc.targetSegmentId})`,
          targetGrid: inputs.sourceGrid,
          ...(effectiveRoiIjk ? { authorizedRoiIjk: effectiveRoiIjk } : {}),
          declaredAlgorithm: declaredAlgorithmBase,
          declaredInputs: {
            sourceVolume: inputs.sourceVolume,
            sourceVolumeDigestSha256: inputs.sourceVolumeDigestSha256,
            ...(inputs.sourceSegmentation
              ? {
                  sourceSegmentation: inputs.sourceSegmentation,
                  ...(inputs.sourceSegmentationContentDigestSha256
                    ? {
                        sourceSegmentationContentDigestSha256:
                          inputs.sourceSegmentationContentDigestSha256,
                      }
                    : {}),
                  ...(segInput
                    ? {
                        sourceSegmentLogicalMaskSha256:
                          segInput.logicalMaskSha256,
                      }
                    : {}),
                }
              : {}),
            verifiedInputDigestSha256: inputs.verifiedInputDigestSha256,
          },
          maskPayload: {
            targetSegmentId: mc.targetSegmentId,
            ...(mc.targetSegmentNumber !== undefined
              ? { targetSegmentNumber: mc.targetSegmentNumber }
              : {}),
            ...(mc.targetSegmentLabel !== undefined
              ? { targetSegmentLabel: mc.targetSegmentLabel }
              : {}),
            format: mc.format,
            dtype: mc.dtype,
            dimensionsXYZ: [...mc.dimensionsXYZ],
            offsetIjk: [...mc.offsetIjk],
            ...(mc.draftId ? { draftId: mc.draftId } : {}),
            ...(mc.expectedHead ? { expectedHead: mc.expectedHead } : {}),
          },
        },
      })

      publishedArtifacts.push(submitted.publishedArtifact)
      validationReport.maskArtifact = submitted.publishedArtifact
      validationReport.maskResultType = submitted.resultType
      validationReport.maskDelta = submitted.maskDelta
    }

    // Submit derived JSON measurement only after maskCandidate (if any) has passed full Core + Worker validation
    if (collected.measurement && measJsonBytes) {
      const m = collected.measurement
      const submitted = await submitViaAlgorithmGateway({
        fileName: "research-measurement.json",
        mediaType: "application/json",
        fileBytes: measJsonBytes,
        idempotencySuffix: "measurement",
        submitInput: {
          resultType: "derived-measurement",
          name: m.name ?? `Research measurement (${m.measurementKind})`,
          targetGrid: inputs.sourceGrid,
          ...(effectiveRoiIjk ? { authorizedRoiIjk: effectiveRoiIjk } : {}),
          declaredAlgorithm: declaredAlgorithmBase,
          declaredInputs: {
            sourceVolume: inputs.sourceVolume,
            sourceVolumeDigestSha256: inputs.sourceVolumeDigestSha256,
            ...(inputs.sourceSegmentation
              ? {
                  sourceSegmentation: inputs.sourceSegmentation,
                  ...(inputs.sourceSegmentationContentDigestSha256
                    ? {
                        sourceSegmentationContentDigestSha256:
                          inputs.sourceSegmentationContentDigestSha256,
                      }
                    : {}),
                }
              : {}),
            verifiedInputDigestSha256: inputs.verifiedInputDigestSha256,
          },
          measurementPayload: {
            measurementKind: m.measurementKind,
            ...(m.unit ? { unit: m.unit } : {}),
            ...(m.segmentId ? { segmentId: m.segmentId } : {}),
          },
        },
      })

      publishedArtifacts.push(submitted.publishedArtifact)
      validationReport.measurementArtifact = submitted.publishedArtifact
      validationReport.measurementDataDigestSha256 =
        submitted.measurementSummary?.dataDigestSha256 ?? null
    }

    validationReport.artifactsPublished = publishedArtifacts.length
    return {
      outputArtifacts: publishedArtifacts,
      validationSummary: validationReport,
    }
  }

  return {
    stagingBaseDir: store.paths.stagingRootDir,
    readAuthorizedInputs,
    validateAndPublishOutput,
  }
}
