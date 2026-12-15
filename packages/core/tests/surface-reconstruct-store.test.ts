import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type AuthPrincipal,
  MeshPayloadSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SPATIAL_RECONSTRUCT_ALGORITHM_ID,
  SPATIAL_RECONSTRUCT_ALGORITHM_VERSION,
  SpatialInspectMeshOutputSchema,
  SpatialReconstructOutputSchema,
  type WorkerSpatialReconstructData,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  CoreStoreError,
  OperationRegistry,
  type SpatialReconstructWorkerAdapter,
  type SpatialReconstructWorkerRequest,
  WorkspaceStore,
  registerDefaultCoreOperations,
} from "../src/index.js"

const WRITER_PRINCIPAL: AuthPrincipal = {
  schemaVersion: 1,
  actorId: "researcher-ms28",
  principalKind: "cli",
  allowedWorkspaces: ["ws-ms28-store"],
  allowedProjects: ["proj-surf", "proj-other"],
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
  actorId: "viewer-ms28",
  principalKind: "cli",
  allowedWorkspaces: ["ws-ms28-store"],
  allowedProjects: ["proj-surf"],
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

function makeRegularGrid() {
  return {
    schemaVersion: 1 as const,
    spatial: {
      kind: "patient" as const,
      frameId: "frame-ms28-store",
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
  }
}

function seedSegmentationRevision(
  store: WorkspaceStore,
  options: {
    artifactId: string
    projectId?: string
    voxelCount?: number
    logicalTag?: string
    parentRevision?: number | null
  },
) {
  const projectId = options.projectId ?? "proj-surf"
  const grid = makeRegularGrid()
  const voxelCount = options.voxelCount ?? 480
  const tag = options.logicalTag ?? `${options.artifactId}-r${(options.parentRevision ?? 0) + 1}`

  const volBytes = new Uint8Array(10 * 8 * 6)
  const volArtifactId = `vol-for-${options.artifactId}`
  let volRef = { id: volArtifactId, revision: 1 }
  if (store.getArtifactLatestRevision(volArtifactId) === 0) {
    const volRes = store.putVolume({
      projectId,
      artifactId: volArtifactId,
      name: "Reference Volume",
      actorId: "researcher-ms28",
      idempotencyKey: `seed-vol-${options.artifactId}`,
      grid,
      bytes: volBytes,
    })
    volRef = { id: volRes.revision.id, revision: volRes.revision.revision }
  }

  const ckptBytes = Buffer.from(`synthetic-d05-checkpoint-${tag}`)
  const ckptAsset = store.putVolume({
    projectId,
    artifactId: `aux-ckpt-${tag}`,
    name: "Aux Checkpoint Holder",
    actorId: "researcher-ms28",
    idempotencyKey: `seed-ckpt-${tag}`,
    grid: {
      ...grid,
      dimensionsXYZ: [ckptBytes.byteLength, 1, 1],
    },
    bytes: ckptBytes,
  }).revision.assets[0]

  const logicalSha1 = sha256Hex(`logical-${tag}`)
  const segDigest = sha256Hex(`seg-digest-${tag}`)

  const seg1Record = {
    segmentId: "seg-1-liver",
    segmentNumber: 1,
    label: "Liver",
    voxelCount,
    volumeMm3: voxelCount * 0.75,
    volumeMl: (voxelCount * 0.75) / 1000,
    bboxIjk: [0, 10, 0, 8, 0, 6] as [number, number, number, number, number, number],
    nonEmptySlices: [0, 1, 2, 3, 4, 5],
    nonEmptySliceCount: 6,
    referencedFrameCount: 6,
    zeroFilledSliceCount: 0,
    sliceDigestsSha256: Array.from({ length: 6 }, (_, i) => sha256Hex(`${tag}-slice-${i}`)),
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
      segmentLabel: "Liver",
      referenceGrid: grid,
      empty: false,
      bboxXYZ: [0, 10, 0, 8, 0, 6] as [number, number, number, number, number, number],
      localDimsXYZ: [10, 8, 6] as [number, number, number],
      rowStrideBytes: 2,
      voxelCount,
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
          uncompressedSha256: sha256Hex(`uncomp-${tag}`),
        },
      ],
    },
    sourceFrameCount: 6,
    sourceSopReferences: [],
  }

  const segPayload: Record<string, unknown> = {
    schemaVersion: 1,
    kind: "segmentation",
    targetVolume: volRef,
    grid,
    regularGrid: grid,
    overlapPolicy: "allow-overlap",
    approvedHead: null,
    referenceStatus: "unapproved-reference",
    sourceSeg: {
      sopInstanceUid: "1.2.826.0.1.3680043.8.498.101",
      seriesInstanceUid: "1.2.826.0.1.3680043.8.498.100",
      studyInstanceUid: "1.2.826.0.1.3680043.8.498.99",
      frameOfReferenceUid: "1.2.826.0.1.3680043.8.498.102",
      transferSyntaxUid: "1.2.840.10008.1.2.1",
      segmentationType: "BINARY",
      frameCount: 6,
      sourceFileName: "seg.dcm",
      sourceSha256: ckptAsset.sha256,
      sourceByteLength: ckptAsset.byteLength,
      rawAsset: ckptAsset,
    },
    segmentCount: 1,
    segments: [seg1Record],
    overlapSummary: [],
    contentDigestSha256: segDigest,
    segmentationLogicalDigestSha256: segDigest,
  }

  const putRes = store.putArtifact({
    projectId,
    artifactId: options.artifactId,
    kind: "segmentation",
    name: `Seeded Seg ${tag}`,
    actorId: "researcher-ms28",
    idempotencyKey: `seed-seg-${tag}`,
    operationName: "segmentation.import",
    bytes: Buffer.from(`seg-meta-${tag}`),
    mediaType: "application/json",
    assetRole: "segmentation-metadata",
    parentRevision: options.parentRevision ?? null,
    sources: [volRef],
    spatial: grid.spatial,
    payload: segPayload,
  })
  return {
    segRef: { id: putRes.revision.id, revision: putRes.revision.revision },
    seg1Record,
  }
}

