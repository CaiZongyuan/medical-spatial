import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  AI_CONFIGURE_MODELS_OP_ID,
  AI_LIST_MODELS_OP_ID,
  ALGORITHM_SUBMIT_OP_ID,
  AlgorithmSubmitResultOutputSchema,
  type AuthPrincipal,
  MASK_CHECKPOINT_ENCODING_VERSION,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SegmentationPayloadSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  type AlgorithmGatewayWorkerAdapter,
  CURRENT_STORE_SCHEMA_VERSION,
  CoreStoreError,
  OperationRegistry,
  WorkspaceStore,
  createUploadSession,
  registerDefaultCoreOperations,
  sha256Bytes,
  sha256CanonicalJson,
  stageUploadFileFromStream,
} from "../src/index.js"

const tempDirs: string[] = []
const openStores: WorkspaceStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sampleGrid() {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      schemaVersion: SCHEMA_VERSION,
      kind: "patient" as const,
      frameId: "frame-b5-lps",
      dicomFrameOfReferenceUID: "1.2.840.10008.99.5.1",
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [4, 4, 2] as [number, number, number],
    voxelToWorld: [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest" as const,
    dtype: "int16" as const,
  }
}

function makePrincipal(overrides?: Partial<AuthPrincipal>): AuthPrincipal {
  return {
    schemaVersion: SCHEMA_VERSION,
    actorId: "clinician-b5",
    actorType: "human",
    principalKind: "cli",
    allowedWorkspaces: ["ws-multi-seg"],
    allowedProjects: ["*"],
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.PROJECT_READ,
      SERVICE_PERMISSIONS.PROJECT_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      SERVICE_PERMISSIONS.ASSET_READ,
    ],
    ...overrides,
  }
}

/**
 * Deterministic in-process worker adapter for Core unit tests of algorithm.applyMaskSet
 * (real Python Spatial Worker end-to-end tests live in apps/server/tests/ai-operations-api.test.ts).
 */
