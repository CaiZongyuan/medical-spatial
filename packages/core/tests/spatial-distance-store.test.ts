import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type AuthPrincipal,
  MeshPayloadSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SPATIAL_DISTANCE_POINT_ALGORITHM_ID,
  SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION,
  SPATIAL_DISTANCE_SURFACE_ALGORITHM_VERSION,
  SPATIAL_DISTANCE_SURFACE_EXACT_ALGORITHM_ID,
  SPATIAL_RECONSTRUCT_ALGORITHM_ID,
  SPATIAL_RECONSTRUCT_ALGORITHM_VERSION,
  SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
  SPATIAL_RECONSTRUCT_ISOVALUE,
  SURFACE_BINARY_MEDIA_TYPE,
  type WorkerSpatialDistancePointData,
  type WorkerSpatialDistancePointPayload,
  type WorkerSpatialDistanceSurfaceData,
  type WorkerSpatialDistanceSurfacePayload,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  CoreStoreError,
  OperationRegistry,
  type SpatialDistanceWorkerAdapter,
  WorkspaceStore,
  registerDefaultCoreOperations,
} from "../src/index.js"

const WRITER_PRINCIPAL: AuthPrincipal = {
  schemaVersion: 1,
  actorId: "researcher-ms50",
  principalKind: "cli",
  allowedWorkspaces: ["ws-ms50-store"],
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
  actorId: "viewer-ms50",
  principalKind: "cli",
  allowedWorkspaces: ["ws-ms50-store"],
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

function makeRegularGrid(frameId = "frame-ms50-core") {
  return {
    schemaVersion: 1 as const,
    spatial: {
      kind: "patient" as const,
      frameId,
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [10, 10, 8] as [number, number, number],
    voxelToWorld: [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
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

function packMsbgTriangle(): Uint8Array {
  const buf = new ArrayBuffer(24 + 3 * 12 + 3 * 12 + 12)
  const u8 = new Uint8Array(buf)
  u8[0] = 0x4d // M
  u8[1] = 0x53 // S
  u8[2] = 0x42 // B
  u8[3] = 0x47 // G
  const dv = new DataView(buf)
  dv.setUint32(4, 1, true) // version
  dv.setUint32(8, 3, true) // vertexCount
  dv.setUint32(12, 1, true) // triangleCount
  dv.setUint32(16, 3, true) // flags
  dv.setUint32(20, 0, true)
  const f32 = new Float32Array(buf, 24, 18)
  f32.set([0, 0, 0, 4, 0, 0, 0, 4, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1])
  const u32 = new Uint32Array(buf, 24 + 72, 3)
  u32.set([0, 1, 2])
  return u8
}

function seedMeshArtifact(
  store: WorkspaceStore,
  options: {
    projectId: string
    meshId: string
    segId: string
    segmentId: string
    label: string
    frameId?: string
    vertexCount?: number
    triangleCount?: number
    isEmpty?: boolean
    degenerateTriangleCount?: number
    sourceSegRevision?: number
  },
) {
  const frameId = options.frameId ?? "frame-ms50-core"
  const grid = makeRegularGrid(frameId)
  const dummySegBytes = new TextEncoder().encode(`seg-${options.segId}`)
  const existingSegLatest = store.getArtifactLatestRevision(options.segId)
  let segRef = { id: options.segId, revision: options.sourceSegRevision ?? 1 }
  if (existingSegLatest === 0) {
    const segRes = store.putArtifact({
      projectId: options.projectId,
      artifactId: options.segId,
      kind: "segmentation",
      name: `Seg ${options.segId}`,
      actorId: "researcher-ms50",
      idempotencyKey: `seed-seg-${options.projectId}-${options.segId}-r1`,
      operationName: "segmentation.import",
      bytes: dummySegBytes,
      mediaType: "application/json",
      spatial: grid.spatial,
      payload: {
        schemaVersion: 1,
        kind: "segmentation",
        regularGrid: grid,
        segments: [],
      },
    })
    segRef = { id: segRes.revision.id, revision: segRes.revision.revision }
  }

  const msbg = packMsbgTriangle()
  const msbgSha = sha256Hex(msbg)
  const msbgAssetId = `asset-${msbgSha}`
  const isEmpty = options.isEmpty ?? false
  const vCount = options.vertexCount ?? (isEmpty ? 0 : 3)
  const tCount = options.triangleCount ?? (isEmpty ? 0 : 1)
  const degenCount = options.degenerateTriangleCount ?? 0

  const payload = MeshPayloadSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    kind: "mesh",
    meshRole: "formal",
    sourceSegmentation: segRef,
    sourceSegmentationContentSha256: sha256Hex("seg-content"),
    sourceSegmentationLogicalDigestSha256: sha256Hex("seg-logical"),
    sourceLogicalMaskSha256: sha256Hex(`mask-${options.segmentId}`),
    segmentId: options.segmentId,
    segmentNumber: 1,
    label: options.label,
    frameId,
    unit: "mm",
    coordinateSystem: "LPS",
    grid,
    algorithmId: SPATIAL_RECONSTRUCT_ALGORITHM_ID,
    algorithmVersion: SPATIAL_RECONSTRUCT_ALGORITHM_VERSION,
    vtkVersion: "9.7.2",
    isovalue: SPATIAL_RECONSTRUCT_ISOVALUE,
    boundaryPadVoxels: SPATIAL_RECONSTRUCT_BOUNDARY_PAD_VOXELS,
    parameters: {
      smoothingIterations: 0,
      smoothingPassBand: 0.1,
      decimationTargetReduction: 0,
    },
    cacheKeySha256: sha256Hex(`cache-${options.meshId}`),
    isEmpty,
    vertexCount: vCount,
    triangleCount: tCount,
    rawDegenerateTriangleCount: degenCount,
    degenerateTriangleCount: degenCount,
    boundsLPS: isEmpty ? null : [0, 4, 0, 4, 0, 0],
    cropGeometry: null,
    surfaceAreaMm2: isEmpty ? 0 : 8,
    meshEnclosedVolumeMm3: 0,
    sourceMaskVoxelCount: isEmpty ? 0 : 10,
    sourceMaskVolumeMm3: isEmpty ? 0 : 10,
    sourceMaskVolumeMl: isEmpty ? 0 : 0.01,
    volumeMeasurementNote: "test mesh",
    surfaceSha256: sha256Hex(`surf-${options.meshId}`),
    vtpAssetRef: null,
    binaryGeometryAssetRef: {
      assetId: msbgAssetId,
      sha256: msbgSha,
      mediaType: SURFACE_BINARY_MEDIA_TYPE,
      byteLength: msbg.byteLength,
    },
    jobId: "job-seed-mesh",
    computedAt: new Date().toISOString(),
  })

  const meshRes = store.putArtifact({
    projectId: options.projectId,
    artifactId: options.meshId,
    kind: "mesh",
    name: `Mesh ${options.label}`,
    actorId: "researcher-ms50",
    idempotencyKey: `seed-mesh-${options.projectId}-${options.meshId}`,
    operationName: "spatial.reconstruct",
    bytes: msbg,
    mediaType: SURFACE_BINARY_MEDIA_TYPE,
    assetRole: "surface-binary",
    sources: [segRef],
    spatial: grid.spatial,
    payload: payload as unknown as Record<string, unknown>,
  })

  return {
    meshRef: { id: meshRes.revision.id, revision: meshRes.revision.revision },
    segRef,
  }
}

const tempDirs: string[] = []
const openStores: WorkspaceStore[] = []

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()!.close()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function setupStoreAndRegistry(options?: {
  maxWorkerBytes?: number
  reservedInteractiveBytes?: number
}) {
  const dir = mkdtempSync(join(tmpdir(), "ms50-core-"))
  tempDirs.push(dir)
  const store = WorkspaceStore.open({
    workspaceDir: dir,
    workspaceId: "ws-ms50-store",
  })
  openStores.push(store)
  store.createProject({ projectId: "proj-a", name: "Project A" })
  store.createProject({ projectId: "proj-b", name: "Project B" })

  let pointWorkerCalls = 0
  let surfaceWorkerCalls = 0

  const workerAdapter: SpatialDistanceWorkerAdapter = {
    async executeSpatialDistancePoint(req: WorkerSpatialDistancePointPayload) {
      pointWorkerCalls += 1
      const dx = req.pointB[0] - req.pointA[0]
      const dy = req.pointB[1] - req.pointA[1]
      const dz = req.pointB[2] - req.pointA[2]
      const dist = Math.hypot(dx, dy, dz)
      const report = JSON.stringify({ distanceMm: dist })
      const reportBytes = new TextEncoder().encode(report)
      const fileName = "spatial-distance-result.json"
      writeFileSync(join(req.outputDir, fileName), reportBytes)
      const result: WorkerSpatialDistancePointData = {
        schemaVersion: SCHEMA_VERSION,
        status: "ok",
        definition: "point-to-point",
        definitionDescription: "Exact Euclidean LPS distance",
        unit: "mm",
        coordinateSystem: "LPS",
        frameId: req.frameIdA,
        distanceMm: dist,
        pointA: req.pointA,
        pointB: req.pointB,
        midpointLPS: [
          0.5 * (req.pointA[0] + req.pointB[0]),
          0.5 * (req.pointA[1] + req.pointB[1]),
          0.5 * (req.pointA[2] + req.pointB[2]),
        ],
        deltaLPS: [dx, dy, dz],
        isCoincident: dist === 0,
        algorithmId: SPATIAL_DISTANCE_POINT_ALGORITHM_ID,
        algorithmVersion: SPATIAL_DISTANCE_POINT_ALGORITHM_VERSION,
        engineVersion: "0.1.0",
        isApproximation: false,
        approximationSemantics: "exact-double-precision-euclidean",
        precisionMm: 1e-12,
        toleranceMm: 1e-6,
        maxErrorBoundMm: 0,
        distanceLowerBoundMm: dist,
        distanceUpperBoundMm: dist,
        errorModelDescription: "Exact float64",
        resultDigestSha256: sha256Hex(`pt:${dist}:${req.pointA.join(",")}:${req.pointB.join(",")}`),
        stagedResultFileName: fileName,
        stagedResultSha256: sha256Hex(reportBytes),
        stagedResultByteLength: reportBytes.byteLength,
        computedAt: new Date().toISOString(),
      }
      return { ok: true, result }
    },
    async executeSpatialDistanceSurface(req: WorkerSpatialDistanceSurfacePayload) {
      surfaceWorkerCalls += 1
      const report = JSON.stringify({ distanceMm: 5.0 })
      const reportBytes = new TextEncoder().encode(report)
      const fileName = "spatial-distance-result.json"
      writeFileSync(join(req.outputDir, fileName), reportBytes)
      const result: WorkerSpatialDistanceSurfaceData = {
        schemaVersion: SCHEMA_VERSION,
        status: "ok",
        definition: "surface-to-surface",
        definitionDescription: "Exact continuous triangle surface distance",
        unit: "mm",
        coordinateSystem: "LPS",
        frameId: req.meshA.frameId,
        distanceMm: 5.0,
        pointA: [1, 1, 0],
        pointB: [1, 1, 5],
        midpointLPS: [1, 1, 2.5],
        deltaLPS: [0, 0, 5],
        isCoincident: false,
        surfacesIntersect: false,
        featureA: "face-interior",
        featureB: "vertex",
        triangleIndexA: 0,
        triangleIndexB: 0,
        barycentricA: [0.5, 0.25, 0.25],
        barycentricB: [1, 0, 0],
        algorithmId: SPATIAL_DISTANCE_SURFACE_EXACT_ALGORITHM_ID,
        algorithmVersion: SPATIAL_DISTANCE_SURFACE_ALGORITHM_VERSION,
        engineVersion: "0.1.0",
        vtkVersion: null,
        approximationMode: req.approximationMode,
        isApproximation: false,
        approximationSemantics: "exact-continuous-triangle-to-triangle",
        precisionMm: 1e-5,
        toleranceMm: 1e-4,
        maxErrorBoundMm: 0,
        distanceLowerBoundMm: 5.0,
        distanceUpperBoundMm: 5.0,
        errorModelDescription: "Exact continuous triangle-to-triangle",
        meshAVertexCount: req.meshA.expectedVertexCount,
        meshATriangleCount: req.meshA.expectedTriangleCount,
        meshAGeometrySourceFormat: "msbg-f32",
        meshAVertexPrecisionBits: 32,
        meshAMaxEdgeLengthMm: 4.0,
        meshBVertexCount: req.meshB.expectedVertexCount,
        meshBTriangleCount: req.meshB.expectedTriangleCount,
        meshBGeometrySourceFormat: "msbg-f32",
        meshBVertexPrecisionBits: 32,
        meshBMaxEdgeLengthMm: 4.0,
        resultDigestSha256: sha256Hex("surf:5.0"),
        stagedResultFileName: fileName,
        stagedResultSha256: sha256Hex(reportBytes),
        stagedResultByteLength: reportBytes.byteLength,
        computedAt: new Date().toISOString(),
      }
      return { ok: true, result }
    },
  }

  const registry = new OperationRegistry({
    resolveStore: () => store,
  })
  registerDefaultCoreOperations(registry, {
    workerAdapter: {
      executeProbeCompute: async () => ({
        ok: false,
        error: { code: "WORKER_UNAVAILABLE", message: "unused", retryable: false },
      }),
      ...workerAdapter,
    },
    resourceBudget:
      options?.maxWorkerBytes !== undefined
        ? {
            maxWorkerBytes: options.maxWorkerBytes,
            reservedInteractiveBytes: options.reservedInteractiveBytes ?? 0,
          }
        : undefined,
  })

  return {
    store,
    registry,
    getPointWorkerCalls: () => pointWorkerCalls,
    getSurfaceWorkerCalls: () => surfaceWorkerCalls,
  }
}

async function waitForJobTerminal(store: WorkspaceStore, jobId: string) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const job = store.getJob(jobId)
    if (
      job &&
      (job.status === "succeeded" ||
        job.status === "failed" ||
        job.status === "cancelled")
    ) {
      return job
    }
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for job ${jobId}`)
}

describe("MS-50 Core Distance & Landmark Governance, Security & Budget Guards", () => {
  it("enforces D03 auth-before-idempotency for cross-project references and allowedSegments", async () => {
    const { store, registry } = setupStoreAndRegistry()

    const meshA = seedMeshArtifact(store, {
      projectId: "proj-a",
      meshId: "mesh-a",
      segId: "seg-a",
      segmentId: "seg-1-liver",
      label: "Liver",
    })
    const meshB = seedMeshArtifact(store, {
      projectId: "proj-a",
      meshId: "mesh-b",
      segId: "seg-a",
      segmentId: "seg-5-tumor-1",
      label: "Tumor_1",
    })
    const foreignMesh = seedMeshArtifact(store, {
      projectId: "proj-b",
      meshId: "mesh-foreign",
      segId: "seg-b",
      segmentId: "seg-1-liver",
      label: "ForeignLiver",
    })

    // 1. Commit a valid landmark in proj-a with idempotencyKey "idem-pt-1"
    const pt1Res = await registry.execute({
      operationId: "annotation.createPoint",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms50-store",
      projectId: "proj-a",
      idempotencyKey: "idem-pt-1",
      input: {
        label: "L1",
        pointLPS: [1, 2, 3],
        referenceArtifact: meshA.meshRef,
      },
    })
    expect(pt1Res.kind).toBe("sync")

    // Reusing SAME idempotencyKey with a cross-project referenceArtifact MUST fail with PERMISSION_DENIED (NOT IDEMPOTENCY_CONFLICT!)
    await expect(
      registry.execute({
        operationId: "annotation.createPoint",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms50-store",
        projectId: "proj-a",
        idempotencyKey: "idem-pt-1",
        input: {
          label: "L1-stolen",
          pointLPS: [1, 2, 3],
          referenceArtifact: foreignMesh.meshRef,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 2. Commit a valid surface distance job with idempotencyKey "idem-dist-1"
    const distExec = await registry.execute({
      operationId: "spatial.distance",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms50-store",
      projectId: "proj-a",
      idempotencyKey: "idem-dist-1",
      input: {
        definition: "surface-to-surface",
        meshA: meshA.meshRef,
        meshB: meshB.meshRef,
      },
    })
    expect(distExec.kind).toBe("job")
    const doneJob = await waitForJobTerminal(
      store,
      distExec.kind === "job" ? distExec.job.jobId : "",
    )
    expect(doneJob.status).toBe("succeeded")
    const measRef = (doneJob.result as { measurement: { id: string; revision: number } })
      .measurement

    // Reusing SAME idempotencyKey with cross-project meshB MUST return PERMISSION_DENIED BEFORE idempotency!
    await expect(
      registry.execute({
        operationId: "spatial.distance",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms50-store",
        projectId: "proj-a",
        idempotencyKey: "idem-dist-1",
        input: {
          definition: "surface-to-surface",
          meshA: meshA.meshRef,
          meshB: foreignMesh.meshRef,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 3. Principal with restricted allowedSegments MUST be rejected BEFORE idempotency on createPoint, distance, and inspectDistance!
    const restrictedPrincipal = {
      ...WRITER_PRINCIPAL,
      allowedSegments: ["seg-1-liver"],
    } as AuthPrincipal & { allowedSegments: string[] }

    await expect(
      registry.execute({
        operationId: "annotation.createPoint",
        principal: restrictedPrincipal,
        workspaceId: "ws-ms50-store",
        projectId: "proj-a",
        idempotencyKey: "idem-pt-1",
        input: {
          label: "ForbiddenTumorPt",
          pointLPS: [1, 2, 3],
          referenceArtifact: meshB.meshRef,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      registry.execute({
        operationId: "spatial.distance",
        principal: restrictedPrincipal,
        workspaceId: "ws-ms50-store",
        projectId: "proj-a",
        idempotencyKey: "idem-dist-1",
        input: {
          definition: "surface-to-surface",
          meshA: meshA.meshRef,
          meshB: meshB.meshRef,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      registry.execute({
        operationId: "spatial.inspectDistance",
        principal: restrictedPrincipal,
        workspaceId: "ws-ms50-store",
        projectId: "proj-a",
        input: { measurement: measRef },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 4. Read-only principal can inspectDistance, but cannot createPoint or compute spatial.distance
    const inspected = await registry.execute({
      operationId: "spatial.inspectDistance",
      principal: READONLY_PRINCIPAL,
      workspaceId: "ws-ms50-store",
      projectId: "proj-a",
      input: { measurement: measRef },
    })
    expect(inspected.kind).toBe("sync")

    await expect(
      registry.execute({
        operationId: "annotation.createPoint",
        principal: READONLY_PRINCIPAL,
        workspaceId: "ws-ms50-store",
        projectId: "proj-a",
        idempotencyKey: "ro-pt-1",
        input: { label: "RO", pointLPS: [0, 0, 0], frameId: "frame-ms50-core" },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      registry.execute({
        operationId: "spatial.distance",
        principal: READONLY_PRINCIPAL,
        workspaceId: "ws-ms50-store",
        projectId: "proj-a",
        idempotencyKey: "ro-dist-1",
        input: {
          definition: "point-to-point",
          pointA: { kind: "inline", pointLPS: [0, 0, 0], frameId: "frame-ms50-core" },
          pointB: { kind: "inline", pointLPS: [3, 4, 0], frameId: "frame-ms50-core" },
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
  })

  it("enforces Core pre-allocation memory budget (LIMIT_EXCEEDED with 0 worker calls) and pre-enqueue guards", async () => {
    const { store, registry, getSurfaceWorkerCalls } = setupStoreAndRegistry({
      maxWorkerBytes: 2 * 1024 * 1024,
      reservedInteractiveBytes: 1 * 1024 * 1024,
    })

    const hugeA = seedMeshArtifact(store, {
      projectId: "proj-a",
      meshId: "mesh-huge-a",
      segId: "seg-huge",
      segmentId: "seg-1",
      label: "HugeA",
      vertexCount: 200_000,
      triangleCount: 400_000,
    })
    const hugeB = seedMeshArtifact(store, {
      projectId: "proj-a",
      meshId: "mesh-huge-b",
      segId: "seg-huge",
      segmentId: "seg-2",
      label: "HugeB",
      vertexCount: 200_000,
      triangleCount: 400_000,
    })
    const emptyMesh = seedMeshArtifact(store, {
      projectId: "proj-a",
      meshId: "mesh-empty",
      segId: "seg-huge",
      segmentId: "seg-empty",
      label: "EmptyObj",
      isEmpty: true,
    })
    const degenMesh = seedMeshArtifact(store, {
      projectId: "proj-a",
      meshId: "mesh-degen",
      segId: "seg-huge",
      segmentId: "seg-degen",
      label: "DegenObj",
      degenerateTriangleCount: 3,
    })
    const otherFrameMesh = seedMeshArtifact(store, {
      projectId: "proj-a",
      meshId: "mesh-other-frame",
      segId: "seg-other-frame",
      segmentId: "seg-1",
      label: "OtherFrame",
      frameId: "frame-unregistered-other",
    })

    // 1. Pre-allocation memory budget exceeded -> LIMIT_EXCEEDED synchronously before enqueue, 0 worker calls!
    try {
      await registry.execute({
        operationId: "spatial.distance",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms50-store",
        projectId: "proj-a",
        idempotencyKey: "budget-fail-1",
        input: {
          definition: "surface-to-surface",
          meshA: hugeA.meshRef,
          meshB: hugeB.meshRef,
        },
      })
      expect.unreachable("Expected LIMIT_EXCEEDED")
    } catch (err) {
      expect(err).toBeInstanceOf(CoreStoreError)
      const ce = err as CoreStoreError
      expect(ce.code).toBe("LIMIT_EXCEEDED")
      expect(ce.details?.reason).toBe("RESOURCE_BUDGET_EXCEEDED")
      expect(ce.suggestions && ce.suggestions.length).toBeGreaterThan(0)
    }
    expect(getSurfaceWorkerCalls()).toBe(0)

    // 2. Empty mesh rejected synchronously with EMPTY_SURFACE_MESH
    await expect(
      registry.execute({
        operationId: "spatial.distance",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms50-store",
        projectId: "proj-a",
        idempotencyKey: "empty-fail-1",
        input: {
          definition: "surface-to-surface",
          meshA: emptyMesh.meshRef,
          meshB: hugeB.meshRef,
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: { reason: "EMPTY_SURFACE_MESH" },
    })

    // 3. Degenerate mesh metadata rejected synchronously with DEGENERATE_MESH_TRIANGLES
    await expect(
      registry.execute({
        operationId: "spatial.distance",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms50-store",
        projectId: "proj-a",
        idempotencyKey: "degen-fail-1",
        input: {
          definition: "surface-to-surface",
          meshA: degenMesh.meshRef,
          meshB: hugeB.meshRef,
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: { reason: "DEGENERATE_MESH_TRIANGLES" },
    })

    // 4. Frame mismatch rejected synchronously with SPATIAL_MISMATCH
    await expect(
      registry.execute({
        operationId: "spatial.distance",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms50-store",
        projectId: "proj-a",
        idempotencyKey: "frame-fail-1",
        input: {
          definition: "surface-to-surface",
          meshA: hugeA.meshRef,
          meshB: otherFrameMesh.meshRef,
        },
      }),
    ).rejects.toMatchObject({
      code: "SPATIAL_MISMATCH",
      details: { reason: "FRAME_ID_MISMATCH" },
    })

    expect(getSurfaceWorkerCalls()).toBe(0)
  })
})
