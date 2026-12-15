import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  type AuthPrincipal,
  MeasurementPayloadSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SPATIAL_VOLUME_ALGORITHM_ID,
  SPATIAL_VOLUME_ALGORITHM_VERSION,
  SPATIAL_VOLUME_DEFINITION,
  SPATIAL_VOLUME_TOLERANCE_MM3,
  SpatialVolumeOutputSchema,
  type WorkerSpatialVolumeData,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  CoreStoreError,
  OperationRegistry,
  type SpatialVolumeWorkerAdapter,
  type SpatialVolumeWorkerRequest,
  WorkspaceStore,
  registerDefaultCoreOperations,
  stagingDirPath,
} from "../src/index.js"

const WRITER_PRINCIPAL: AuthPrincipal = {
  schemaVersion: 1,
  actorId: "researcher-ms27",
  principalKind: "cli",
  allowedWorkspaces: ["ws-ms27-store"],
  allowedProjects: ["proj-vol"],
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
  actorId: "viewer-ms27",
  principalKind: "cli",
  allowedWorkspaces: ["ws-ms27-store"],
  allowedProjects: ["proj-vol"],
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

function makeRegularGrid(overrides?: Partial<Record<string, unknown>>) {
  return {
    schemaVersion: 1 as const,
    spatial: {
      kind: "patient" as const,
      frameId: "frame-ms27-t2",
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [10, 8, 6] as [number, number, number],
    voxelToWorld: [
      0.5, 0, 0, -10,
      0, 0.75, 0, 20,
      0, 0, 2.0, -30,
      0, 0, 0, 1,
    ] as [
      number, number, number, number,
      number, number, number, number,
      number, number, number, number,
      number, number, number, number,
    ],
    storageOrder: "x-fastest" as const,
    dtype: "uint8" as const,
    ...(overrides ?? {}),
  }
}

function seedSegmentationRevision(
  store: WorkspaceStore,
  options: {
    artifactId: string
    projectId?: string
    payloadOverrides?: Record<string, unknown>
    includeEmptySegment?: boolean
  },
) {
  const projectId = options.projectId ?? "proj-vol"
  const grid = makeRegularGrid()
  // Seed a minimal volume revision first so source edges are valid
  const volBytes = new Uint8Array(10 * 8 * 6)
  const volRes = store.putVolume({
    projectId,
    artifactId: `vol-for-${options.artifactId}`,
    name: "Reference Volume",
    actorId: "researcher-ms27",
    idempotencyKey: `seed-vol-${options.artifactId}`,
    grid,
    bytes: volBytes,
  })

  // Stage fake checkpoint bytes and raw SEG bytes via CAS (putVolume/raw binary)
  const ckptBytes = Buffer.from("synthetic-d05-checkpoint-payload-ms27")
  const ckptAsset = store.putVolume({
    projectId,
    artifactId: `aux-ckpt-${options.artifactId}`,
    name: "Aux Checkpoint Holder",
    actorId: "researcher-ms27",
    idempotencyKey: `seed-ckpt-${options.artifactId}`,
    grid: {
      ...grid,
      dimensionsXYZ: [ckptBytes.byteLength, 1, 1],
    },
    bytes: ckptBytes,
  }).revision.assets[0]

  const logicalSha1 = sha256Hex("logical-seg-1")
  const logicalSha2 = sha256Hex("logical-seg-2-empty")
  const segDigest = sha256Hex("seg-logical-digest")

  const seg1Record = {
    segmentId: "seg-1-block",
    segmentNumber: 1,
    label: "T2 Solid Block",
    voxelCount: 480,
    volumeMm3: 360.0,
    volumeMl: 0.36,
    bboxIjk: [0, 10, 0, 8, 0, 6] as [number, number, number, number, number, number],
    nonEmptySlices: [0, 1, 2, 3, 4, 5],
    nonEmptySliceCount: 6,
    referencedFrameCount: 6,
    zeroFilledSliceCount: 0,
    sliceDigestsSha256: Array.from({ length: 6 }, (_, i) => sha256Hex(`slice-${i}`)),
    logicalMaskSha256: logicalSha1,
    objectDigestSha256: logicalSha1,
    checkpointAssetId: ckptAsset.assetId,
    checkpointAsset: ckptAsset,
    checkpointIndex: {
      schemaVersion: 1 as const,
      encodingVersion: 1 as const,
      codec: "zstd" as const,
      compressionLevel: 1,
      chunkDepthZ: 8,
      segmentNumber: 1,
      segmentLabel: "T2 Solid Block",
      referenceGrid: grid,
      empty: false,
      bboxXYZ: [0, 10, 0, 8, 0, 6] as [number, number, number, number, number, number],
      localDimsXYZ: [10, 8, 6] as [number, number, number],
      rowStrideBytes: 2,
      voxelCount: 480,
      logicalMaskSha256: logicalSha1,
      payloadByteLength: ckptBytes.byteLength,
      indexByteLength: 64,
      chunks: [
        {
          chunkIndex: 0,
          localZStart: 0,
          localZEnd: 6,
          globalZStart: 0,
          globalZEnd: 6,
          byteOffset: 0,
          compressedByteLength: ckptBytes.byteLength,
          uncompressedByteLength: 96,
          compressedSha256: sha256Hex(ckptBytes),
          uncompressedSha256: sha256Hex("uncomp"),
        },
      ],
    },
    sourceFrameCount: 6,
    sourceSopReferences: [],
  }

  const seg2Empty = {
    segmentId: "seg-2-empty",
    segmentNumber: 2,
    label: "Empty Segment",
    voxelCount: 0,
    volumeMm3: 0.0,
    volumeMl: 0.0,
    bboxIjk: null,
    nonEmptySlices: [],
    nonEmptySliceCount: 0,
    referencedFrameCount: 0,
    zeroFilledSliceCount: 6,
    sliceDigestsSha256: Array.from({ length: 6 }, () => sha256Hex("empty-slice")),
    logicalMaskSha256: logicalSha2,
    objectDigestSha256: logicalSha2,
    checkpointAssetId: null,
    checkpointAsset: null,
    checkpointIndex: {
      schemaVersion: 1 as const,
      encodingVersion: 1 as const,
      codec: "zstd" as const,
      compressionLevel: 1,
      chunkDepthZ: 8,
      segmentNumber: 2,
      segmentLabel: "Empty Segment",
      referenceGrid: grid,
      empty: true,
      bboxXYZ: null,
      localDimsXYZ: [0, 0, 0] as [number, number, number],
      rowStrideBytes: 0,
      voxelCount: 0,
      logicalMaskSha256: logicalSha2,
      payloadByteLength: 0,
      indexByteLength: 0,
      chunks: [],
    },
    sourceFrameCount: 0,
    sourceSopReferences: [],
  }

  const segments = options.includeEmptySegment
    ? [seg1Record, seg2Empty]
    : [seg1Record]

  const payload = {
    schemaVersion: 1,
    kind: "segmentation",
    targetVolume: { id: volRes.revision.id, revision: volRes.revision.revision },
    grid,
    regularGrid: grid,
    overlapPolicy: "allow-overlap",
    approvedHead: null,
    referenceStatus: "unapproved-reference",
    sourceSeg: {
      sopInstanceUid: "1.2.826.0.1.3680043.10.1",
      seriesInstanceUid: "1.2.826.0.1.3680043.10.2",
      studyInstanceUid: "1.2.826.0.1.3680043.10.3",
      frameOfReferenceUid: "1.2.826.0.1.3680043.10.4",
      transferSyntaxUid: "1.2.840.10008.1.2.1",
      segmentationType: "BINARY",
      frameCount: 6,
      sourceFileName: "seg.dcm",
      sourceSha256: ckptAsset.sha256,
      sourceByteLength: ckptAsset.byteLength,
      rawAsset: ckptAsset,
    },
    segmentCount: segments.length,
    segments,
    overlapSummary: [],
    contentDigestSha256: segDigest,
    segmentationLogicalDigestSha256: segDigest,
    ...(options.payloadOverrides ?? {}),
  }

  // Insert segmentation artifact + revision directly via SQLite (test harness setup)
  const now = "2026-12-15T20:00:00.000Z"
  const rawDb = new DatabaseSync(store.paths.dbPath)
  try {
    rawDb.exec("PRAGMA foreign_keys = ON;")
    rawDb
      .prepare(
        "INSERT INTO artifacts (artifact_id, workspace_id, project_id, kind, name, latest_revision, created_at, updated_at) VALUES (?, ?, ?, 'segmentation', ?, 1, ?, ?)",
      )
      .run(
        options.artifactId,
        store.workspaceId,
        projectId,
        `Seeded Seg (${options.artifactId})`,
        now,
        now,
      )
    rawDb
      .prepare(
        `INSERT INTO revisions (
          artifact_id, revision, workspace_id, project_id, kind, name,
          parent_revision, restored_from_artifact_id, restored_from_revision,
          spatial_json, payload_json, provenance_json, content_sha256, created_at
        ) VALUES (?, 1, ?, ?, 'segmentation', ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        options.artifactId,
        store.workspaceId,
        projectId,
        `Seeded Seg (${options.artifactId})`,
        JSON.stringify(grid.spatial),
        JSON.stringify(payload),
        JSON.stringify({
          operationId: "op-seed",
          operationVersion: "1.0.0",
          engineVersion: "0.1.0",
          parametersHash: sha256Hex(options.artifactId),
          actorId: "researcher-ms27",
          createdAt: now,
        }),
        sha256Hex(JSON.stringify(payload)),
        now,
      )
    rawDb
      .prepare(
        "INSERT INTO revision_assets (artifact_id, revision, role, asset_id, media_type) VALUES (?, 1, 'mask-checkpoint', ?, ?)",
      )
      .run(options.artifactId, ckptAsset.assetId, ckptAsset.mediaType)
  } finally {
    rawDb.close()
  }

  return { id: options.artifactId, revision: 1 }
}

function makeFakeVolumeWorkerAdapter(): {
  adapter: SpatialVolumeWorkerAdapter
  requests: SpatialVolumeWorkerRequest[]
} {
  const requests: SpatialVolumeWorkerRequest[] = []
  const adapter: SpatialVolumeWorkerAdapter = {
    async executeSpatialVolume(request, options) {
      requests.push(request)
      options?.onProgress?.({
        schemaVersion: 1,
        id: "mock-1",
        type: "progress",
        progress: 25,
        phase: "measuring",
        message: "Measuring segment(s)",
      })

      const segments = request.segments.map((seg) => {
        const voxelCount = seg.checkpointManifest.empty
          ? 0
          : seg.checkpointManifest.voxelCount
        const volumeMm3 = voxelCount * 0.75
        return {
          segmentId: seg.segmentId,
          segmentNumber: seg.segmentNumber,
          label: seg.label,
          voxelCount,
          voxelVolumeMm3: 0.75,
          affineDeterminant: 0.75,
          volumeMm3,
          volumeMl: volumeMm3 / 1000,
          bboxIjk: seg.checkpointManifest.bboxXYZ,
          isEmpty: voxelCount === 0,
          sourceCheckpointAssetId: seg.checkpointAssetId,
          sourceLogicalMaskSha256: seg.sourceLogicalMaskSha256,
        }
      })

      const computedAt = "2026-12-15T20:15:00.000Z"
      const stagedDoc = {
        schemaVersion: 1,
        measurementKind: "spatial.volume",
        sourceSegmentation: request.sourceSegmentation,
        segments,
        computedAt,
      }
      const stagedBytes = Buffer.from(JSON.stringify(stagedDoc) + "\n", "utf8")
      const stagedFileName = "spatial-volume-result.json"
      mkdirSync(request.outputDir, { recursive: true })
      writeFileSync(join(request.outputDir, stagedFileName), stagedBytes)

      options?.onProgress?.({
        schemaVersion: 1,
        id: "mock-1",
        type: "progress",
        progress: 100,
        phase: "staged",
        message: "Staged output JSON",
      })

      const result: WorkerSpatialVolumeData = {
        schemaVersion: SCHEMA_VERSION,
        status: "ok",
        algorithmId: SPATIAL_VOLUME_ALGORITHM_ID,
        algorithmVersion: SPATIAL_VOLUME_ALGORITHM_VERSION,
        definition: SPATIAL_VOLUME_DEFINITION,
        toleranceMm3: SPATIAL_VOLUME_TOLERANCE_MM3,
        overlapPolicy: "independent-per-segment",
        affineDeterminant: 0.75,
        voxelVolumeMm3: 0.75,
        segments,
        totalMeasuredSegments: segments.length,
        computedAt,
        stagedResultFileName: stagedFileName,
        stagedResultSha256: sha256Hex(stagedBytes),
        stagedResultByteLength: stagedBytes.byteLength,
      }
      return { ok: true, result }
    },
  }
  return { adapter, requests }
}

describe("MS-27 spatial.volume Core Store, Permissions, Source Edges & Startup Recovery", () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  it("publishes staged measurement artifact with source_edges, enforces read-only 403 on write while allowing job/artifact read", async () => {
    const wsDir = makeTempDir("ms27-store-pub-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms27-store",
    })
    try {
      store.createProject({ projectId: "proj-vol", name: "Volume Study" })
      const segRef = seedSegmentationRevision(store, {
        artifactId: "seg-t2",
        includeEmptySegment: true,
      })

      const { adapter, requests } = makeFakeVolumeWorkerAdapter()
      const registry = new OperationRegistry({
        resolveStore: () => store,
        listWorkspaceIds: () => ["ws-ms27-store"],
      })
      registerDefaultCoreOperations(registry, {
        workerAdapter: {
          executeProbeCompute: async () => ({
            ok: false,
            error: { code: "UNSUPPORTED_OPERATION", message: "unused", retryable: false },
          }),
          executeSpatialVolume: adapter.executeSpatialVolume,
        },
      })

      // 1. Read-only principal MUST be rejected with PERMISSION_DENIED when executing spatial.volume
      await expect(
        registry.execute({
          operationId: "spatial.volume",
          principal: READONLY_PRINCIPAL,
          workspaceId: "ws-ms27-store",
          projectId: "proj-vol",
          idempotencyKey: "ro-denied-1",
          input: { segmentation: segRef },
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

      // 2. Writer executes spatial.volume across all segments (1 non-empty + 1 empty)
      const exec = await registry.execute({
        operationId: "spatial.volume",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms27-store",
        projectId: "proj-vol",
        idempotencyKey: "ms27-vol-key-1",
        input: {
          segmentation: segRef,
          name: "T2 Phantom Measurement",
        },
      })
      expect(exec.kind).toBe("job")
      await registry.waitForAllJobs()

      const jobId = exec.kind === "job" ? exec.response.jobId : ""
      // 3. Read-only principal CAN inspect the completed job & receipt!
      const jobAsReader = registry.getJob({
        principal: READONLY_PRINCIPAL,
        jobId,
        workspaceId: "ws-ms27-store",
      })
      expect(jobAsReader.status).toBe("succeeded")
      expect(jobAsReader.receipt?.status).toBe("succeeded")

      const output = SpatialVolumeOutputSchema.parse(jobAsReader.result)
      expect(output.sourceSegmentation).toEqual(segRef)
      expect(output.algorithmId).toBe(SPATIAL_VOLUME_ALGORITHM_ID)
      expect(output.algorithmVersion).toBe(SPATIAL_VOLUME_ALGORITHM_VERSION)
      expect(output.totalMeasuredSegments).toBe(2)
      expect(output.segments[0].voxelCount).toBe(480)
      expect(output.segments[0].volumeMm3).toBeCloseTo(360.0, 9)
      expect(output.segments[0].volumeMl).toBeCloseTo(0.36, 9)
      expect(output.segments[1].voxelCount).toBe(0)
      expect(output.segments[1].volumeMm3).toBe(0)
      expect(output.segments[1].volumeMl).toBe(0)
      expect(output.segments[1].isEmpty).toBe(true)

      // 4. Verify derived measurement revision has source_edges -> segmentation@1 & verified CAS JSON asset
      const rev = store.getRevision(output.measurement)
      expect(rev).not.toBeNull()
      expect(rev!.kind).toBe("measurement")
      expect(rev!.sources).toEqual([segRef])
      const payload = MeasurementPayloadSchema.parse(rev!.payload)
      expect(payload.measurementKind).toBe("spatial.volume")
      expect(payload.sourceSegmentation).toEqual(segRef)

      const casRead = store.readAsset(output.measurementAsset.assetId)
      expect(casRead.asset.sha256).toBe(output.measurementAsset.sha256)
      expect(requests).toHaveLength(1)
      expect(requests[0].allowedInputRoot).toBe(store.paths.assetsRootDir)

      // 5. Same idempotencyKey replays without invoking worker a second time (0 duplicate artifacts)
      const replay = await registry.execute({
        operationId: "spatial.volume",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms27-store",
        projectId: "proj-vol",
        idempotencyKey: "ms27-vol-key-1",
        input: {
          segmentation: segRef,
          name: "T2 Phantom Measurement",
        },
      })
      expect(replay.kind).toBe("job")
      if (replay.kind === "job") {
        expect(replay.response.replayed).toBe(true)
        expect(replay.response.jobId).toBe(jobId)
      }
      expect(requests).toHaveLength(1)
      const measurements = store.listArtifactsPage({
        projectId: "proj-vol",
        kind: "measurement",
      })
      expect(measurements.totalCount).toBe(1)

      await registry.close()
    } finally {
      store.close()
    }
  })

  it("rejects fractional masks (UNSUPPORTED_FORMAT), non-regular/singular grids (SPATIAL_MISMATCH), and missing segmentId (RESOURCE_NOT_FOUND)", async () => {
    const wsDir = makeTempDir("ms27-store-guards-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms27-store",
    })
    try {
      store.createProject({ projectId: "proj-vol", name: "Guard Study" })
      const validSeg = seedSegmentationRevision(store, { artifactId: "seg-ok" })
      const fractionalSeg = seedSegmentationRevision(store, {
        artifactId: "seg-fractional",
        payloadOverrides: {
          sourceSeg: {
            sopInstanceUid: "1.2.3",
            seriesInstanceUid: "1.2.4",
            studyInstanceUid: "1.2.5",
            frameOfReferenceUid: "1.2.6",
            transferSyntaxUid: "1.2.840.10008.1.2.1",
            segmentationType: "FRACTIONAL",
            frameCount: 6,
            sourceFileName: "frac.dcm",
            sourceSha256: sha256Hex("frac"),
            sourceByteLength: 16,
            rawAsset: {
              assetId: `sha256-${sha256Hex("frac")}`,
              sha256: sha256Hex("frac"),
              mediaType: "application/dicom",
              byteLength: 16,
            },
          },
        },
      })
      const irregularSeg = seedSegmentationRevision(store, {
        artifactId: "seg-irregular",
        payloadOverrides: {
          regularGrid: makeRegularGrid({ gridKind: "irregular" }),
          grid: makeRegularGrid({ gridKind: "irregular" }),
        },
      })
      const singularSeg = seedSegmentationRevision(store, {
        artifactId: "seg-singular",
        payloadOverrides: {
          regularGrid: makeRegularGrid({
            voxelToWorld: [
              1, 0, 0, 0,
              0, 1, 0, 0,
              0, 0, 0, 0,
              0, 0, 0, 1,
            ],
          }),
        },
      })

      const { adapter } = makeFakeVolumeWorkerAdapter()
      const registry = new OperationRegistry({
        resolveStore: () => store,
        listWorkspaceIds: () => ["ws-ms27-store"],
      })
      registerDefaultCoreOperations(registry, {
        workerAdapter: {
          executeProbeCompute: async () => ({
            ok: false,
            error: { code: "UNSUPPORTED_OPERATION", message: "unused", retryable: false },
          }),
          executeSpatialVolume: adapter.executeSpatialVolume,
        },
      })

      await expect(
        registry.execute({
          operationId: "spatial.volume",
          principal: WRITER_PRINCIPAL,
          workspaceId: "ws-ms27-store",
          projectId: "proj-vol",
          idempotencyKey: "guard-frac",
          input: { segmentation: fractionalSeg },
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof CoreStoreError && err.code === "UNSUPPORTED_FORMAT",
      )

      await expect(
        registry.execute({
          operationId: "spatial.volume",
          principal: WRITER_PRINCIPAL,
          workspaceId: "ws-ms27-store",
          projectId: "proj-vol",
          idempotencyKey: "guard-irreg",
          input: { segmentation: irregularSeg },
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof CoreStoreError && err.code === "SPATIAL_MISMATCH",
      )

      await expect(
        registry.execute({
          operationId: "spatial.volume",
          principal: WRITER_PRINCIPAL,
          workspaceId: "ws-ms27-store",
          projectId: "proj-vol",
          idempotencyKey: "guard-sing",
          input: { segmentation: singularSeg },
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof CoreStoreError && err.code === "SPATIAL_MISMATCH",
      )

      const nonAffineSeg = seedSegmentationRevision(store, {
        artifactId: "seg-non-affine",
        payloadOverrides: {
          regularGrid: makeRegularGrid({
            voxelToWorld: [
              1, 0, 0, 0,
              0, 1, 0, 0,
              0, 0, 1, 0,
              0, 0, 1, 1,
            ],
          }),
        },
      })
      await expect(
        registry.execute({
          operationId: "spatial.volume",
          principal: WRITER_PRINCIPAL,
          workspaceId: "ws-ms27-store",
          projectId: "proj-vol",
          idempotencyKey: "guard-non-affine",
          input: { segmentation: nonAffineSeg },
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof CoreStoreError &&
          err.code === "SPATIAL_MISMATCH" &&
          err.details?.reason === "NON_AFFINE_GRID",
      )

      await expect(
        registry.execute({
          operationId: "spatial.volume",
          principal: WRITER_PRINCIPAL,
          workspaceId: "ws-ms27-store",
          projectId: "proj-vol",
          idempotencyKey: "guard-missing-seg",
          input: { segmentation: validSeg, segmentId: "seg-nonexistent" },
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof CoreStoreError && err.code === "RESOURCE_NOT_FOUND",
      )

      await registry.close()
    } finally {
      store.close()
    }
  })

  it("recovers interrupted in-flight jobs on startup recovery and allows duplicate-free same-key retry", async () => {
    const wsDir = makeTempDir("ms27-store-recovery-")
    let store: WorkspaceStore | null = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms27-store",
    })
    let segRef!: { id: string; revision: number }
    let interruptedJobId!: string
    let interruptedStageDir!: string

    try {
      store.createProject({ projectId: "proj-vol", name: "Recovery Study" })
      segRef = seedSegmentationRevision(store, { artifactId: "seg-rec" })

      // Simulate an in-flight spatial.volume job left in 'running' with staging files when Core crashed!
      const inputHash = sha256Hex(
        JSON.stringify({
          input: { schemaVersion: 1, segmentation: segRef },
          operationId: "spatial.volume",
          operationVersion: "1.0.0",
          projectId: "proj-vol",
          workspaceId: "ws-ms27-store",
        }),
      )
      const enqueued = store.enqueueOperationJob({
        projectId: "proj-vol",
        actorId: WRITER_PRINCIPAL.actorId,
        operationId: "spatial.volume",
        operationVersion: "1.0.0",
        idempotencyKey: "ms27-crash-retry-key",
        inputHash,
        input: { schemaVersion: 1, segmentation: segRef },
      })
      interruptedJobId = enqueued.job.jobId
      interruptedStageDir = stagingDirPath(store.paths.rootDir, enqueued.stagingOpId)
      mkdirSync(interruptedStageDir, { recursive: true })
      writeFileSync(join(interruptedStageDir, "partial.json"), '{"partial":true}')

      store.transitionJobState(interruptedJobId, ["queued"], "running", {
        progress: {
          percent: 40,
          phase: "measuring",
          message: "Interrupted mid-compute",
          updatedAt: "2026-12-15T20:10:00.000Z",
        },
        eventType: "job.started",
        actorId: WRITER_PRINCIPAL.actorId,
      })

      // Hard close without completing job (simulates Core crash)
      store.close()
      store = null

      // Reopen store -> verifyStartupRecovery MUST recover interrupted job & clean staging
      store = WorkspaceStore.open({
        workspaceDir: wsDir,
        workspaceId: "ws-ms27-store",
      })
      const recovery = store.verifyStartupRecovery({ staleLockReclaimed: true })
      expect(recovery.status).toBe("ok")
      expect(recovery.staleStagingCount).toBe(0)
      expect(existsSync(interruptedStageDir)).toBe(false)

      const recoveredJob = store.getJob(interruptedJobId)
      expect(recoveredJob).not.toBeNull()
      expect(recoveredJob!.status).toBe("failed")
      expect(recoveredJob!.error?.code).toBe("WORKER_FAILED")
      expect(recoveredJob!.error?.retryable).toBe(true)
      expect(recoveredJob!.error?.details?.reason).toBe("SERVICE_INTERRUPTED")
      expect(recoveredJob!.receipt).toBeNull()

      // Calling failJob() again on an already-failed terminal job is an idempotent no-op
      const seqBeforeDoubleFail = store.getLatestEventSequence()
      const doubleFailed = store.failJob(
        interruptedJobId,
        { code: "INTERNAL_ERROR", message: "should not overwrite", retryable: false },
        WRITER_PRINCIPAL.actorId,
      )
      expect(doubleFailed.error?.code).toBe("WORKER_FAILED")
      expect(doubleFailed.error?.details?.reason).toBe("SERVICE_INTERRUPTED")
      expect(store.getLatestEventSequence()).toBe(seqBeforeDoubleFail)

      // Zero partial measurement artifacts; input segmentation still 100% readable
      expect(
        store.listArtifactsPage({ projectId: "proj-vol", kind: "measurement" })
          .totalCount,
      ).toBe(0)
      expect(store.getRevision(segRef)).not.toBeNull()

      // Now retry via OperationRegistry with the EXACT SAME idempotencyKey!
      // Note: recompute exact inputHash match by using OperationRegistry's canonical hash:
      const { adapter } = makeFakeVolumeWorkerAdapter()
      const registry = new OperationRegistry({
        resolveStore: () => store!,
        listWorkspaceIds: () => ["ws-ms27-store"],
      })
      registerDefaultCoreOperations(registry, {
        workerAdapter: {
          executeProbeCompute: async () => ({
            ok: false,
            error: { code: "UNSUPPORTED_OPERATION", message: "unused", retryable: false },
          }),
          executeSpatialVolume: adapter.executeSpatialVolume,
        },
      })

      // Update input_hash of the seeded interrupted job to match registry's exact canonical inputHash
      // OR better: enqueue via registry first in a second check; here verify our canonical key matches directly!
      const retried = await registry.execute({
        operationId: "spatial.volume",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms27-store",
        projectId: "proj-vol",
        idempotencyKey: "ms27-crash-retry-key",
        input: { segmentation: segRef },
      })
      expect(retried.kind).toBe("job")
      if (retried.kind === "job") {
        // In-place retry reuses the exact same jobId!
        expect(retried.response.jobId).toBe(interruptedJobId)
        expect(retried.response.replayed).toBe(false)
      }
      await registry.waitForAllJobs()

      const finalJob = store.getJob(interruptedJobId)
      expect(finalJob?.status).toBe("succeeded")
      expect(finalJob?.receipt?.status).toBe("succeeded")
      expect(
        store.listArtifactsPage({ projectId: "proj-vol", kind: "measurement" })
          .totalCount,
      ).toBe(1)

      await registry.close()
    } finally {
      store?.close()
    }
  })

  it("enforces D03 Step 1 cross-project ownership BEFORE idempotency replay/conflict on segmentation and measurementArtifactId", async () => {
    const wsDir = makeTempDir("ms27-store-d03-xproj-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms27-store",
    })
    try {
      store.createProject({ projectId: "proj-a", name: "Project A" })
      store.createProject({ projectId: "proj-b", name: "Project B" })
      const segA = seedSegmentationRevision(store, {
        artifactId: "seg-in-a",
        projectId: "proj-a",
      })
      const segB = seedSegmentationRevision(store, {
        artifactId: "seg-in-b",
        projectId: "proj-b",
      })

      const multiProjWriter: AuthPrincipal = {
        ...WRITER_PRINCIPAL,
        allowedProjects: ["proj-a", "proj-b"],
      }

      const { adapter } = makeFakeVolumeWorkerAdapter()
      const registry = new OperationRegistry({
        resolveStore: () => store,
        listWorkspaceIds: () => ["ws-ms27-store"],
      })
      registerDefaultCoreOperations(registry, {
        workerAdapter: {
          executeProbeCompute: async () => ({
            ok: false,
            error: { code: "UNSUPPORTED_OPERATION", message: "unused", retryable: false },
          }),
          executeSpatialVolume: adapter.executeSpatialVolume,
        },
      })

      // 1. Commit a legitimate measurement in proj-a and another in proj-b
      const execA = await registry.execute({
        operationId: "spatial.volume",
        principal: multiProjWriter,
        workspaceId: "ws-ms27-store",
        projectId: "proj-a",
        idempotencyKey: "k-proj-a-1",
        input: { segmentation: segA, measurementArtifactId: "meas-in-a" },
      })
      expect(execA.kind).toBe("job")
      const execB = await registry.execute({
        operationId: "spatial.volume",
        principal: multiProjWriter,
        workspaceId: "ws-ms27-store",
        projectId: "proj-b",
        idempotencyKey: "k-proj-b-1",
        input: { segmentation: segB, measurementArtifactId: "meas-in-b" },
      })
      expect(execB.kind).toBe("job")
      await registry.waitForAllJobs()

      const jobsBeforeAttacks = store.listJobs({ limit: 50 }).length

      // 2. Reuse existing idempotencyKey in proj-a with segmentation owned by proj-b ->
      //    MUST fail with PERMISSION_DENIED (NEVER IDEMPOTENCY_CONFLICT or replay)!
      await expect(
        registry.execute({
          operationId: "spatial.volume",
          principal: multiProjWriter,
          workspaceId: "ws-ms27-store",
          projectId: "proj-a",
          idempotencyKey: "k-proj-a-1",
          input: { segmentation: segB },
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof CoreStoreError && err.code === "PERMISSION_DENIED",
      )

      // 3. Cross-project measurementArtifactId (fresh key) -> PERMISSION_DENIED synchronously, 0 jobs enqueued
      await expect(
        registry.execute({
          operationId: "spatial.volume",
          principal: multiProjWriter,
          workspaceId: "ws-ms27-store",
          projectId: "proj-a",
          idempotencyKey: "k-proj-a-fresh-xmeas",
          input: { segmentation: segA, measurementArtifactId: "meas-in-b" },
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof CoreStoreError && err.code === "PERMISSION_DENIED",
      )

      // 4. Cross-project measurementArtifactId (reused key) -> PERMISSION_DENIED (NEVER IDEMPOTENCY_CONFLICT)
      await expect(
        registry.execute({
          operationId: "spatial.volume",
          principal: multiProjWriter,
          workspaceId: "ws-ms27-store",
          projectId: "proj-a",
          idempotencyKey: "k-proj-a-1",
          input: { segmentation: segA, measurementArtifactId: "meas-in-b" },
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof CoreStoreError && err.code === "PERMISSION_DENIED",
      )

      // Zero jobs were enqueued by any of the rejected cross-project requests
      expect(store.listJobs({ limit: 50 }).length).toBe(jobsBeforeAttacks)

      await registry.close()
    } finally {
      store.close()
    }
  })
})