function makeDeterministicMaskSetWorkerAdapter(): AlgorithmGatewayWorkerAdapter {
  return {
    async executeAlgorithmReadRoi() {
      throw new Error("not used in this test")
    },
    async executeAlgorithmApplyMask() {
      throw new Error("not used in this test")
    },
    async executeAlgorithmApplyMaskSet(req) {
      const [nx, ny, nz] = req.targetGrid.dimensionsXYZ
      const emptyTok = sha256Bytes(Buffer.from(`empty-slice\0${ny}x${nx}`, "ascii"))
      const stagedSegments = []
      const deltas = []
      const masksById = new Map<string, Uint8Array | null>()
      let totalUploadBytes = 0
      const uploadDigests: Array<{ segmentId: string; sha256: string; byteLength: number }> = []

      for (const seg of req.segments) {
        let mask: Uint8Array | null = null
        if (!seg.empty && seg.stagedUploadFilePath) {
          const bytes = new Uint8Array(readFileSync(seg.stagedUploadFilePath))
          totalUploadBytes += bytes.byteLength
          uploadDigests.push({
            segmentId: seg.targetSegmentId,
            sha256: sha256Bytes(bytes),
            byteLength: bytes.byteLength,
          })
          mask = bytes
        }
        const voxelCount = mask ? mask.reduce((acc, v) => acc + (v !== 0 ? 1 : 0), 0) : 0
        const isEmpty = voxelCount === 0
        masksById.set(seg.targetSegmentId, isEmpty ? null : mask)

        const sliceDigests = Array.from({ length: nz }, (_, z) => {
          if (isEmpty || !mask) return emptyTok
          const start = z * nx * ny
          const slice = mask.subarray(start, start + nx * ny)
          return slice.some((v) => v !== 0) ? sha256Bytes(slice) : emptyTok
        })
        const nonEmptySlices = sliceDigests
          .map((d, z) => (d !== emptyTok ? z : -1))
          .filter((z) => z >= 0)
        const logicalMaskSha256 = sha256CanonicalJson({
          version: 1,
          dimensionsXYZ: [nx, ny, nz],
          sliceDigests,
        })
        const objectDigestSha256 = sha256CanonicalJson({
          version: 1,
          grid: req.targetGrid,
          segmentId: seg.targetSegmentId,
          segmentNumber: seg.targetSegmentNumber,
          label: seg.targetSegmentLabel,
          segmentedPropertyCategory: null,
          segmentedPropertyType: null,
          sliceDigestsSha256: sliceDigests,
        })

        let ckptFile: string | null = null
        let ckptSha: string | null = null
        let ckptLen = 0
        if (!isEmpty && mask) {
          ckptFile = `alg-mask-${seg.targetSegmentId}.ckpt.zst`
          const ckptPath = resolve(req.outputDir, ckptFile)
          writeFileSync(ckptPath, mask)
          ckptSha = sha256Bytes(mask)
          ckptLen = mask.byteLength
        }

        const bboxIjk: [number, number, number, number, number, number] | null = isEmpty
          ? null
          : [0, nx, 0, ny, 0, nz]
        stagedSegments.push({
          segmentId: seg.targetSegmentId,
          segmentNumber: seg.targetSegmentNumber,
          label: seg.targetSegmentLabel,
          voxelCount,
          volumeMm3: voxelCount,
          volumeMl: voxelCount / 1000,
          bboxIjk,
          nonEmptySlices,
          nonEmptySliceCount: nonEmptySlices.length,
          sliceDigestsSha256: sliceDigests,
          logicalMaskSha256,
          objectDigestSha256,
          checkpointManifest: {
            schemaVersion: SCHEMA_VERSION,
            encodingVersion: MASK_CHECKPOINT_ENCODING_VERSION,
            codec: "zstd" as const,
            compressionLevel: 3,
            chunkDepthZ: 16,
            segmentNumber: seg.targetSegmentNumber,
            segmentLabel: seg.targetSegmentLabel,
            referenceGrid: req.targetGrid,
            empty: isEmpty,
            bboxXYZ: bboxIjk,
            localDimsXYZ: isEmpty ? ([0, 0, 0] as [number, number, number]) : ([nx, ny, nz] as [number, number, number]),
            rowStrideBytes: isEmpty ? 0 : Math.ceil(nx / 8),
            voxelCount,
            logicalMaskSha256,
            payloadByteLength: ckptLen,
            indexByteLength: isEmpty ? 0 : 128,
            chunks:
              isEmpty || !ckptSha
                ? []
                : [
                    {
                      chunkIndex: 0,
                      localZStart: 0,
                      localZEnd: nz,
                      globalZStart: 0,
                      globalZEnd: nz,
                      byteOffset: 0,
                      compressedByteLength: ckptLen,
                      uncompressedByteLength: nz * ny * Math.ceil(nx / 8),
                      compressedSha256: ckptSha,
                      uncompressedSha256: ckptSha,
                    },
                  ],
          },
          stagedCheckpointFileName: ckptFile,
          stagedCheckpointSha256: ckptSha,
          stagedCheckpointByteLength: ckptLen,
        })

        deltas.push({
          segmentId: seg.targetSegmentId,
          segmentNumber: seg.targetSegmentNumber,
          label: seg.targetSegmentLabel,
          beforeVoxelCount: 0,
          afterVoxelCount: voxelCount,
          addedVoxelCount: voxelCount,
          removedVoxelCount: 0,
          changedVoxelCount: voxelCount,
          netDeltaVoxels: voxelCount,
          beforeVolumeMm3: 0,
          afterVolumeMm3: voxelCount,
          afterVolumeMl: voxelCount / 1000,
          actualChangedBboxIjk: bboxIjk,
          changedSlices: nonEmptySlices,
          outOfRoiChangedVoxelCount: 0,
          logicalMaskSha256,
          objectDigestSha256,
          isNoOp: voxelCount === 0,
        })
      }

      const overlapSummary = []
      for (let i = 0; i < stagedSegments.length; i += 1) {
        const a = stagedSegments[i]!
        const ma = masksById.get(a.segmentId)
        if (!ma) continue
        for (let j = i + 1; j < stagedSegments.length; j += 1) {
          const b = stagedSegments[j]!
          const mb = masksById.get(b.segmentId)
          if (!mb) continue
          let ov = 0
          for (let k = 0; k < ma.length; k += 1) {
            if (ma[k] !== 0 && mb[k] !== 0) ov += 1
          }
          if (ov > 0) {
            overlapSummary.push({
              segmentIds: [a.segmentId, b.segmentId] as [string, string],
              segmentNumbers: [a.segmentNumber, b.segmentNumber] as [number, number],
              segmentLabels: [a.label, b.label] as [string, string],
              overlapVoxelCount: ov,
              overlapVolumeMm3: ov,
              overlapVolumeMl: ov / 1000,
              relation:
                ov === a.voxelCount && ov === b.voxelCount
                  ? ("identical" as const)
                  : ov === b.voxelCount
                    ? ("a_contains_b" as const)
                    : ov === a.voxelCount
                      ? ("b_contains_a" as const)
                      : ("partial_overlap" as const),
            })
          }
        }
      }

      const nonEmptyCount = stagedSegments.filter((s) => s.voxelCount > 0).length
      const predictionStatus =
        nonEmptyCount === 0
          ? ("empty" as const)
          : nonEmptyCount < stagedSegments.length
            ? ("partial-empty" as const)
            : ("ok" as const)

      return {
        ok: true,
        result: {
          schemaVersion: SCHEMA_VERSION,
          predictionStatus,
          totalMeasuredUploadByteLength: totalUploadBytes,
          combinedUploadDigestSha256:
            uploadDigests.length > 0
              ? sha256CanonicalJson({ version: 1, uploads: uploadDigests })
              : null,
          stagedSegments,
          deltas,
          overlapSummary,
        },
      }
    },
  }
}

