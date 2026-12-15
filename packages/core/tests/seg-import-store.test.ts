import { createHash } from "node:crypto"
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  type AuthPrincipal,
  CtVolumePayloadSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  type WorkerSegImportData,
  type WorkerSegReadMaskData,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  CoreStoreError,
  OperationRegistry,
  type StoreFaultHooks,
  WorkspaceStore,
  assetDiskPath,
  assetIdFromSha256,
  registerDefaultCoreOperations,
  resolveAuthorizedImportFilePath,
} from "../src/index.js"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha256Buf(buf: Buffer | Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex")
}

function makePrincipal(overrides?: Partial<AuthPrincipal>): AuthPrincipal {
  return {
    schemaVersion: SCHEMA_VERSION,
    actorId: "actor-ms13",
    principalKind: "cli",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      SERVICE_PERMISSIONS.ASSET_READ,
    ],
    allowedWorkspaces: ["ws-ms13-core"],
    allowedProjects: ["ws-ms13-core:proj-a"],
    ...overrides,
  }
}

function seedPinnedCt(store: WorkspaceStore, projectId: string): {
  volumeRef: { id: string; revision: number }
  ctAssetId: string
  ctBytes: Uint8Array
} {
  const ctBytes = new Uint8Array(4 * 4 * 2 * 2) // 4x4x2 int16 = 64 bytes
  const rawSlice0 = Buffer.from("raw-ct-slice-0")
  const rawSlice1 = Buffer.from("raw-ct-slice-1")
  const rawAsset0Sha = sha256Buf(rawSlice0)
  const rawAsset1Sha = sha256Buf(rawSlice1)

  const grid = {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient" as const,
      frameId: "dicom-for:1.2.3.4.5",
      dicomFrameOfReferenceUID: "1.2.3.4.5",
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [4, 4, 2] as [number, number, number],
    voxelToWorld: [
      1, 0, 0, -10,
      0, 1, 0, -20,
      0, 0, 1.5, -30,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center" as const,
    storageOrder: "x-fastest" as const,
    dtype: "int16" as const,
  }

  const ctPayload = CtVolumePayloadSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    kind: "volume",
    studyRef: { id: "stu-seed", revision: 1 },
    grid,
    regularGrid: grid,
    arrayDescriptor: {
      schemaVersion: SCHEMA_VERSION,
      memoryOrder: "zyx",
      storageOrder: "x-fastest",
      endianness: "little",
      shapeZYX: [2, 4, 4],
      dtype: "int16",
      byteLength: ctBytes.byteLength,
    },
    computeAssetId: `asset-${sha256Buf(ctBytes)}`,
    ctRawBinarySha256: sha256Buf(ctBytes),
    sourceSeriesDigestSha256: sha256Buf(Buffer.from("series-seed")),
    studyInstanceUid: "1.2.3.100",
    seriesInstanceUid: "1.2.3.200",
    frameOfReferenceUid: "1.2.3.4.5",
    modality: "CT",
    transferSyntaxUid: "1.2.840.10008.1.2.1",
    rescaleUniform: true,
    rescaleSlope: 1,
    rescaleIntercept: -1024,
    intensityUnit: "HU",
    huRange: { min: -1024, max: 0 },
    displayWindowLevelAppliedToRawSamples: false,
    physicalSliceSpacingMm: 1.5,
    sliceThicknessTagMm: 2.5,
    instanceNumberOrderRelativeToNormal: "descending",
    fovComparison: {
      originalFovBoundsLPS: { minLPS: [-10, -20, -30], maxLPS: [-7, -17, -28.5] },
      reconstructedFovBoundsLPS: { minLPS: [-10, -20, -30], maxLPS: [-7, -17, -28.5] },
      maxBoundsDiffMm: 0,
      extentMmXYZ: [3, 3, 1.5],
      matchesOriginalFov: true,
    },
    sliceRescale: [
      {
        zIndex: 0,
        sopInstanceUid: "1.2.3.200.1",
        instanceNumber: 2,
        imagePositionPatient: [-10, -20, -30],
        slope: 1,
        intercept: -1024,
        rawAssetId: `asset-${rawAsset0Sha}`,
        sourceSha256: rawAsset0Sha,
        sourceByteLength: rawSlice0.byteLength,
        sourceFileName: "s0.dcm",
      },
      {
        zIndex: 1,
        sopInstanceUid: "1.2.3.200.2",
        instanceNumber: 1,
        imagePositionPatient: [-10, -20, -28.5],
        slope: 1,
        intercept: -1024,
        rawAssetId: `asset-${rawAsset1Sha}`,
        sourceSha256: rawAsset1Sha,
        sourceByteLength: rawSlice1.byteLength,
        sourceFileName: "s1.dcm",
      },
    ],
  })

  const put = store.putArtifact({
    projectId,
    artifactId: `vol-${projectId}`,
    kind: "volume",
    name: "Seed CT",
    actorId: "actor-ms13",
    idempotencyKey: `seed-ct-${projectId}`,
    operationName: "study.import",
    bytes: ctBytes,
    mediaType: "application/octet-stream",
    assetRole: "volume-data",
    spatial: grid.spatial,
    payload: ctPayload as Record<string, unknown>,
  })
  return {
    volumeRef: { id: put.revision.id, revision: put.revision.revision },
    ctAssetId: put.revision.assets[0].assetId,
    ctBytes,
  }
}

