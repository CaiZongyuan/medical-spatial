import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type AuthPrincipal,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SPATIAL_RESAMPLE_ALGORITHM_ID,
  SPATIAL_RESAMPLE_ALGORITHM_VERSION,
  SPATIAL_TRANSFORM_POINT_ALGORITHM_ID,
  SPATIAL_TRANSFORM_POINT_ALGORITHM_VERSION,
  SegmentationPayloadSchema,
  SpatialCompareGridsOutputSchema,
  SpatialResampleOutputSchema,
  SpatialTransformPointOutputSchema,
  VolumePayloadSchema,
  type WorkerSpatialResampleData,
  type WorkerSpatialResamplePayload,
  type WorkerSpatialTransformPointData,
  type WorkerSpatialTransformPointPayload,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  OperationRegistry,
  type SpatialTransformWorkerAdapter,
  WorkspaceStore,
  registerDefaultCoreOperations,
} from "../src/index.js"

const WRITER_PRINCIPAL: AuthPrincipal = {
  schemaVersion: 1,
  actorId: "researcher-ms48",
  principalKind: "cli",
  allowedWorkspaces: ["ws-ms48-store"],
  allowedProjects: ["proj-a"],
  permissions: [
    SERVICE_PERMISSIONS.WORKSPACE_READ,
    SERVICE_PERMISSIONS.WORKSPACE_WRITE,
    SERVICE_PERMISSIONS.ARTIFACT_READ,
    SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    SERVICE_PERMISSIONS.ASSET_READ,
    SERVICE_PERMISSIONS.EVENTS_READ,
  ],
}