async function waitForJobTerminal(store: WorkspaceStore, jobId: string) {
  for (let i = 0; i < 120; i += 1) {
    const job = store.getJob(jobId)
    if (
      job &&
      (job.status === "succeeded" ||
        job.status === "failed" ||
        job.status === "cancelled")
    ) {
      return job
    }
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for job ${jobId}`)
}

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()!.close()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("Core SQLite Migration v12 (ai_model_configs) & Multi-Segment algorithm.submitResult (B5)", () => {
  it.each([1, 7, 9, 10, 11])(
    "migrates cleanly from v%i -> v12 preserving prior projects/revisions/jobs and enabling ai_model_configs",
    (fromVersion) => {
      const wsDir = makeTempDir(`ms-core-v${fromVersion}-to-v12-`)
      const legacy = WorkspaceStore.open({
        workspaceDir: wsDir,
        workspaceId: `ws-v12-mig-${fromVersion}`,
        targetSchemaVersion: fromVersion,
      })
      let volSha = ""
      try {
        expect(legacy.getWorkspaceInfo().sqlite.schemaUserVersion).toBe(
          fromVersion,
        )
        legacy.createProject({ projectId: "proj-legacy", name: "Legacy Case" })
        const vol = legacy.putVolume({
          projectId: "proj-legacy",
          artifactId: "vol-legacy",
          name: "Legacy CT",
          actorId: "actor-legacy",
          idempotencyKey: "k-vol-legacy",
          grid: sampleGrid(),
          bytes: new Uint8Array(4 * 4 * 2 * 2),
        })
        volSha = vol.revision.contentSha256
      } finally {
        legacy.close()
      }

      const upgraded = WorkspaceStore.open({
        workspaceDir: wsDir,
        workspaceId: `ws-v12-mig-${fromVersion}`,
      })
      openStores.push(upgraded)

      expect(CURRENT_STORE_SCHEMA_VERSION).toBe(12)
      const info = upgraded.getWorkspaceInfo()
      expect(info.sqlite.schemaUserVersion).toBe(12)
      expect(info.appliedMigrations.map((m) => m.version)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
      ])
      expect(info.appliedMigrations[11]?.name).toBe("v12_ai_model_configs")

      // Prior data survived intact & FK check passes
      expect(upgraded.getRevision({ id: "vol-legacy", revision: 1 })?.contentSha256).toBe(volSha)
      const report = upgraded.verifyWorkspace()
      expect(report.ok).toBe(true)
      expect(report.foreignKeysOk).toBe(true)
      expect(report.sqliteIntegrityOk).toBe(true)

      // Default AI config works before any row exists
      const defaultCfg = upgraded.getAiModelConfig()
      expect(defaultCfg.defaultModelId).toBe("liver_vessels")
      expect(defaultCfg.gpuConcurrencyLimit).toBe(1)
      expect(defaultCfg.modelEndpoint).toBe("")
    },
  )

  it("persists ai_model_configs CRUD, enforces gpuConcurrencyLimit 1..4, and rejects local filesystem paths", () => {
    const wsDir = makeTempDir("ms-core-ai-cfg-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ai-cfg",
    })
    openStores.push(store)

    const initial = store.getAiModelConfig()
    expect(initial.defaultModelId).toBe("liver_vessels")
    expect(initial.backend).toBe("totalsegmentator")
    expect(initial.gpuConcurrencyLimit).toBe(1)

    const updated = store.upsertAiModelConfig({
      defaultModelId: "liver_lesions",
      backend: "heuristic-smoke",
      device: "cpu",
      gpuConcurrencyLimit: 2,
      autoReconstruct3d: true,
      modelEndpoint: "https://infer.hospital.local:8443/v1",
      modelPresets: {
        liver_lesions: {
          displayName: "协和肝转移灶 591 专检",
          enabled: true,
          note: "高灵敏度小病灶模型",
        },
        lung_nodules: { enabled: false },
      },
      backendLabels: {
        totalsegmentator: "院内 GPU 集群",
      },
      updatedBy: "admin-dr",
    })

    expect(updated.defaultModelId).toBe("liver_lesions")
    expect(updated.backend).toBe("heuristic-smoke")
    expect(updated.device).toBe("cpu")
    expect(updated.gpuConcurrencyLimit).toBe(2)
    expect(updated.autoReconstruct3d).toBe(true)
    expect(updated.modelEndpoint).toBe("https://infer.hospital.local:8443/v1")
    expect(updated.modelPresets.liver_lesions?.displayName).toBe(
      "协和肝转移灶 591 专检",
    )
    expect(updated.modelPresets.lung_nodules?.enabled).toBe(false)
    expect(updated.backendLabels.totalsegmentator).toBe("院内 GPU 集群")
    expect(updated.updatedBy).toBe("admin-dr")
    expect(containsLocalFilesystemPath(JSON.stringify(updated))).toBe(false)

    // Reload from disk verifies SQLite persistence
    const reloaded = store.getAiModelConfig()
    expect(reloaded).toEqual(updated)

    // Reject invalid gpuConcurrencyLimit (0 or 5)
    expect(() =>
      store.upsertAiModelConfig({ gpuConcurrencyLimit: 0 }),
    ).toThrowError(CoreStoreError)
    expect(() =>
      store.upsertAiModelConfig({ gpuConcurrencyLimit: 5 }),
    ).toThrowError(CoreStoreError)

    // Reject local paths & invalid schemes across all config fields
    const forbiddenPatches = [
      { modelEndpoint: "C:\\Users\\dr\\weights" },
      { modelEndpoint: "file:///D:/models/ts.pth" },
      { modelEndpoint: "ftp://127.0.0.1/model" },
      { modelEndpoint: "http://127.0.0.1:8080/infer?dir=/Users/dr/weights" },
      {
        modelPresets: {
          liver_lesions: { displayName: "Model at /home/dr/weights" },
        },
      },
      {
        modelPresets: {
          liver_lesions: { note: "Loaded from D:\\hospital\\weights" },
        },
      },
      { backendLabels: { http: "Server at /mnt/c/Users/secret" } },
    ]
    for (const patch of forbiddenPatches) {
      expect(
        () => store.upsertAiModelConfig(patch),
        `Expected path-leak rejection for ${JSON.stringify(patch)}`,
      ).toThrowError(CoreStoreError)
    }
  })

  it("atomically submits multi-segment derived-segmentation-set with pairwise overlaps, legal empty predictions (case0007), and separated callerDeclared vs coreMeasured provenance", async () => {
    const wsDir = makeTempDir("ms-core-multi-seg-submit-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-multi-seg",
    })
    openStores.push(store)

    store.createProject({ projectId: "proj-crlm", name: "CRLM Study" })
    const grid = sampleGrid()
    const volRes = store.putVolume({
      projectId: "proj-crlm",
      artifactId: "vol-ct",
      name: "Liver CT",
      actorId: "clinician-b5",
      idempotencyKey: "put-vol-ct",
      grid,
      bytes: new Uint8Array(4 * 4 * 2 * 2),
    })
    const volRef = { id: volRes.revision.id, revision: volRes.revision.revision }
    const volDigest = volRes.revision.assets[0]!.sha256

    const registry = registerDefaultCoreOperations(
      new OperationRegistry({
        resolveStore: () => store,
        listWorkspaceIds: () => ["ws-multi-seg"],
      }),
      {
        workerAdapter: {
          executeProbeCompute: async () => {
            throw new Error("unused")
          },
          ...makeDeterministicMaskSetWorkerAdapter(),
        },
      },
    )
    const principal = makePrincipal()

    // Stage 2 overlapping binary masks in a scoped upload session
    const uploadSession = createUploadSession(store, {
      projectId: "proj-crlm",
      actorId: principal.actorId,
    })

    const toStream = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes)
          controller.close()
        },
      })

    // 4x4x2 = 32 voxels: segA occupies voxels 0..9 (10 voxels), segB occupies voxels 5..14 (10 voxels) -> 5 voxels overlap!
    const maskA = new Uint8Array(32)
    maskA.fill(1, 0, 10)
    const maskB = new Uint8Array(32)
    maskB.fill(1, 5, 15)

    const stagedA = await stageUploadFileFromStream(store, {
      uploadSessionId: uploadSession.uploadSessionId,
      fileName: "liver.u8.bin",
      mediaType: "application/octet-stream",
      stream: toStream(maskA),
      expectedContentLength: maskA.byteLength,
    })
    const stagedB = await stageUploadFileFromStream(store, {
      uploadSessionId: uploadSession.uploadSessionId,
      fileName: "tumor.u8.bin",
      mediaType: "application/octet-stream",
      stream: toStream(maskB),
      expectedContentLength: maskB.byteLength,
    })

    const fakeWeightsSha = "a".repeat(64)

    // 1. Multi-segment with 2 overlapping non-empty segments + 1 legal empty segment -> predictionStatus="partial-empty"
    const partialRes = await registry.execute({
      operationId: ALGORITHM_SUBMIT_OP_ID,
      workspaceId: "ws-multi-seg",
      projectId: "proj-crlm",
      principal,
      idempotencyKey: "k-submit-partial-empty",
      input: {
        resultType: "derived-segmentation-set",
        declaredAlgorithm: {
          algorithmName: "TotalSegmentator",
          algorithmVersion: "2.14.0",
          environment: "uv-python-cuda12",
          modelId: "liver_fast",
          modelVersion: "2.14.0",
          weightsSha256: fakeWeightsSha,
          device: "cuda:0",
          durationMs: 1420,
          parameters: { fast: true, datasets: ["297", "008"] },
        },
        declaredInputs: {
          sourceVolume: volRef,
          sourceVolumeDigestSha256: volDigest,
        },
        targetGrid: grid,
        maskSetPayload: {
          segments: [
            {
              targetSegmentId: "pred-liver",
              targetSegmentNumber: 1,
              targetSegmentLabel: "AI Liver",
              upload: {
                uploadSessionId: uploadSession.uploadSessionId,
                fileName: "liver.u8.bin",
                expectedSha256: stagedA.file.sha256,
                expectedByteLength: stagedA.file.byteLength,
              },
              dimensionsXYZ: [4, 4, 2],
            },
            {
              targetSegmentId: "pred-vessels",
              targetSegmentNumber: 2,
              targetSegmentLabel: "AI Vessels",
              upload: {
                uploadSessionId: uploadSession.uploadSessionId,
                fileName: "tumor.u8.bin",
                expectedSha256: stagedB.file.sha256,
                expectedByteLength: stagedB.file.byteLength,
              },
              dimensionsXYZ: [4, 4, 2],
            },
            {
              targetSegmentId: "pred-tumor",
              targetSegmentNumber: 3,
              targetSegmentLabel: "AI Tumor",
              empty: true,
            },
          ],
        },
        name: "AI Liver Fast Candidate",
      },
    })
    expect(partialRes.kind).toBe("job")
    if (partialRes.kind !== "job") return

    const partialJob = await waitForJobTerminal(store, partialRes.job.jobId)
    expect(partialJob.error).toBeNull()
    expect(partialJob.status).toBe("succeeded")

    const partialOut = AlgorithmSubmitResultOutputSchema.parse(partialJob.result)
    expect(partialOut.resultType).toBe("derived-segmentation-set")
    expect(partialOut.predictionStatus).toBe("partial-empty")
    expect(partialOut.maskSetDeltas).toHaveLength(3)
    expect(partialOut.overlapSummary).toHaveLength(1)
    expect(partialOut.overlapSummary![0]!.overlapVoxelCount).toBe(5)
    expect(partialOut.overlapSummary![0]!.relation).toBe("partial_overlap")

    // Verify strict separation between callerDeclared vs coreMeasured provenance
    const prov = partialOut.externalAlgorithmProvenance
    expect(prov.callerDeclared.modelId).toBe("liver_fast")
    expect(prov.callerDeclared.weightsSha256).toBe(fakeWeightsSha)
    expect(prov.callerDeclared.device).toBe("cuda:0")
    expect(prov.callerDeclared.durationMs).toBe(1420)
    expect(prov.coreMeasured.predictionStatus).toBe("partial-empty")
    expect(prov.coreMeasured.segmentCount).toBe(3)
    expect(prov.coreMeasured.nonEmptySegmentCount).toBe(2)
    expect(prov.coreMeasured.emptySegmentCount).toBe(1)
    expect(prov.coreMeasured.overlapPairCount).toBe(1)
    expect(prov.coreMeasured.segmentSummaries?.find((s) => s.segmentId === "pred-tumor")).toMatchObject({
      empty: true,
      voxelCount: 0,
      bboxIjk: null,
    })

    // Committed segmentation revision preserves all 3 segments cleanly (never approved automatically!)
    const segRev = store.getRevision(partialOut.segmentation!)
    const segPayload = SegmentationPayloadSchema.parse(segRev?.payload)
    expect(segPayload.segmentCount).toBe(3)
    expect(segPayload.approvedHead).toBeNull()
    expect(segPayload.segments.find((s) => s.segmentId === "pred-tumor")?.voxelCount).toBe(0)
    expect(segPayload.segments.find((s) => s.segmentId === "pred-tumor")?.checkpointAsset).toBeNull()

    // 2. Legal all-empty 0-voxel prediction (case0007 crash fix!) -> predictionStatus="empty"
    const emptyRes = await registry.execute({
      operationId: ALGORITHM_SUBMIT_OP_ID,
      workspaceId: "ws-multi-seg",
      projectId: "proj-crlm",
      principal,
      idempotencyKey: "k-submit-case0007-empty",
      input: {
        resultType: "derived-segmentation-set",
        declaredAlgorithm: {
          algorithmName: "TotalSegmentator",
          algorithmVersion: "2.14.0",
          environment: "uv-python-cpu",
          modelId: "liver_vessels",
          device: "cpu",
          durationMs: 320,
          parameters: { case: "case0007" },
        },
        declaredInputs: {
          sourceVolume: volRef,
          sourceVolumeDigestSha256: volDigest,
        },
        targetGrid: grid,
        maskSetPayload: {
          segments: [
            {
              targetSegmentId: "pred-vessels",
              targetSegmentNumber: 1,
              targetSegmentLabel: "AI Liver Vessels",
              empty: true,
            },
            {
              targetSegmentId: "pred-tumor",
              targetSegmentNumber: 2,
              targetSegmentLabel: "AI Liver Tumor",
              empty: true,
            },
          ],
        },
        name: "AI 008 case0007 (0 lesions)",
      },
    })
    expect(emptyRes.kind).toBe("job")
    if (emptyRes.kind !== "job") return

    const emptyJob = await waitForJobTerminal(store, emptyRes.job.jobId)
    expect(emptyJob.status).toBe("succeeded")
    const emptyOut = AlgorithmSubmitResultOutputSchema.parse(emptyJob.result)
    expect(emptyOut.predictionStatus).toBe("empty")
    expect(emptyOut.externalAlgorithmProvenance.coreMeasured.nonEmptySegmentCount).toBe(0)
    expect(emptyOut.externalAlgorithmProvenance.coreMeasured.emptySegmentCount).toBe(2)
    expect(emptyOut.overlapSummary).toEqual([])
    expect(containsLocalFilesystemPath(JSON.stringify(emptyOut))).toBe(false)

    // Verify canonical objectDigestSha256 parity with Python seg_import.py via Core's own buildEmptyStagedSegmentResult (HV-8)
    const noWorkerRegistry = registerDefaultCoreOperations(
      new OperationRegistry({
        resolveStore: () => store,
        listWorkspaceIds: () => ["ws-multi-seg"],
      }),
    )
    const coreEmptyRes = await noWorkerRegistry.execute({
      operationId: ALGORITHM_SUBMIT_OP_ID,
      workspaceId: "ws-multi-seg",
      projectId: "proj-crlm",
      principal,
      idempotencyKey: "k-submit-core-empty-hv8",
      input: {
        resultType: "derived-segmentation-set",
        declaredAlgorithm: {
          algorithmName: "TotalSegmentator",
          algorithmVersion: "2.14.0",
          environment: "uv-python-cpu",
          modelId: "liver_vessels",
          device: "cpu",
          durationMs: 210,
          parameters: { case: "case0007-core-path" },
        },
        declaredInputs: {
          sourceVolume: volRef,
          sourceVolumeDigestSha256: volDigest,
        },
        targetGrid: grid,
        maskSetPayload: {
          segments: [
            {
              targetSegmentId: "pred-vessels",
              targetSegmentNumber: 1,
              targetSegmentLabel: "AI Liver Vessels",
              empty: true,
            },
          ],
        },
        name: "AI 008 case0007 Core Empty Path",
      },
    })
    expect(coreEmptyRes.kind).toBe("job")
    if (coreEmptyRes.kind !== "job") return
    const coreEmptyJob = await waitForJobTerminal(store, coreEmptyRes.job.jobId)
    expect(coreEmptyJob.status).toBe("succeeded")
    const coreEmptyOut = AlgorithmSubmitResultOutputSchema.parse(coreEmptyJob.result)

    const emptySegRev = store.getRevision(coreEmptyOut.segmentation!)
    expect(emptySegRev).not.toBeNull()
    const emptySegPayload = SegmentationPayloadSchema.parse(emptySegRev!.payload)
    const [nx, ny, nz] = grid.dimensionsXYZ
    const expectedEmptySliceTok = sha256Bytes(
      Buffer.from(`empty-slice\0${ny}x${nx}`, "ascii"),
    )
    const expectedSliceDigests = Array.from({ length: nz }, () => expectedEmptySliceTok)
    const expectedObjDigest = sha256CanonicalJson({
      version: 1,
      grid,
      segmentId: "pred-vessels",
      segmentNumber: 1,
      label: "AI Liver Vessels",
      segmentedPropertyCategory: null,
      segmentedPropertyType: null,
      sliceDigestsSha256: expectedSliceDigests,
    })
    const vesselsRecord = emptySegPayload.segments.find(
      (s) => s.segmentId === "pred-vessels",
    )
    expect(vesselsRecord?.objectDigestSha256).toBe(expectedObjDigest)

    // 3. Core ai.listModels & ai.configureModels enforce RBAC & expose Dataset 591
    const listRes = await registry.execute({
      operationId: AI_LIST_MODELS_OP_ID,
      workspaceId: "ws-multi-seg",
      principal,
      input: {},
    })
    expect(listRes.kind).toBe("sync")
    if (listRes.kind === "sync") {
      const data = listRes.response.data as { models: Array<{ id: string; requiredDatasets: Array<{ taskId: number }> }> }
      expect(data.models.some((m) => m.id === "liver_lesions" && m.requiredDatasets.some((d) => d.taskId === 591))).toBe(true)
      expect(data.models.find((m) => m.id === "liver_fast")?.requiredDatasets.map((d) => d.taskId)).toEqual([297, 8])
      expect(data.models.find((m) => m.id === "liver_segments")?.requiredDatasets.map((d) => d.taskId)).toEqual([297, 8, 570])
    }

    // Read-only principal, AI worker child token, and segment-restricted principal MUST be rejected on ai.configureModels!
    const readOnlyPrincipal = makePrincipal({
      actorId: "viewer-readonly",
      permissions: [SERVICE_PERMISSIONS.WORKSPACE_READ],
    })
    await expect(
      registry.execute({
        operationId: AI_CONFIGURE_MODELS_OP_ID,
        workspaceId: "ws-multi-seg",
        principal: readOnlyPrincipal,
        idempotencyKey: "k-ro-cfg",
        input: { defaultModelId: "liver_lesions" },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    const aiChildPrincipal = makePrincipal({
      actorId: "ai-worker-child-abc123",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      ],
    })
    await expect(
      registry.execute({
        operationId: AI_CONFIGURE_MODELS_OP_ID,
        workspaceId: "ws-multi-seg",
        principal: aiChildPrincipal,
        idempotencyKey: "k-child-cfg",
        input: { defaultModelId: "liver_lesions" },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
  })
})