function writeSyntheticStagedSurface(
  req: SpatialReconstructWorkerRequest,
  overrides?: Partial<WorkerSpatialReconstructData>,
): WorkerSpatialReconstructData {
  mkdirSync(req.outputDir, { recursive: true })
  const vtpBytes = Buffer.from(`<VTKFile type="PolyData"><!-- ${req.sourceSegmentation.id}@${req.sourceSegmentation.revision}:${req.meshRole}:${req.smoothingIterations} --></VTKFile>`)
  const binBytes = Buffer.alloc(24)
  binBytes.write("MSBG", 0, "ascii")
  binBytes.writeUInt32LE(1, 4)
  binBytes.writeUInt32LE(0, 8)
  binBytes.writeUInt32LE(0, 12)
  binBytes.writeUInt32LE(3, 16)
  binBytes.writeUInt32LE(0, 20)

  let vtpFile: string | null = null
  let vtpSha: string | null = null
  let vtpLen: number | null = null
  if (req.includeVtp) {
    vtpFile = "surface.vtp"
    writeFileSync(join(req.outputDir, vtpFile), vtpBytes)
    vtpSha = sha256Hex(vtpBytes)
    vtpLen = vtpBytes.byteLength
  }

  let binFile: string | null = null
  let binSha: string | null = null
  let binLen: number | null = null
  if (req.includeBrowserBinary) {
    binFile = "surface.msbg"
    writeFileSync(join(req.outputDir, binFile), binBytes)
    binSha = sha256Hex(binBytes)
    binLen = binBytes.byteLength
  }

  const base: WorkerSpatialReconstructData = {
    schemaVersion: SCHEMA_VERSION,
    status: "ok",
    meshRole: req.meshRole,
    segmentId: req.segmentId,
    segmentNumber: req.segmentNumber,
    label: req.label,
    frameId: req.grid.spatial.frameId,
    unit: "mm",
    coordinateSystem: "LPS",
    algorithmId: SPATIAL_RECONSTRUCT_ALGORITHM_ID,
    algorithmVersion: SPATIAL_RECONSTRUCT_ALGORITHM_VERSION,
    vtkVersion: "9.7.2",
    isovalue: 0.5,
    boundaryPadVoxels: 1,
    parameters: {
      smoothingIterations: req.smoothingIterations,
      smoothingPassBand: req.smoothingPassBand,
      decimationTargetReduction: req.decimationTargetReduction,
    },
    isEmpty: false,
    vertexCount: req.meshRole === "preview" ? 120 : 340,
    triangleCount: req.meshRole === "preview" ? 236 : 676,
    rawDegenerateTriangleCount: 0,
    degenerateTriangleCount: 0,
    boundsLPS: [-10.25, -5.25, 19.625, 25.625, -31.0, -19.0],
    cropGeometry: {
      croppedOffsetXYZ: [0, 0, 0],
      croppedDimensionsXYZ: [10, 8, 6],
      paddedOffsetXYZ: [-1, -1, -1],
      paddedDimensionsXYZ: [12, 10, 8],
      padBackgroundVoxels: 1,
      paddedOriginLPS: [-10.5, 19.25, -32.0],
      spacingMm: [0.5, 0.75, 2.0],
      directionMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      affineDeterminantSign: 1,
      touchedGridBoundary: true,
    },
    surfaceAreaMm2: 312.5,
    meshEnclosedVolumeMm3: 356.2,
    sourceMaskVoxelCount: req.checkpointManifest.voxelCount,
    sourceMaskVolumeMm3: req.checkpointManifest.voxelCount * 0.75,
    sourceMaskVolumeMl: (req.checkpointManifest.voxelCount * 0.75) / 1000,
    sourceLogicalMaskSha256: req.sourceLogicalMaskSha256,
    volumeMeasurementNote: "Mesh volume is separate from authoritative mask volume.",
    surfaceSha256: sha256Hex(`${req.sourceSegmentation.id}@${req.sourceSegmentation.revision}:${req.meshRole}:${req.smoothingIterations}`),
    stagedVtpFileName: vtpFile,
    stagedVtpSha256: vtpSha,
    stagedVtpByteLength: vtpLen,
    stagedBinaryFileName: binFile,
    stagedBinarySha256: binSha,
    stagedBinaryByteLength: binLen,
    stagedManifestFileName: "surface-manifest.json",
    stagedManifestSha256: sha256Hex("placeholder"),
    stagedManifestByteLength: 10,
    computedAt: new Date().toISOString(),
    ...(overrides ?? {}),
  }

  const manifestBytes = Buffer.from(JSON.stringify(base, null, 2), "utf8")
  writeFileSync(join(req.outputDir, "surface-manifest.json"), manifestBytes)
  return {
    ...base,
    stagedManifestSha256: sha256Hex(manifestBytes),
    stagedManifestByteLength: manifestBytes.byteLength,
  }
}