const READONLY_PRINCIPAL: AuthPrincipal = {
  schemaVersion: 1,
  actorId: "viewer-ms48",
  principalKind: "cli",
  allowedWorkspaces: ["ws-ms48-store"],
  allowedProjects: ["proj-a"],
  permissions: [
    SERVICE_PERMISSIONS.WORKSPACE_READ,
    SERVICE_PERMISSIONS.ARTIFACT_READ,
    SERVICE_PERMISSIONS.ASSET_READ,
    SERVICE_PERMISSIONS.EVENTS_READ,
  ],
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function makeRegularGrid(opts?: {
  frameId?: string
  dims?: [number, number, number]
  spacing?: [number, number, number]
  origin?: [number, number, number]
  rotZDeg?: number
  dtype?: "int16" | "uint16" | "float32" | "uint8"
}) {
  const frameId = opts?.frameId ?? "frame-a"
  const dims = opts?.dims ?? ([10, 8, 6] as [number, number, number])
  const [sx, sy, sz] = opts?.spacing ?? [0.5, 0.75, 2.0]
  const [ox, oy, oz] = opts?.origin ?? [-10, 20, -30]
  const rad = ((opts?.rotZDeg ?? 0) * Math.PI) / 180
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  return {
    schemaVersion: 1 as const,
    spatial: {
      kind: "patient" as const,
      frameId,
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: dims,
    voxelToWorld: [
      c * sx, -s * sy, 0, ox,
      s * sx, c * sy, 0, oy,
      0, 0, sz, oz,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center" as const,
    storageOrder: "x-fastest" as const,
    dtype: opts?.dtype ?? "int16",
  }
}

function seedVolume(
  store: WorkspaceStore,
  opts: {
    artifactId: string
    projectId: string
    grid: ReturnType<typeof makeRegularGrid>
    intensityUnit?: string
  },
) {
  const [nx, ny, nz] = opts.grid.dimensionsXYZ
  const bpv =
    opts.grid.dtype === "float32" ? 4 : opts.grid.dtype === "uint8" ? 1 : 2
  const bytes = new Uint8Array(nx * ny * nz * bpv)
  const res = store.putVolume({
    projectId: opts.projectId,
    artifactId: opts.artifactId,
    name: `Volume ${opts.artifactId}`,
    actorId: "seed",
    idempotencyKey: `seed-vol-${opts.projectId}-${opts.artifactId}`,
    grid: opts.grid,
    bytes,
    ...(opts.intensityUnit ? { intensityUnit: opts.intensityUnit } : {}),
  })
  return {
    ref: { id: res.revision.id, revision: res.revision.revision },
    rev: res.revision,
    asset: res.revision.assets[0],
  }
}

function seedSegmentation(
  store: WorkspaceStore,
  opts: {
    artifactId: string
    projectId: string
    targetVolume: { id: string; revision: number }
    grid: ReturnType<typeof makeRegularGrid>
  },
) {
  const segGrid = { ...opts.grid, dtype: "uint8" as const }
  const [, , nz] = segGrid.dimensionsXYZ
  const ckptBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
  const auxVol = store.putVolume({
    projectId: opts.projectId,
    artifactId: `aux-ckpt-${opts.artifactId}`,
    name: `Aux ${opts.artifactId}`,
    actorId: "seed",
    idempotencyKey: `seed-aux-${opts.projectId}-${opts.artifactId}`,
    grid: { ...segGrid, dimensionsXYZ: [ckptBytes.byteLength, 1, 1] },
    bytes: ckptBytes,
  })
  const ckptAsset = auxVol.revision.assets[0]
  const logicalSha = sha256Hex(`${opts.artifactId}:liver`)
  const objSha = sha256Hex(`${opts.artifactId}:liver:obj`)
  const sliceDigests = Array.from({ length: nz }, (_, z) =>
    sha256Hex(`${opts.artifactId}:z:${z}`),
  )
  const chunkSha = sha256Hex(ckptBytes)
  const res = store.putArtifact({
    projectId: opts.projectId,
    artifactId: opts.artifactId,
    kind: "segmentation",
    name: `Seg ${opts.artifactId}`,
    actorId: "seed",
    idempotencyKey: `seed-seg-${opts.projectId}-${opts.artifactId}`,
    operationName: "test.seedSegmentation",
    spatial: segGrid.spatial,
    sources: [opts.targetVolume],
    mediaType: "application/vnd.medical-spatial.mask-checkpoint+zstd",
    assetRole: "mask-checkpoint",
    bytes: ckptBytes,
    payload: {
      schemaVersion: 1,
      kind: "segmentation",
      targetVolume: opts.targetVolume,
      grid: segGrid,
      regularGrid: segGrid,
      overlapPolicy: "allow-overlap",
      approvedHead: null,
      referenceStatus: "unapproved-reference",
      sourceSeg: null,
      segmentCount: 1,
      segments: [
        {
          segmentId: "seg-1-liver",
          segmentNumber: 1,
          label: "Liver",
          voxelCount: 24,
          volumeMm3: 18,
          volumeMl: 0.018,
          bboxIjk: [1, 5, 1, 4, 1, 3],
          nonEmptySlices: [1, 2],
          nonEmptySliceCount: 2,
          referencedFrameCount: 2,
          zeroFilledSliceCount: nz - 2,
          sliceDigestsSha256: sliceDigests,
          logicalMaskSha256: logicalSha,
          objectDigestSha256: objSha,
          checkpointAssetId: ckptAsset.assetId,
          checkpointAsset: ckptAsset,
          checkpointIndex: {
            schemaVersion: 1,
            encodingVersion: 1,
            codec: "zstd",
            compressionLevel: 1,
            chunkDepthZ: 8,
            segmentNumber: 1,
            segmentLabel: "Liver",
            referenceGrid: segGrid,
            empty: false,
            bboxXYZ: [1, 5, 1, 4, 1, 3],
            localDimsXYZ: [4, 3, 2],
            rowStrideBytes: 1,
            voxelCount: 24,
            logicalMaskSha256: logicalSha,
            payloadByteLength: ckptBytes.byteLength,
            indexByteLength: 64,
            chunks: [
              {
                chunkIndex: 0,
                localZStart: 0,
                localZEnd: 2,
                globalZStart: 1,
                globalZEnd: 3,
                byteOffset: 0,
                compressedByteLength: ckptBytes.byteLength,
                uncompressedByteLength: 6,
                compressedSha256: chunkSha,
                uncompressedSha256: chunkSha,
              },
            ],
          },
          sourceFrameCount: 0,
          sourceSopReferences: [],
        },
      ],
      overlapSummary: [],
      contentDigestSha256: sha256Hex(`${opts.artifactId}:content`),
      segmentationLogicalDigestSha256: sha256Hex(`${opts.artifactId}:logical`),
    },
  })
  return {
    ref: { id: res.revision.id, revision: res.revision.revision },
    rev: res.revision,
  }
}

function createFakeTransformAdapter(): SpatialTransformWorkerAdapter {
  const identity4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  return {
    async executeSpatialTransformPoint(
      req: WorkerSpatialTransformPointPayload,
    ): Promise<{ ok: true; result: WorkerSpatialTransformPointData }> {
      const m = req.transforms[0]?.matrix ?? identity4
      const transformedPoints = req.points.map(([x, y, z]): [number, number, number] => [
        m[0] * x + m[1] * y + m[2] * z + m[3],
        m[4] * x + m[5] * y + m[6] * z + m[7],
        m[8] * x + m[9] * y + m[10] * z + m[11],
      ])
      return {
        ok: true,
        result: {
          schemaVersion: SCHEMA_VERSION,
          status: "ok",
          algorithmId: SPATIAL_TRANSFORM_POINT_ALGORITHM_ID,
          algorithmVersion: SPATIAL_TRANSFORM_POINT_ALGORITHM_VERSION,
          sourceFrameId: req.sourceFrameId,
          targetFrameId: req.targetFrameId,
          inputFrameId:
            req.direction === "source-to-target"
              ? req.sourceFrameId
              : req.targetFrameId,
          outputFrameId:
            req.direction === "source-to-target"
              ? req.targetFrameId
              : req.sourceFrameId,
          unit: "mm",
          coordinateSystem: "LPS",
          direction: req.direction,
          transformCount: req.transforms.length,
          appliedTransforms: req.transforms.map((t, idx) => ({
            applicationIndex: idx,
            orderIndex: t.orderIndex ?? idx,
            kind: "affine4x4",
            ...(t.name ? { name: t.name } : {}),
            matrix: t.matrix,
            determinant3x3: 1,
          })),
          compositeMatrix: m,
          inverseMatrix: identity4,
          sourceToTargetMatrix: m,
          targetToSourceMatrix: identity4,
          compositeDeterminant3x3: 1,
          verifyInverse: req.verifyInverse,
          inverseToleranceMm: req.inverseToleranceMm,
          maxInverseErrorMm: 0,
          inverseVerified: true,
          points: req.points.map((pt, idx) => ({
            index: idx,
            inputPointLPS: pt,
            transformedPointLPS: transformedPoints[idx],
            roundtripPointLPS: req.verifyInverse ? pt : null,
            inverseErrorMm: req.verifyInverse ? 0 : null,
          })),
          transformedPoints,
        },
      }
    },
    async executeSpatialResample(
      req: WorkerSpatialResamplePayload,
    ): Promise<{ ok: true; result: WorkerSpatialResampleData }> {
      mkdirSync(req.outputDir, { recursive: true })
      const now = "2026-12-15T12:01:00.000Z"
      const txSummary = {
        isIdentity: (req.transform?.transforms.length ?? 0) === 0,
        direction: req.transform?.direction ?? ("source-to-target" as const),
        transformCount: req.transform?.transforms.length ?? 0,
        appliedTransforms: (req.transform?.transforms ?? []).map((t, idx) => ({
          applicationIndex: idx,
          orderIndex: t.orderIndex ?? idx,
          kind: "affine4x4" as const,
          matrix: t.matrix,
          determinant3x3: 1,
        })),
        sourceToTargetMatrix: identity4,
        targetToSourceMatrix: identity4,
      }

      if (req.sourceKind === "volume") {
        const [nx, ny, nz] = req.targetGrid.dimensionsXYZ
        const bpv =
          req.targetGrid.dtype === "float32"
            ? 4
            : req.targetGrid.dtype === "uint8"
              ? 1
              : 2
        const outBytes = new Uint8Array(nx * ny * nz * bpv)
        const fileName = "resampled-volume.raw"
        writeFileSync(join(req.outputDir, fileName), outBytes)
        return {
          ok: true,
          result: {
            schemaVersion: SCHEMA_VERSION,
            status: "ok",
            sourceKind: "volume",
            algorithmId: SPATIAL_RESAMPLE_ALGORITHM_ID,
            algorithmVersion: SPATIAL_RESAMPLE_ALGORITHM_VERSION,
            simpleItkVersion: "2.5.8",
            interpolation: req.interpolation,
            outsideValue: req.outsideValue,
            toleranceMm: req.toleranceMm,
            sourceGrid: req.sourceGrid,
            targetGrid: req.targetGrid,
            transform: txSummary,
            computedAt: now,
            stagedVolumeFileName: fileName,
            stagedVolumeSha256: sha256Hex(outBytes),
            stagedVolumeByteLength: outBytes.byteLength,
            arrayDescriptor: {
              schemaVersion: 1,
              memoryOrder: "zyx",
              storageOrder: "x-fastest",
              endianness: "little",
              shapeZYX: [nz, ny, nx],
              dtype: req.targetGrid.dtype,
              byteLength: outBytes.byteLength,
            },
            intensityUnit: req.volume?.intensityUnit ?? null,
            valueRange: { min: req.outsideValue, max: 100 },
            outsideVoxelCount: 4,
          },
        }
      }

      const [, , nz] = req.targetGrid.dimensionsXYZ
      const segTargetGrid = { ...req.targetGrid, dtype: "uint8" as const }
      const segsOut = (req.segments ?? []).map((seg) => {
        const ckptBytes = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2])
        const fileName = `resampled-${seg.segmentId}.d05.zst`
        writeFileSync(join(req.outputDir, fileName), ckptBytes)
        const ckptSha = sha256Hex(ckptBytes)
        const lsha = sha256Hex(`resampled:${seg.segmentId}`)
        return {
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
          voxelCount: 30,
          volumeMm3: 30,
          volumeMl: 0.03,
          bboxIjk: [0, 3, 0, 5, 0, 2] as [
            number, number, number, number, number, number,
          ],
          nonEmptySlices: [0, 1],
          nonEmptySliceCount: 2,
          referencedFrameCount: 2,
          zeroFilledSliceCount: nz - 2,
          sliceDigestsSha256: Array.from({ length: nz }, (_, z) =>
            sha256Hex(`resampled:${seg.segmentId}:z:${z}`),
          ),
          logicalMaskSha256: lsha,
          objectDigestSha256: sha256Hex(`resampled-obj:${seg.segmentId}`),
          checkpointIndex: {
            schemaVersion: 1 as const,
            encodingVersion: 1 as const,
            codec: "zstd" as const,
            compressionLevel: 1,
            chunkDepthZ: 8,
            segmentNumber: seg.segmentNumber,
            segmentLabel: seg.label,
            referenceGrid: segTargetGrid,
            empty: false,
            bboxXYZ: [0, 3, 0, 5, 0, 2] as [
              number, number, number, number, number, number,
            ],
            localDimsXYZ: [3, 5, 2] as [number, number, number],
            rowStrideBytes: 1,
            voxelCount: 30,
            logicalMaskSha256: lsha,
            payloadByteLength: ckptBytes.byteLength,
            indexByteLength: 64,
            chunks: [
              {
                chunkIndex: 0,
                localZStart: 0,
                localZEnd: 2,
                globalZStart: 0,
                globalZEnd: 2,
                byteOffset: 0,
                compressedByteLength: ckptBytes.byteLength,
                uncompressedByteLength: 10,
                compressedSha256: ckptSha,
                uncompressedSha256: ckptSha,
              },
            ],
          },
          stagedCheckpointFileName: fileName,
          checkpointFileSha256: ckptSha,
          checkpointFileByteLength: ckptBytes.byteLength,
        }
      })

      return {
        ok: true,
        result: {
          schemaVersion: SCHEMA_VERSION,
          status: "ok",
          sourceKind: "segmentation",
          algorithmId: SPATIAL_RESAMPLE_ALGORITHM_ID,
          algorithmVersion: SPATIAL_RESAMPLE_ALGORITHM_VERSION,
          simpleItkVersion: "2.5.8",
          interpolation: "nearest",
          outsideValue: 0,
          toleranceMm: req.toleranceMm,
          sourceGrid: req.sourceGrid,
          targetGrid: segTargetGrid,
          transform: txSummary,
          computedAt: now,
          segmentCount: segsOut.length,
          segments: segsOut,
          overlapSummary: [],
          contentDigestSha256: sha256Hex("resampled-seg-content"),
          segmentationLogicalDigestSha256: sha256Hex("resampled-seg-logical"),
        },
      }
    },
  }
}

describe("MS-48 spatial.compareGrids, spatial.transformPoint & spatial.resample Core Store Tests", () => {
  const dirs: string[] = []
  const stores: WorkspaceStore[] = []
  const registries: OperationRegistry[] = []

  afterEach(async () => {
    while (registries.length > 0) {
      await registries.pop()?.close()
    }
    while (stores.length > 0) {
      stores.pop()?.close()
    }
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })

  function setupHarness() {
    const dir = mkdtempSync(join(tmpdir(), "ms48-store-"))
    dirs.push(dir)
    const store = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-ms48-store",
    })
    stores.push(store)
    store.createProject({ projectId: "proj-a", name: "Project A" })
    store.createProject({ projectId: "proj-b", name: "Project B (Restricted)" })

    const registry = new OperationRegistry({
      resolveStore: () => store,
    })
    registerDefaultCoreOperations(registry, {
      workerAdapter: {
        executeProbeCompute: async () => ({
          ok: false,
          error: { code: "WORKER_UNAVAILABLE", message: "unused", retryable: false },
        }),
        ...createFakeTransformAdapter(),
      },
    })
    registries.push(registry)
    return { store, registry }
  }

  it("compares grids with explainable diffs and enforces D03 cross-project ownership", async () => {
    const { store, registry } = setupHarness()
    const gridA = makeRegularGrid({ frameId: "frame-1", dims: [10, 8, 6], origin: [0, 0, 0] })
    const gridSameShapeShifted = makeRegularGrid({
      frameId: "frame-1",
      dims: [10, 8, 6],
      origin: [5, -3, 2],
      rotZDeg: 30,
    })
    const gridOtherFrame = makeRegularGrid({ frameId: "frame-2", dims: [10, 8, 6] })

    const volA = seedVolume(store, { artifactId: "vol-a", projectId: "proj-a", grid: gridA })
    const segA = seedSegmentation(store, {
      artifactId: "seg-a",
      projectId: "proj-a",
      targetVolume: volA.ref,
      grid: gridA,
    })
    const volShifted = seedVolume(store, {
      artifactId: "vol-shifted",
      projectId: "proj-a",
      grid: gridSameShapeShifted,
    })
    const volOtherFrame = seedVolume(store, {
      artifactId: "vol-frame2",
      projectId: "proj-a",
      grid: gridOtherFrame,
    })
    const volSecret = seedVolume(store, {
      artifactId: "vol-secret",
      projectId: "proj-b",
      grid: gridA,
    })

    // 1. Aligned volume (int16) vs segmentation (uint8) -> same-grid, requiresResample=false
    const sameRes = await registry.execute({
      operationId: "spatial.compareGrids",
      principal: READONLY_PRINCIPAL,
      workspaceId: "ws-ms48-store",
      projectId: "proj-a",
      input: { source: volA.ref, target: segA.ref },
    })
    expect(sameRes.kind).toBe("sync")
    const sameOut = SpatialCompareGridsOutputSchema.parse(
      sameRes.kind === "sync" ? sameRes.response.data : null,
    )
    expect(sameOut.relation).toBe("same-grid")
    expect(sameOut.sameFrameId).toBe(true)
    expect(sameOut.sameDimensions).toBe(true)
    expect(sameOut.sameVoxelToWorld).toBe(true)
    expect(sameOut.requiresResample).toBe(false)
    expect(sameOut.requiresExplicitFrameTransform).toBe(false)

    // 2. Same shape (10x8x6) wrong space -> sameDimensions=true, sameVoxelToWorld=false, orientationDeltaDeg=30
    const shiftRes = await registry.execute({
      operationId: "spatial.compareGrids",
      principal: READONLY_PRINCIPAL,
      workspaceId: "ws-ms48-store",
      projectId: "proj-a",
      input: { source: volA.ref, target: volShifted.ref },
    })
    const shiftOut = SpatialCompareGridsOutputSchema.parse(
      shiftRes.kind === "sync" ? shiftRes.response.data : null,
    )
    expect(shiftOut.relation).toBe("same-frame-different-grid")
    expect(shiftOut.sameDimensions).toBe(true)
    expect(shiftOut.sameVoxelToWorld).toBe(false)
    expect(shiftOut.originDeltaMm).toBeCloseTo(Math.hypot(5, -3, 2), 6)
    expect(shiftOut.orientationDeltaDeg).toBeCloseTo(30, 4)
    expect(shiftOut.requiresResample).toBe(true)
    expect(shiftOut.requiresExplicitFrameTransform).toBe(false)

    // 3. Different frame -> requiresExplicitFrameTransform=true
    const diffFrameRes = await registry.execute({
      operationId: "spatial.compareGrids",
      principal: READONLY_PRINCIPAL,
      workspaceId: "ws-ms48-store",
      projectId: "proj-a",
      input: { source: volA.ref, target: volOtherFrame.ref },
    })
    const diffFrameOut = SpatialCompareGridsOutputSchema.parse(
      diffFrameRes.kind === "sync" ? diffFrameRes.response.data : null,
    )
    expect(diffFrameOut.relation).toBe("different-frame")
    expect(diffFrameOut.sameFrameId).toBe(false)
    expect(diffFrameOut.requiresExplicitFrameTransform).toBe(true)

    // 4. D03 cross-project target artifact -> PERMISSION_DENIED
    await expect(
      registry.execute({
        operationId: "spatial.compareGrids",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms48-store",
        projectId: "proj-a",
        input: { source: volA.ref, target: volSecret.ref },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
  })

  it("enforces D03 auth-before-idempotency, keeps source immutable, and records source_edges on spatial.resample", async () => {
    const { store, registry } = setupHarness()
    const srcGrid = makeRegularGrid({ frameId: "frame-1", dims: [10, 8, 6], spacing: [0.5, 0.75, 2.0] })
    const tgtGrid = makeRegularGrid({ frameId: "frame-1", dims: [8, 8, 8], spacing: [1.0, 1.0, 1.0] })
    const otherFrameGrid = makeRegularGrid({ frameId: "frame-2", dims: [8, 8, 8], spacing: [1.0, 1.0, 1.0] })

    const srcVol = seedVolume(store, {
      artifactId: "vol-src",
      projectId: "proj-a",
      grid: srcGrid,
      intensityUnit: "HU",
    })
    const tgtVol = seedVolume(store, {
      artifactId: "vol-tgt",
      projectId: "proj-a",
      grid: tgtGrid,
      intensityUnit: "HU",
    })
    const otherFrameVol = seedVolume(store, {
      artifactId: "vol-other-frame",
      projectId: "proj-a",
      grid: otherFrameGrid,
    })
    const srcSeg = seedSegmentation(store, {
      artifactId: "seg-src",
      projectId: "proj-a",
      targetVolume: srcVol.ref,
      grid: srcGrid,
    })
    const secretVol = seedVolume(store, {
      artifactId: "vol-secret",
      projectId: "proj-b",
      grid: tgtGrid,
    })

    // 1. Missing cross-frame transform rejected BEFORE enqueue with SPATIAL_MISMATCH
    await expect(
      registry.execute({
        operationId: "spatial.resample",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms48-store",
        projectId: "proj-a",
        idempotencyKey: "res-missing-tx",
        input: { source: srcVol.ref, targetGridArtifact: otherFrameVol.ref },
      }),
    ).rejects.toMatchObject({ code: "SPATIAL_MISMATCH" })

    // 2. Non-label-preserving linear interpolation on binary segmentation rejected BEFORE enqueue
    await expect(
      registry.execute({
        operationId: "spatial.resample",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms48-store",
        projectId: "proj-a",
        idempotencyKey: "res-bad-mask-interp",
        input: {
          source: srcSeg.ref,
          targetGridArtifact: tgtVol.ref,
          interpolation: "linear",
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })

    // 3. Resample segmentation onto tgtVol -> NEW immutable revision, original untouched!
    const origSegBefore = store.getRevision(srcSeg.ref)!
    const segJob = await registry.execute({
      operationId: "spatial.resample",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms48-store",
      projectId: "proj-a",
      idempotencyKey: "res-seg-idem-1",
      input: {
        source: srcSeg.ref,
        targetGridArtifact: tgtVol.ref,
        interpolation: "nearest",
      },
    })
    expect(segJob.kind).toBe("job")
    await registry.waitForAllJobs()
    const doneSegJob = store.getJob(segJob.kind === "job" ? segJob.job.jobId : "")!
    expect(doneSegJob.status).toBe("succeeded")
    const resampledSegOut = SpatialResampleOutputSchema.parse(doneSegJob.result)
    expect(resampledSegOut.output.id).not.toBe(srcSeg.ref.id)
    expect(resampledSegOut.segmentationSummary?.approvedHead).toBeNull()

    // Verify source_edges recorded & original source revision untouched
    const newSegRev = store.getRevision(resampledSegOut.output)!
    expect(newSegRev.sources).toEqual([srcSeg.ref, tgtVol.ref])
    const parsedNewSeg = SegmentationPayloadSchema.parse(newSegRev.payload)
    expect(parsedNewSeg.approvedHead).toBeNull()
    expect(parsedNewSeg.targetVolume).toEqual(tgtVol.ref)

    const origSegAfter = store.getRevision(srcSeg.ref)!
    expect(origSegAfter.contentSha256).toBe(origSegBefore.contentSha256)
    expect(origSegAfter.payload).toEqual(origSegBefore.payload)

    // 4. D03 auth-before-idempotency: read-only principal & cross-project source/target rejected 403 even on reused key!
    await expect(
      registry.execute({
        operationId: "spatial.resample",
        principal: READONLY_PRINCIPAL,
        workspaceId: "ws-ms48-store",
        projectId: "proj-a",
        idempotencyKey: "res-seg-idem-1",
        input: {
          source: srcSeg.ref,
          targetGridArtifact: tgtVol.ref,
          interpolation: "nearest",
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      registry.execute({
        operationId: "spatial.resample",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms48-store",
        projectId: "proj-a",
        idempotencyKey: "res-seg-idem-1",
        input: {
          source: secretVol.ref,
          targetGridArtifact: tgtVol.ref,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      registry.execute({
        operationId: "spatial.resample",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms48-store",
        projectId: "proj-a",
        idempotencyKey: "res-seg-idem-1",
        input: {
          source: srcSeg.ref,
          targetGridArtifact: secretVol.ref,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 5. Volume resample publishes NEW immutable volume@rev with default outsideValue -1024 HU
    const volJob = await registry.execute({
      operationId: "spatial.resample",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms48-store",
      projectId: "proj-a",
      idempotencyKey: "res-vol-idem-1",
      input: {
        source: srcVol.ref,
        targetGrid: tgtGrid,
        interpolation: "linear",
      },
    })
    await registry.waitForAllJobs()
    const doneVolJob = store.getJob(volJob.kind === "job" ? volJob.job.jobId : "")!
    expect(doneVolJob.status).toBe("succeeded")
    const resampledVolOut = SpatialResampleOutputSchema.parse(doneVolJob.result)
    expect(resampledVolOut.outsideValue).toBe(-1024)
    expect(resampledVolOut.outputKind).toBe("volume")
    const newVolRev = store.getRevision(resampledVolOut.output)!
    expect(newVolRev.sources).toEqual([srcVol.ref])
    expect(VolumePayloadSchema.parse(newVolRev.payload).grid.dimensionsXYZ).toEqual([
      8, 8, 8,
    ])
  })

  it("validates spatial.transformPoint cross-frame rejection and artifact frame conflict", async () => {
    const { store, registry } = setupHarness()
    const volA = seedVolume(store, {
      artifactId: "vol-tx-a",
      projectId: "proj-a",
      grid: makeRegularGrid({ frameId: "frame-alpha" }),
    })
    const volB = seedVolume(store, {
      artifactId: "vol-tx-b",
      projectId: "proj-a",
      grid: makeRegularGrid({ frameId: "frame-beta" }),
    })

    // Missing cross-frame transform rejected with SPATIAL_MISMATCH
    await expect(
      registry.execute({
        operationId: "spatial.transformPoint",
        principal: READONLY_PRINCIPAL,
        workspaceId: "ws-ms48-store",
        projectId: "proj-a",
        input: {
          points: [[1, 2, 3]],
          sourceArtifact: volA.ref,
          targetArtifact: volB.ref,
          transforms: [],
        },
      }),
    ).rejects.toMatchObject({ code: "SPATIAL_MISMATCH" })

    // Declared frameId conflicting with pinned artifact rejected with SPATIAL_MISMATCH
    await expect(
      registry.execute({
        operationId: "spatial.transformPoint",
        principal: READONLY_PRINCIPAL,
        workspaceId: "ws-ms48-store",
        projectId: "proj-a",
        input: {
          points: [[1, 2, 3]],
          sourceArtifact: volA.ref,
          sourceFrameId: "frame-wrong",
          targetArtifact: volB.ref,
          transforms: [{ matrix: [1, 0, 0, 5, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }],
        },
      }),
    ).rejects.toMatchObject({ code: "SPATIAL_MISMATCH" })

    // Valid transformPoint succeeds for read-only principal
    const txRes = await registry.execute({
      operationId: "spatial.transformPoint",
      principal: READONLY_PRINCIPAL,
      workspaceId: "ws-ms48-store",
      projectId: "proj-a",
      input: {
        points: [[1, 2, 3]],
        sourceArtifact: volA.ref,
        targetArtifact: volB.ref,
        direction: "source-to-target",
        transforms: [{ matrix: [1, 0, 0, 5, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }],
      },
    })
    const txOut = SpatialTransformPointOutputSchema.parse(
      txRes.kind === "sync" ? txRes.response.data : null,
    )
    expect(txOut.sourceFrameId).toBe("frame-alpha")
    expect(txOut.targetFrameId).toBe("frame-beta")
    expect(txOut.transformedPoints).toEqual([[6, 2, 3]])
  })
})