function buildMockSegWorkerData(
  segFilePath: string,
  outputDir: string,
  targetGrid: WorkerSegImportData["regularGrid"],
): WorkerSegImportData {
  const rawSegBytes = Buffer.from("synthetic-seg-bytes")
  writeFileSync(segFilePath, rawSegBytes)
  const rawSegSha = sha256Buf(rawSegBytes)

  const ckpt1Bytes = Buffer.from("d05-zstd-checkpoint-seg-1")
  const ckpt1Sha = sha256Buf(ckpt1Bytes)
  writeFileSync(join(outputDir, "checkpoint_seg_1.d05.bin"), ckpt1Bytes)

  const slice0Sha = sha256Buf(Buffer.from("slice0-seg1"))
  const slice1Sha = sha256Buf(Buffer.from("slice1-seg1"))
  const emptySliceSha = sha256Buf(Buffer.from("empty-slice\x004x4"))
  const logical1 = sha256Buf(Buffer.from("logical-seg-1"))
  const logical2 = sha256Buf(Buffer.from("logical-seg-2"))
  const obj1 = sha256Buf(Buffer.from("obj-seg-1"))
  const obj2 = sha256Buf(Buffer.from("obj-seg-2"))

  return {
    schemaVersion: SCHEMA_VERSION,
    status: "ok",
    sourceSeg: {
      sopInstanceUid: "1.2.3.900.1",
      seriesInstanceUid: "1.2.3.900",
      studyInstanceUid: "1.2.3.100",
      frameOfReferenceUid: "1.2.3.4.5",
      transferSyntaxUid: "1.2.840.10008.1.2.1",
      segmentationType: "BINARY",
      frameCount: 2,
      sourceFileName: "seg.dcm",
      sourceSha256: rawSegSha,
      sourceByteLength: rawSegBytes.byteLength,
    },
    regularGrid: targetGrid,
    segmentCount: 2,
    segments: [
      {
        segmentId: "seg-1-liver",
        segmentNumber: 1,
        label: "Liver",
        algorithmType: "MANUAL",
        voxelCount: 6,
        volumeMm3: 9.0,
        volumeMl: 0.009,
        bboxIjk: [1, 3, 1, 3, 0, 2],
        nonEmptySlices: [0, 1],
        nonEmptySliceCount: 2,
        referencedFrameCount: 2,
        zeroFilledSliceCount: 0,
        sliceDigestsSha256: [slice0Sha, slice1Sha],
        logicalMaskSha256: logical1,
        objectDigestSha256: obj1,
        checkpointIndex: {
          schemaVersion: SCHEMA_VERSION,
          encodingVersion: 1,
          codec: "zstd",
          compressionLevel: 1,
          chunkDepthZ: 8,
          segmentNumber: 1,
          segmentLabel: "Liver",
          referenceGrid: targetGrid,
          empty: false,
          bboxXYZ: [1, 3, 1, 3, 0, 2],
          localDimsXYZ: [2, 2, 2],
          rowStrideBytes: 1,
          voxelCount: 6,
          logicalMaskSha256: logical1,
          payloadByteLength: ckpt1Bytes.byteLength,
          indexByteLength: 200,
          chunks: [
            {
              chunkIndex: 0,
              localZStart: 0,
              localZEnd: 2,
              globalZStart: 0,
              globalZEnd: 2,
              byteOffset: 0,
              compressedByteLength: ckpt1Bytes.byteLength,
              uncompressedByteLength: 4,
              compressedSha256: ckpt1Sha,
              uncompressedSha256: sha256Buf(Buffer.from([3, 3, 3, 0])),
            },
          ],
        },
        stagedCheckpointFileName: "checkpoint_seg_1.d05.bin",
        checkpointFileSha256: ckpt1Sha,
        checkpointFileByteLength: ckpt1Bytes.byteLength,
        sourceFrameCount: 2,
        sourceSopReferences: [
          {
            frameIndex: 0,
            ctSliceIndex: 0,
            referencedSopInstanceUid: "1.2.3.200.1",
            imagePositionPatient: [-10, -20, -30],
            positionErrorMm: 0,
            nonZeroVoxelCount: 4,
          },
          {
            frameIndex: 1,
            ctSliceIndex: 1,
            referencedSopInstanceUid: "1.2.3.200.2",
            imagePositionPatient: [-10, -20, -28.5],
            positionErrorMm: 0,
            nonZeroVoxelCount: 2,
          },
        ],
      },
      {
        segmentId: "seg-2-empty",
        segmentNumber: 2,
        label: "Empty",
        algorithmType: "MANUAL",
        voxelCount: 0,
        volumeMm3: 0,
        volumeMl: 0,
        bboxIjk: null,
        nonEmptySlices: [],
        nonEmptySliceCount: 0,
        referencedFrameCount: 0,
        zeroFilledSliceCount: 2,
        sliceDigestsSha256: [emptySliceSha, emptySliceSha],
        logicalMaskSha256: logical2,
        objectDigestSha256: obj2,
        checkpointIndex: {
          schemaVersion: SCHEMA_VERSION,
          encodingVersion: 1,
          codec: "zstd",
          compressionLevel: 1,
          chunkDepthZ: 8,
          segmentNumber: 2,
          segmentLabel: "Empty",
          referenceGrid: targetGrid,
          empty: true,
          bboxXYZ: null,
          localDimsXYZ: [0, 0, 0],
          rowStrideBytes: 0,
          voxelCount: 0,
          logicalMaskSha256: logical2,
          payloadByteLength: 0,
          indexByteLength: 0,
          chunks: [],
        },
        stagedCheckpointFileName: null,
        checkpointFileSha256: null,
        checkpointFileByteLength: 0,
        sourceFrameCount: 0,
        sourceSopReferences: [],
      },
    ],
    overlapSummary: [
      {
        segmentIds: ["seg-1-liver", "seg-2-empty"],
        segmentNumbers: [1, 2],
        segmentLabels: ["Liver", "Empty"],
        overlapVoxelCount: 0,
        overlapVolumeMm3: 0,
        overlapVolumeMl: 0,
        relation: "disjoint",
      },
    ],
    contentDigestSha256: sha256Buf(Buffer.from("collection-content")),
    segmentationLogicalDigestSha256: sha256Buf(Buffer.from("collection-logical")),
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("MS-13 Core store: atomic SEG publish, approvedHead=null, source_edges, failure isolation, idempotent retry & cache clear", () => {
  it("enforces allowedImportRoots for single SEG file & directory, commits atomically with approvedHead=null, survives cache clear + reopen", async () => {
    const wsDir = makeTempDir("ms13-core-ws-")
    const allowedRoot = makeTempDir("ms13-core-allowed-")
    const outsideRoot = makeTempDir("ms13-core-outside-")
    const segDir = join(allowedRoot, "seg-case")
    mkdirSync(segDir, { recursive: true })
    const segFilePath = join(segDir, "seg.dcm")
    writeFileSync(segFilePath, Buffer.from("synthetic-seg-bytes"))
    const outsideFile = join(outsideRoot, "evil.dcm")
    writeFileSync(outsideFile, Buffer.from("outside"))

    // resolveAuthorizedImportFilePath accepts both file and single-file directory, rejects outside root without path leak
    expect(resolveAuthorizedImportFilePath(segFilePath, [allowedRoot]).fileName).toBe("seg.dcm")
    expect(resolveAuthorizedImportFilePath(segDir, [allowedRoot]).fileName).toBe("seg.dcm")
    try {
      resolveAuthorizedImportFilePath(outsideFile, [allowedRoot])
      expect.unreachable("Should reject outside file")
    } catch (err) {
      expect(err).toBeInstanceOf(CoreStoreError)
      expect((err as CoreStoreError).code).toBe("PERMISSION_DENIED")
      expect(containsLocalFilesystemPath((err as CoreStoreError).message)).toBe(false)
    }

    let store: WorkspaceStore | null = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms13-core",
    })
    try {
      store.createProject({ projectId: "proj-a", name: "Project A" })
      store.createProject({ projectId: "proj-b", name: "Project B" })
      const { volumeRef, ctAssetId, ctBytes } = seedPinnedCt(store, "proj-a")
      const principal = makePrincipal()

    let faultHooks: StoreFaultHooks | undefined
    let workerFailureMode: "none" | "mismatch" = "none"
    let workerCallCount = 0

    const makeRegistry = (activeStore: WorkspaceStore) =>
      registerDefaultCoreOperations(
        new OperationRegistry({ resolveStore: () => activeStore }),
        {
          allowedImportRoots: [allowedRoot],
          getFaultHooks: () => faultHooks,
          workerAdapter: {
            executeProbeCompute: async () => ({
              ok: false,
              error: { code: "UNSUPPORTED_OPERATION", message: "unused", retryable: false },
            }),
            executeSegImport: async (req) => {
              workerCallCount += 1
              if (workerFailureMode === "mismatch") {
                return {
                  ok: false,
                  error: {
                    code: "SPATIAL_MISMATCH",
                    message: "Wrong CT SOPInstanceUID",
                    details: { reason: "DANGLING_SOURCE_SOP_REFERENCE" },
                    retryable: false,
                  },
                }
              }
              return {
                ok: true,
                result: buildMockSegWorkerData(segFilePath, req.outputDir, req.targetCt.regularGrid),
              }
            },
            executeSegReadMask: async (req): Promise<{ ok: true; result: WorkerSegReadMaskData }> => {
              const outBytes = Buffer.from([0b00000110, 0b00000110, 0, 0])
              return {
                ok: true,
                result: {
                  schemaVersion: SCHEMA_VERSION,
                  status: "ok",
                  empty: req.checkpointManifest.empty,
                  roiIjk: req.roiIjk,
                  originIjk: [req.roiIjk[0], req.roiIjk[2], req.roiIjk[4]],
                  dimensionsXYZ: [
                    req.roiIjk[1] - req.roiIjk[0],
                    req.roiIjk[3] - req.roiIjk[2],
                    req.roiIjk[5] - req.roiIjk[4],
                  ],
                  rowStrideBytes: 1,
                  encoding: req.encoding,
                  bitOrder: "little",
                  dataBase64: outBytes.toString("base64"),
                  dataSha256: sha256Buf(outBytes),
                  dataByteLength: outBytes.byteLength,
                  nonEmptyVoxelCount: req.checkpointManifest.empty ? 0 : 4,
                  decodedChunkIndices: req.checkpointManifest.empty ? [] : [0],
                  sliceDigestsSha256: [
                    {
                      zIndex: req.roiIjk[4],
                      roiDigestSha256: sha256Buf(outBytes),
                      fullSliceCanonicalDigestSha256:
                        req.expectedFullSliceDigests?.[0] ?? sha256Buf(outBytes),
                      nonEmptyVoxelCount: req.checkpointManifest.empty ? 0 : 4,
                    },
                  ],
                  physicalMapping: {
                    coordinateSystem: "LPS",
                    unit: "mm",
                    frameId: req.checkpointManifest.referenceGrid.spatial.frameId,
                    originLPS: [-10, -20, -30],
                    stepXLPS: [1, 0, 0],
                    stepYLPS: [0, 1, 0],
                    stepZLPS: [0, 0, 1.5],
                    voxelToWorld: req.checkpointManifest.referenceGrid.voxelToWorld,
                  },
                },
              }
            },
          },
        },
      )

    const registry = makeRegistry(store)

    // 1. Worker failure (SPATIAL_MISMATCH) creates ZERO segmentation artifacts and leaves CT intact
    workerFailureMode = "mismatch"
    const failedExec = await registry.execute({
      operationId: "segmentation.import",
      principal,
      workspaceId: "ws-ms13-core",
      projectId: "proj-a",
      idempotencyKey: "seg-mismatch-01",
      input: { volume: volumeRef, source: { kind: "directory", path: segFilePath } },
    })
    await registry.waitForAllJobs()
    const failedJob = registry.getJob({
      principal,
      jobId: failedExec.kind === "job" ? failedExec.response.jobId : "",
      workspaceId: "ws-ms13-core",
    })
    expect(failedJob.status).toBe("failed")
    expect(failedJob.error?.code).toBe("SPATIAL_MISMATCH")
    expect(store.listArtifacts({ projectId: "proj-a", kind: "segmentation" })).toHaveLength(0)
    expect(store.readAsset(ctAssetId).bytes).toEqual(ctBytes)
    expect(store.verifyWorkspace().ok).toBe(true)

    // 2. Simulated ENOSPC interruption fails with retryable=true & creates ZERO artifacts;
    //    retrying with the EXACT SAME idempotencyKey succeeds cleanly and creates STRICTLY 1 segmentation!
    workerFailureMode = "none"
    faultHooks = { simulateEnospc: true }
    const interruptedExec = await registry.execute({
      operationId: "segmentation.import",
      principal,
      workspaceId: "ws-ms13-core",
      projectId: "proj-a",
      idempotencyKey: "seg-retry-key-01",
      input: {
        volume: volumeRef,
        source: { kind: "directory", path: segFilePath },
        name: "Liver Reference SEG",
      },
    })
    await registry.waitForAllJobs()
    const interruptedJob = registry.getJob({
      principal,
      jobId: interruptedExec.kind === "job" ? interruptedExec.response.jobId : "",
      workspaceId: "ws-ms13-core",
    })
    expect(interruptedJob.status).toBe("failed")
    expect(interruptedJob.error?.code).toBe("LIMIT_EXCEEDED")
    expect(interruptedJob.error?.retryable).toBe(true)
    expect(store.listArtifacts({ projectId: "proj-a", kind: "segmentation" })).toHaveLength(0)
    expect(store.verifyWorkspace().ok).toBe(true)

    // Retry with SAME idempotencyKey after clearing ENOSPC fault!
    faultHooks = undefined
    const retriedExec = await registry.execute({
      operationId: "segmentation.import",
      principal,
      workspaceId: "ws-ms13-core",
      projectId: "proj-a",
      idempotencyKey: "seg-retry-key-01",
      input: {
        volume: volumeRef,
        source: { kind: "directory", path: segFilePath },
        name: "Liver Reference SEG",
      },
    })
    expect(retriedExec.kind).toBe("job")
    if (retriedExec.kind === "job") {
      expect(retriedExec.response.replayed).toBe(false)
      expect(retriedExec.response.jobId).toBe(interruptedJob.jobId)
    }
    await registry.waitForAllJobs()
    const succeededJob = registry.getJob({
      principal,
      jobId: interruptedJob.jobId,
      workspaceId: "ws-ms13-core",
    })
    expect(succeededJob.error).toBeNull()
    expect(succeededJob.status).toBe("succeeded")
    const segsAfterRetry = store.listArtifacts({ projectId: "proj-a", kind: "segmentation" })
    expect(segsAfterRetry).toHaveLength(1)
    const segArtifact = segsAfterRetry[0]
    expect(segArtifact.approvedRevision).toBeNull()
    expect(store.getApprovedHead(segArtifact.id)).toBeNull()

    // Check source_edges link segmentation@1 -> pinned volume@1
    const segRev = store.getRevision({ id: segArtifact.id, revision: 1 })!
    expect(segRev.sources).toEqual([volumeRef])
    expect(segRev.assetBindings.map((b) => b.role).sort()).toEqual([
      "mask-checkpoint.seg-1-liver",
      "source-seg",
    ])

    // 3. Repeating succeeded idempotencyKey returns replayed=true without invoking worker again
    const callsBeforeReplay = workerCallCount
    const replayExec = await registry.execute({
      operationId: "segmentation.import",
      principal,
      workspaceId: "ws-ms13-core",
      projectId: "proj-a",
      idempotencyKey: "seg-retry-key-01",
      input: {
        volume: volumeRef,
        source: { kind: "directory", path: segFilePath },
        name: "Liver Reference SEG",
      },
    })
    expect(replayExec.kind === "job" && replayExec.response.replayed).toBe(true)
    expect(workerCallCount).toBe(callsBeforeReplay)
    expect(store.listArtifacts({ projectId: "proj-a", kind: "segmentation" })).toHaveLength(1)

    // 4. Reusing succeeded idempotencyKey with different input -> IDEMPOTENCY_CONFLICT
    await expect(
      registry.execute({
        operationId: "segmentation.import",
        principal,
        workspaceId: "ws-ms13-core",
        projectId: "proj-a",
        idempotencyKey: "seg-retry-key-01",
        input: {
          volume: volumeRef,
          source: { kind: "directory", path: segFilePath },
          name: "Different Name",
        },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })

    // 4b. D03 Step 1 regression: whitespace-only source.path + unauthorized source.directoryPath
    //     against an EXISTING idempotencyKey MUST fail immediately with PERMISSION_DENIED
    //     (never bypassing assertAuthorized into IDEMPOTENCY_CONFLICT!) and zero path leaks.
    try {
      await registry.execute({
        operationId: "segmentation.import",
        principal,
        workspaceId: "ws-ms13-core",
        projectId: "proj-a",
        idempotencyKey: "seg-retry-key-01",
        input: {
          volume: volumeRef,
          source: {
            kind: "directory",
            path: "   ",
            directoryPath: outsideFile,
          },
          name: "Bypass Attempt",
        },
      })
      expect.unreachable("Should have rejected unauthorized directoryPath with PERMISSION_DENIED")
    } catch (err) {
      expect(err).toBeInstanceOf(CoreStoreError)
      const coreErr = err as CoreStoreError
      expect(coreErr.code).toBe("PERMISSION_DENIED")
      expect(coreErr.details?.reason).toBe("IMPORT_PATH_NOT_AUTHORIZED")
      expect(containsLocalFilesystemPath(coreErr.message)).toBe(false)
    }

    // 5. Inspect before cache clear, wipe cache/derived, close & reopen store, re-inspect & readMask
    const inspectBefore = await registry.execute({
      operationId: "segmentation.inspect",
      principal,
      workspaceId: "ws-ms13-core",
      projectId: "proj-a",
      input: { segmentation: { id: segArtifact.id, revision: 1 } },
    })
    expect(inspectBefore.kind).toBe("sync")
    const beforeData = inspectBefore.kind === "sync" ? (inspectBefore.response.data as Record<string, unknown>) : {}
    expect(beforeData.approvedHead).toBeNull()
    expect(beforeData.isApproved).toBe(false)
    expect(beforeData.referenceLabel).toBe("reference-segmentation")

    // Populate dummy derived cache and wipe it completely, then reopen store!
    writeFileSync(join(store.paths.cacheDerivedDir, "derived-preview.bin"), Buffer.from("stale-cache"))
    for (const f of readdirSync(store.paths.cacheDerivedDir)) {
      rmSync(join(store.paths.cacheDerivedDir, f), { recursive: true, force: true })
    }
    store.close()

    store = WorkspaceStore.open({ workspaceDir: wsDir, workspaceId: "ws-ms13-core" })
    expect(store.verifyWorkspace().ok).toBe(true)
    const reopenedRegistry = makeRegistry(store)

    const inspectAfter = await reopenedRegistry.execute({
      operationId: "segmentation.inspect",
      principal,
      workspaceId: "ws-ms13-core",
      projectId: "proj-a",
      input: { segmentation: { id: segArtifact.id, revision: 1 } },
    })
    expect(inspectAfter.kind).toBe("sync")
    if (inspectAfter.kind === "sync") {
      expect(inspectAfter.response.data).toEqual(beforeData)
    }

    const maskAfter = await reopenedRegistry.execute({
      operationId: "segmentation.readMask",
      principal,
      workspaceId: "ws-ms13-core",
      projectId: "proj-a",
      input: {
        segmentation: { id: segArtifact.id, revision: 1 },
        segmentId: "seg-1-liver",
        zSlice: 0,
      },
    })
    expect(maskAfter.kind).toBe("sync")
    if (maskAfter.kind === "sync") {
      const mData = maskAfter.response.data as Record<string, unknown>
      expect(mData.decodedChunkIndices).toEqual([0])
      expect(mData.nonEmptyVoxelCount).toBe(4)
    }

    store.close()
    store = null
    } finally {
      store?.close()
    }
  })

  it("clears stale job_asset_pins on in-place retry of an interrupted job so GC can reclaim unreferenced assets", () => {
    const wsDir = makeTempDir("ms13-pin-retry-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms13-pins",
    })
    try {
      store.createProject({ projectId: "proj-pins", name: "Pin Retry Test" })

      // Seed an unreferenced CAS asset A (no revision_assets binding)
      const orphanBytes = Buffer.from("transient-pinned-asset-a")
      const orphanSha = sha256Buf(orphanBytes)
      const assetA = assetIdFromSha256(orphanSha)
      const orphanDiskPath = assetDiskPath(store.paths.rootDir, orphanSha)
      mkdirSync(dirname(orphanDiskPath), { recursive: true })
      writeFileSync(orphanDiskPath, orphanBytes)

      const rawDb = new DatabaseSync(store.paths.dbPath)
      try {
        rawDb
          .prepare(
            "INSERT INTO assets (asset_id, sha256, media_type, byte_length, created_at, verified_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(
            assetA,
            orphanSha,
            "application/octet-stream",
            orphanBytes.byteLength,
            "2026-12-15T12:00:00.000Z",
            "2026-12-15T12:00:00.000Z",
          )
      } finally {
        rawDb.close()
      }

      const inputHash = sha256Buf(Buffer.from("pin-retry-input"))

      // 1. Enqueue job pinning assetA -> GC MUST protect assetA while job is active
      const first = store.enqueueOperationJob({
        projectId: "proj-pins",
        actorId: "actor-ms13",
        operationId: "segmentation.import",
        operationVersion: "1.0.0",
        idempotencyKey: "k-pin-retry-01",
        inputHash,
        pinnedAssetIds: [assetA],
      })
      expect(first.replayed).toBe(false)
      const gcWhilePinned = store.gc()
      expect(gcWhilePinned.protectedByActiveJobsCount).toBeGreaterThanOrEqual(1)
      expect(gcWhilePinned.removedAssetSha256s).not.toContain(orphanSha)

      // 2. Interrupt job with a retryable failure
      store.failJob(
        first.job.jobId,
        { code: "LIMIT_EXCEEDED", message: "ENOSPC", retryable: true },
        "actor-ms13",
      )

      // 3. Retry in-place with SAME idempotencyKey & inputHash, but pinnedAssetIds: []
      const retried = store.enqueueOperationJob({
        projectId: "proj-pins",
        actorId: "actor-ms13",
        operationId: "segmentation.import",
        operationVersion: "1.0.0",
        idempotencyKey: "k-pin-retry-01",
        inputHash,
        pinnedAssetIds: [],
      })
      expect(retried.replayed).toBe(false)
      expect(retried.job.jobId).toBe(first.job.jobId)

      // 4. Stale job_asset_pins row for assetA MUST be deleted, allowing GC to reclaim assetA!
      const gcAfterRetry = store.gc()
      expect(gcAfterRetry.protectedByActiveJobsCount).toBe(0)
      expect(gcAfterRetry.orphanAssetsRemovedCount).toBe(1)
      expect(gcAfterRetry.removedAssetSha256s).toEqual([orphanSha])
      expect(store.verifyWorkspace().ok).toBe(true)
    } finally {
      store.close()
    }
  })
})