describe("MS-28 spatial.reconstruct & spatial.inspectMesh Core Store Tests", () => {
  const dirs: string[] = []
  const stores: WorkspaceStore[] = []
  const registries: OperationRegistry[] = []

  afterEach(async () => {
    while (registries.length > 0) {
      await registries.pop()!.close()
    }
    while (stores.length > 0) {
      stores.pop()!.close()
    }
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })

  function setup(adapter: SpatialReconstructWorkerAdapter) {
    const dir = mkdtempSync(join(tmpdir(), "ms28-core-"))
    dirs.push(dir)
    const store = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-ms28-store",
    })
    stores.push(store)
    store.createProject({ projectId: "proj-surf", name: "Surface Project" })
    store.createProject({ projectId: "proj-other", name: "Other Project" })

    const registry = new OperationRegistry({
      resolveStore: () => store,
    })
    registries.push(registry)
    registerDefaultCoreOperations(registry, {
      workerAdapter: {
        executeProbeCompute: async () => ({
          ok: false,
          error: { code: "WORKER_UNAVAILABLE", message: "unused", retryable: false },
        }),
        executeSpatialReconstruct: adapter.executeSpatialReconstruct,
      },
    })
    return { store, registry }
  }

  it("enforces D03 assertAuthorized before idempotency, reuses verified cache for identical params, and distinguishes formal vs preview", async () => {
    let workerCalls = 0
    const { store, registry } = setup({
      async executeSpatialReconstruct(req) {
        workerCalls += 1
        return { ok: true, result: writeSyntheticStagedSurface(req) }
      },
    })

    const { segRef } = seedSegmentationRevision(store, {
      artifactId: "seg-liver",
      projectId: "proj-surf",
    })
    const { segRef: otherSegRef } = seedSegmentationRevision(store, {
      artifactId: "seg-other-proj",
      projectId: "proj-other",
    })

    // 1. Read-only principal rejected 403 on spatial.reconstruct
    await expect(
      registry.execute({
        operationId: "spatial.reconstruct",
        principal: READONLY_PRINCIPAL,
        workspaceId: "ws-ms28-store",
        projectId: "proj-surf",
        idempotencyKey: "ro-denied",
        input: { segmentation: segRef, segmentId: "seg-1-liver" },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 2. First formal reconstruction runs worker once and commits mesh@1
    const first = await registry.execute({
      operationId: "spatial.reconstruct",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms28-store",
      projectId: "proj-surf",
      idempotencyKey: "rec-formal-1",
      input: {
        segmentation: segRef,
        segmentId: "seg-1-liver",
        meshRole: "formal",
        smoothingIterations: 0,
      },
    })
    expect(first.kind).toBe("job")
    await registry.waitForAllJobs()
    expect(workerCalls).toBe(1)

    const firstJob = store.getJob(first.kind === "job" ? first.job.jobId : "")!
    expect(firstJob.status).toBe("succeeded")
    const firstOut = SpatialReconstructOutputSchema.parse(firstJob.result)
    expect(firstOut.cacheHit).toBe(false)
    expect(firstOut.cachedFromMesh).toBeNull()
    expect(firstOut.meshRole).toBe("formal")
    expect(firstOut.isHistorical).toBe(false)
    expect(firstOut.latestSourceRevision).toBe(1)

    // 3. D03 cross-project segmentation with EXISTING idempotencyKey MUST return PERMISSION_DENIED (NOT IDEMPOTENCY_CONFLICT!)
    await expect(
      registry.execute({
        operationId: "spatial.reconstruct",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms28-store",
        projectId: "proj-surf",
        idempotencyKey: "rec-formal-1",
        input: {
          segmentation: otherSegRef,
          segmentId: "seg-1-liver",
          meshRole: "formal",
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof CoreStoreError && err.code === "PERMISSION_DENIED",
    )

    // 4. Second request with NEW idempotencyKey but identical (source, segment, role, params) -> verified CACHE HIT, 0 extra worker calls!
    const second = await registry.execute({
      operationId: "spatial.reconstruct",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms28-store",
      projectId: "proj-surf",
      idempotencyKey: "rec-formal-cache-hit",
      input: {
        segmentation: segRef,
        segmentId: "seg-1-liver",
        meshRole: "formal",
        smoothingIterations: 0,
      },
    })
    await registry.waitForAllJobs()
    expect(workerCalls).toBe(1) // Worker NOT called again!
    const secondJob = store.getJob(second.kind === "job" ? second.job.jobId : "")!
    expect(secondJob.status).toBe("succeeded")
    const secondOut = SpatialReconstructOutputSchema.parse(secondJob.result)
    expect(secondOut.cacheHit).toBe(true)
    expect(secondOut.cachedFromMesh).toEqual(firstOut.mesh)
    expect(secondOut.mesh).toEqual(firstOut.mesh)
    expect(secondOut.cacheKeySha256).toBe(firstOut.cacheKeySha256)
    expect(store.listArtifacts({ projectId: "proj-surf", kind: "mesh" })).toHaveLength(1)

    // 5. Requesting meshRole: "preview" bypasses formal cache, invokes worker, publishes distinct preview mesh!
    const preview = await registry.execute({
      operationId: "spatial.reconstruct",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms28-store",
      projectId: "proj-surf",
      idempotencyKey: "rec-preview-1",
      input: {
        segmentation: segRef,
        segmentId: "seg-1-liver",
        meshRole: "preview",
        smoothingIterations: 0,
      },
    })
    await registry.waitForAllJobs()
    expect(workerCalls).toBe(2)
    const previewJob = store.getJob(preview.kind === "job" ? preview.job.jobId : "")!
    const previewOut = SpatialReconstructOutputSchema.parse(previewJob.result)
    expect(previewOut.cacheHit).toBe(false)
    expect(previewOut.meshRole).toBe("preview")
    expect(previewOut.mesh.id).not.toBe(firstOut.mesh.id)
    expect(previewOut.cacheKeySha256).not.toBe(firstOut.cacheKeySha256)

    // 6. Read-only principal CAN inspect committed mesh via spatial.inspectMesh
    const inspectRes = await registry.execute({
      operationId: "spatial.inspectMesh",
      principal: READONLY_PRINCIPAL,
      workspaceId: "ws-ms28-store",
      projectId: "proj-surf",
      input: { mesh: firstOut.mesh },
    })
    expect(inspectRes.kind).toBe("sync")
    const inspected = SpatialInspectMeshOutputSchema.parse(
      inspectRes.kind === "sync" ? inspectRes.response.data : null,
    )
    expect(inspected.meshRole).toBe("formal")
    expect(inspected.isHistorical).toBe(false)
    expect(inspected.latestSourceRevision).toBe(1)
    expect(store.verifyWorkspace().ok).toBe(true)
  })

  it("marks older meshes as historical when source segmentation updates AND keeps late-arriving jobs strictly pinned to submission revision", async () => {
    let releaseLateWorker: (() => void) | null = null
    let lateWorkerStartedResolve: (() => void) | null = null
    const lateWorkerStarted = new Promise<void>((r) => {
      lateWorkerStartedResolve = r
    })
    let callIdx = 0

    const { store, registry } = setup({
      async executeSpatialReconstruct(req) {
        callIdx += 1
        if (callIdx === 2) {
          // Pause this job submitted against seg@1 until AFTER seg@2 is committed!
          lateWorkerStartedResolve?.()
          await new Promise<void>((resolve) => {
            releaseLateWorker = resolve
          })
        }
        return { ok: true, result: writeSyntheticStagedSurface(req) }
      },
    })

    const { segRef: segRev1 } = seedSegmentationRevision(store, {
      artifactId: "seg-evolving",
      voxelCount: 480,
      logicalTag: "evol-r1",
    })

    // 1. Reconstruct formal mesh on seg@1 before source update
    const r1Submit = await registry.execute({
      operationId: "spatial.reconstruct",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms28-store",
      projectId: "proj-surf",
      idempotencyKey: "evol-mesh-r1",
      input: {
        segmentation: segRev1,
        segmentId: "seg-1-liver",
        meshRole: "formal",
        smoothingIterations: 0,
      },
    })
    await registry.waitForAllJobs()
    const mesh1Out = SpatialReconstructOutputSchema.parse(
      store.getJob(r1Submit.kind === "job" ? r1Submit.job.jobId : "")!.result,
    )
    expect(mesh1Out.sourceSegmentation).toEqual({ id: "seg-evolving", revision: 1 })
    expect(mesh1Out.isHistorical).toBe(false)

    // 2. Submit a SECOND job on seg@1 (different smoothing param so it misses cache & pauses inside worker)
    const lateSubmit = await registry.execute({
      operationId: "spatial.reconstruct",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms28-store",
      projectId: "proj-surf",
      idempotencyKey: "evol-late-r1",
      input: {
        segmentation: segRev1,
        segmentId: "seg-1-liver",
        meshRole: "formal",
        smoothingIterations: 12,
      },
    })
    await lateWorkerStarted

    // 3. Advance source segmentation from seg@1 -> seg@2 WHILE late job is in flight!
    const { segRef: segRev2 } = seedSegmentationRevision(store, {
      artifactId: "seg-evolving",
      voxelCount: 520,
      logicalTag: "evol-r2",
      parentRevision: 1,
    })
    expect(segRev2).toEqual({ id: "seg-evolving", revision: 2 })

    // Immediately verify mesh1 is now flagged isHistorical: true via spatial.inspectMesh!
    const inspectMesh1 = await registry.execute({
      operationId: "spatial.inspectMesh",
      principal: READONLY_PRINCIPAL,
      workspaceId: "ws-ms28-store",
      projectId: "proj-surf",
      input: { mesh: mesh1Out.mesh },
    })
    const mesh1Status = SpatialInspectMeshOutputSchema.parse(
      inspectMesh1.kind === "sync" ? inspectMesh1.response.data : null,
    )
    expect(mesh1Status.sourceSegmentation).toEqual({ id: "seg-evolving", revision: 1 })
    expect(mesh1Status.isHistorical).toBe(true)
    expect(mesh1Status.latestSourceRevision).toBe(2)

    // 4. Release the late-arriving seg@1 job and verify it NEVER rebinds to seg@2!
    releaseLateWorker!()
    await registry.waitForAllJobs()
    const lateJob = store.getJob(lateSubmit.kind === "job" ? lateSubmit.job.jobId : "")!
    expect(lateJob.status).toBe("succeeded")
    const lateOut = SpatialReconstructOutputSchema.parse(lateJob.result)
    expect(lateOut.sourceSegmentation).toEqual({ id: "seg-evolving", revision: 1 })
    expect(lateOut.sourceMaskVoxelCount).toBe(480) // Strictly seg@1, NOT seg@2 (520)!
    expect(lateOut.isHistorical).toBe(true)
    expect(lateOut.latestSourceRevision).toBe(2)

    const lateRev = store.getRevision(lateOut.mesh)!
    expect(lateRev.sources).toEqual([{ id: "seg-evolving", revision: 1 }])
    expect(MeshPayloadSchema.parse(lateRev.payload).sourceSegmentation).toEqual({
      id: "seg-evolving",
      revision: 1,
    })

    // 5. Reconstruct on seg@2 -> current (isHistorical: false), updated voxelCount=520!
    const r2Submit = await registry.execute({
      operationId: "spatial.reconstruct",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms28-store",
      projectId: "proj-surf",
      idempotencyKey: "evol-mesh-r2",
      input: {
        segmentation: segRev2,
        segmentId: "seg-1-liver",
        meshRole: "formal",
        smoothingIterations: 0,
      },
    })
    await registry.waitForAllJobs()
    const mesh2Out = SpatialReconstructOutputSchema.parse(
      store.getJob(r2Submit.kind === "job" ? r2Submit.job.jobId : "")!.result,
    )
    expect(mesh2Out.sourceSegmentation).toEqual({ id: "seg-evolving", revision: 2 })
    expect(mesh2Out.sourceMaskVoxelCount).toBe(520)
    expect(mesh2Out.isHistorical).toBe(false)
    expect(mesh2Out.latestSourceRevision).toBe(2)
    expect(store.verifyWorkspace().ok).toBe(true)
  })

  it("publishes ZERO mesh artifacts when worker fails or returns invalid mesh output", async () => {
    let mode: "worker-error" | "degenerate" | "empty-nonempty" = "worker-error"
    const { store, registry } = setup({
      async executeSpatialReconstruct(req) {
        if (mode === "worker-error") {
          return {
            ok: false,
            error: {
              code: "WORKER_FAILED",
              message: "Simulated VTK failure",
              retryable: false,
            },
          }
        }
        if (mode === "degenerate") {
          return {
            ok: true,
            result: writeSyntheticStagedSurface(req, {
              degenerateTriangleCount: 4,
            }),
          }
        }
        return {
          ok: true,
          result: writeSyntheticStagedSurface(req, {
            isEmpty: false,
            vertexCount: 0,
            triangleCount: 0,
          }),
        }
      },
    })

    const { segRef } = seedSegmentationRevision(store, { artifactId: "seg-fail" })

    for (const testMode of ["worker-error", "degenerate", "empty-nonempty"] as const) {
      mode = testMode
      const sub = await registry.execute({
        operationId: "spatial.reconstruct",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms28-store",
        projectId: "proj-surf",
        idempotencyKey: `fail-${testMode}`,
        input: {
          segmentation: segRef,
          segmentId: "seg-1-liver",
        },
      })
      await registry.waitForAllJobs()
      const job = store.getJob(sub.kind === "job" ? sub.job.jobId : "")!
      expect(job.status).toBe("failed")
      expect(job.error?.code).toBe("WORKER_FAILED")
      expect(job.receipt).toBeNull()
    }

    expect(store.listArtifacts({ projectId: "proj-surf", kind: "mesh" })).toHaveLength(0)
    expect(store.verifyWorkspace().ok).toBe(true)
  })
})
