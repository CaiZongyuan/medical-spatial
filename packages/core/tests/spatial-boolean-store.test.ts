import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  type AuthPrincipal,
  CONNECTIVITY_RULE_DESCRIPTIONS,
  ComponentsMeasurementPayloadSchema,
  SCHEMA_VERSION,
  SEGMENTATION_BOOLEAN_ALGORITHM_ID,
  SEGMENTATION_BOOLEAN_ALGORITHM_VERSION,
  SEGMENTATION_COMPONENTS_ALGORITHM_ID,
  SEGMENTATION_COMPONENTS_ALGORITHM_VERSION,
  SERVICE_PERMISSIONS,
  SegmentationBooleanOutputSchema,
  SegmentationComponentsOutputSchema,
  type WorkerSegmentationBooleanData,
  type WorkerSegmentationComponentsData,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  CoreStoreError,
  OperationRegistry,
  type SegmentationBooleanWorkerRequest,
  type SegmentationComponentsWorkerRequest,
  type SpatialBooleanWorkerAdapter,
  WorkspaceStore,
  registerDefaultCoreOperations,
} from "../src/index.js"

const WRITER_PRINCIPAL: AuthPrincipal = {
  schemaVersion: 1,
  actorId: "researcher-ms49",
  principalKind: "cli",
  allowedWorkspaces: ["ws-ms49-store"],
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
  actorId: "viewer-ms49",
  principalKind: "cli",
  allowedWorkspaces: ["ws-ms49-store"],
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

function makeRegularGrid(overrides?: Partial<Record<string, unknown>>) {
  return {
    schemaVersion: 1 as const,
    spatial: {
      kind: "patient" as const,
      frameId: "frame-ms49-core",
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [10, 10, 8] as [number, number, number],
    voxelToWorld: [
      1.0, 0, 0, -5,
      0, 1.0, 0, 10,
      0, 0, 2.0, 0,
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
    gridOverrides?: Partial<Record<string, unknown>>
    segments?: Array<{
      segmentId: string
      segmentNumber: number
      label: string
      voxelCount: number
    }>
  },
) {
  const projectId = options.projectId ?? "proj-a"
  const grid = makeRegularGrid(options.gridOverrides)
  const volBytes = new Uint8Array(
    grid.dimensionsXYZ[0] * grid.dimensionsXYZ[1] * grid.dimensionsXYZ[2],
  )
  const volRes = store.putVolume({
    projectId,
    artifactId: `vol-${options.artifactId}`,
    name: `Vol ${options.artifactId}`,
    actorId: "researcher-ms49",
    idempotencyKey: `seed-vol-${options.artifactId}`,
    grid,
    bytes: volBytes,
  })

  const segDefs = options.segments ?? [
    { segmentId: "seg-1-liver", segmentNumber: 1, label: "Liver", voxelCount: 100 },
    { segmentId: "seg-2-tumor", segmentNumber: 2, label: "Tumor", voxelCount: 30 },
  ]

  const ckptBytes = Buffer.alloc(volBytes.byteLength, 0x2a)
  ckptBytes.write(`ckpt-bytes-${options.artifactId}`, 0, "utf8")
  const ckptHolder = store.putVolume({
    projectId,
    artifactId: `aux-ckpt-${options.artifactId}`,
    name: "Aux Ckpt",
    actorId: "researcher-ms49",
    idempotencyKey: `seed-ckpt-${options.artifactId}`,
    grid,
    bytes: ckptBytes,
  })
  const ckptAsset = ckptHolder.revision.assets[0]

  const builtSegments = segDefs.map((s) => {
    const empty = s.voxelCount === 0
    const logicalSha = sha256Hex(`${options.artifactId}:${s.segmentId}:${s.voxelCount}`)
    return {
      segmentId: s.segmentId,
      segmentNumber: s.segmentNumber,
      label: s.label,
      voxelCount: s.voxelCount,
      volumeMm3: s.voxelCount * 2.0,
      volumeMl: (s.voxelCount * 2.0) / 1000,
      bboxIjk: empty ? null : ([1, 5, 1, 5, 1, 4] as [number, number, number, number, number, number]),
      nonEmptySlices: empty ? [] : [1, 2, 3],
      nonEmptySliceCount: empty ? 0 : 3,
      referencedFrameCount: empty ? 0 : 3,
      zeroFilledSliceCount: empty ? 8 : 5,
      sliceDigestsSha256: Array.from({ length: grid.dimensionsXYZ[2] }, (_, z) =>
        sha256Hex(`${s.segmentId}:slice:${z}`),
      ),
      logicalMaskSha256: logicalSha,
      objectDigestSha256: sha256Hex(`obj:${logicalSha}`),
      checkpointAssetId: empty ? null : ckptAsset.assetId,
      checkpointAsset: empty ? null : ckptAsset,
      checkpointIndex: {
        schemaVersion: SCHEMA_VERSION,
        encodingVersion: 1 as const,
        codec: "zstd" as const,
        compressionLevel: 1,
        chunkDepthZ: 8,
        segmentNumber: s.segmentNumber,
        segmentLabel: s.label,
        referenceGrid: grid,
        empty,
        bboxXYZ: empty ? null : ([1, 5, 1, 5, 1, 4] as [number, number, number, number, number, number]),
        localDimsXYZ: empty ? ([0, 0, 0] as [number, number, number]) : ([4, 4, 3] as [number, number, number]),
        rowStrideBytes: empty ? 0 : 1,
        voxelCount: s.voxelCount,
        logicalMaskSha256: logicalSha,
        payloadByteLength: empty ? 0 : ckptBytes.byteLength,
        indexByteLength: empty ? 0 : 2,
        chunks: empty
          ? []
          : [
              {
                chunkIndex: 0,
                localZStart: 0,
                localZEnd: 3,
                globalZStart: 1,
                globalZEnd: 4,
                byteOffset: 0,
                compressedByteLength: ckptBytes.byteLength,
                uncompressedByteLength: 12,
                compressedSha256: sha256Hex(ckptBytes),
                uncompressedSha256: sha256Hex("uncomp"),
              },
            ],
      },
      sourceFrameCount: 0,
      sourceSopReferences: [],
    }
  })

  const payload = {
    schemaVersion: SCHEMA_VERSION,
    kind: "segmentation",
    targetVolume: { id: volRes.revision.id, revision: volRes.revision.revision },
    grid,
    regularGrid: grid,
    overlapPolicy: "allow-overlap",
    approvedHead: null,
    referenceStatus: "unapproved-reference",
    sourceSeg: null,
    segmentCount: builtSegments.length,
    segments: builtSegments,
    overlapSummary: [],
    contentDigestSha256: sha256Hex(`content:${options.artifactId}`),
    segmentationLogicalDigestSha256: sha256Hex(`logical:${options.artifactId}`),
  }

  const now = "2026-12-15T12:00:00.000Z"
  const contentSha = sha256Hex(JSON.stringify(payload))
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
        `Segmentation ${options.artifactId}`,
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
        `Segmentation ${options.artifactId}`,
        JSON.stringify(grid.spatial),
        JSON.stringify(payload),
        JSON.stringify({
          operationId: "op-seed",
          operationVersion: "1.0.0",
          engineVersion: "0.1.0",
          parametersHash: sha256Hex(options.artifactId),
          actorId: "researcher-ms49",
          createdAt: now,
        }),
        contentSha,
        now,
      )
    for (const s of builtSegments) {
      if (s.checkpointAsset) {
        rawDb
          .prepare(
            "INSERT OR IGNORE INTO revision_assets (artifact_id, revision, role, asset_id, media_type) VALUES (?, 1, ?, ?, ?)",
          )
          .run(
            options.artifactId,
            `segment-${s.segmentNumber}-checkpoint`,
            s.checkpointAsset.assetId,
            s.checkpointAsset.mediaType,
          )
      }
    }
    rawDb
      .prepare(
        "INSERT OR IGNORE INTO source_edges (artifact_id, revision, source_artifact_id, source_revision, relation) VALUES (?, 1, ?, ?, 'derived-from')",
      )
      .run(options.artifactId, volRes.revision.id, volRes.revision.revision)
  } finally {
    rawDb.close()
  }

  const revision = store.getRevision({ id: options.artifactId, revision: 1 })!
  return {
    segRef: { id: options.artifactId, revision: 1 },
    grid,
    revision,
  }
}

function makeStubBooleanAdapter(opts?: {
  onBooleanCall?: (req: SegmentationBooleanWorkerRequest) => void
  onComponentsCall?: (req: SegmentationComponentsWorkerRequest) => void
}): SpatialBooleanWorkerAdapter {
  return {
    async executeSegmentationBoolean(request) {
      opts?.onBooleanCall?.(request)
      mkdirSync(request.outputDir, { recursive: true })
      const leftCount = request.leftSegment.checkpointManifest.voxelCount
      const rightCount = request.rightSegment.checkpointManifest.voxelCount
      const resCount =
        request.operation === "union"
          ? leftCount + rightCount - Math.min(leftCount, rightCount, 10)
          : request.operation === "intersect"
            ? Math.min(leftCount, rightCount, 10)
            : Math.max(0, leftCount - Math.min(leftCount, rightCount, 10))
      const logicalSha = sha256Hex(
        `bool:${request.operation}:${request.leftSegment.sourceLogicalMaskSha256}:${request.rightSegment.sourceLogicalMaskSha256}`,
      )
      const ckptFile = `bool-${request.operation}-stub.bin`
      const ckptBytes = Buffer.from(`staged-${logicalSha.slice(0, 16)}`)
      writeFileSync(join(request.outputDir, ckptFile), ckptBytes)
      const empty = resCount === 0
      const nz = request.leftGrid.dimensionsXYZ[2]

      const result: WorkerSegmentationBooleanData = {
        schemaVersion: SCHEMA_VERSION,
        status: "ok",
        operation: request.operation,
        algorithmId: SEGMENTATION_BOOLEAN_ALGORITHM_ID,
        algorithmVersion: SEGMENTATION_BOOLEAN_ALGORITHM_VERSION,
        affineDeterminant: 2.0,
        voxelVolumeMm3: 2.0,
        leftVoxelCount: leftCount,
        rightVoxelCount: rightCount,
        resultSegment: {
          segmentId: request.outputSegmentId,
          segmentNumber: request.outputSegmentNumber,
          label: request.outputSegmentLabel,
          voxelCount: resCount,
          volumeMm3: resCount * 2.0,
          volumeMl: (resCount * 2.0) / 1000,
          bboxIjk: empty ? null : [1, 5, 1, 5, 1, 4],
          nonEmptySlices: empty ? [] : [1, 2, 3],
          nonEmptySliceCount: empty ? 0 : 3,
          sliceDigestsSha256: Array.from({ length: nz }, (_, z) =>
            sha256Hex(`res-slice:${z}:${logicalSha}`),
          ),
          logicalMaskSha256: logicalSha,
          objectDigestSha256: sha256Hex(`obj:${logicalSha}`),
          checkpointManifest: {
            schemaVersion: SCHEMA_VERSION,
            encodingVersion: 1,
            codec: "zstd",
            compressionLevel: 1,
            chunkDepthZ: 8,
            segmentNumber: request.outputSegmentNumber,
            segmentLabel: request.outputSegmentLabel,
            referenceGrid: request.leftGrid,
            empty,
            bboxXYZ: empty ? null : [1, 5, 1, 5, 1, 4],
            localDimsXYZ: empty ? [0, 0, 0] : [4, 4, 3],
            rowStrideBytes: empty ? 0 : 1,
            voxelCount: resCount,
            logicalMaskSha256: logicalSha,
            payloadByteLength: empty ? 0 : ckptBytes.byteLength,
            indexByteLength: empty ? 0 : 2,
            chunks: empty
              ? []
              : [
                  {
                    chunkIndex: 0,
                    localZStart: 0,
                    localZEnd: 3,
                    globalZStart: 1,
                    globalZEnd: 4,
                    byteOffset: 0,
                    compressedByteLength: ckptBytes.byteLength,
                    uncompressedByteLength: 12,
                    compressedSha256: sha256Hex(ckptBytes),
                    uncompressedSha256: sha256Hex("uncomp"),
                  },
                ],
          },
          stagedCheckpointFileName: empty ? null : ckptFile,
          stagedCheckpointSha256: empty ? null : sha256Hex(ckptBytes),
          stagedCheckpointByteLength: empty ? 0 : ckptBytes.byteLength,
        },
        newSegmentOverlaps: [],
        computedAt: "2026-12-15T12:00:00.000Z",
      }
      return { ok: true, result }
    },
    async executeSegmentationComponents(request) {
      opts?.onComponentsCall?.(request)
      mkdirSync(request.outputDir, { recursive: true })
      const comp1Sha = sha256Hex(`comp1:${request.segment.sourceLogicalMaskSha256}:${request.connectivity}`)
      const comp2Sha = sha256Hex(`comp2:${request.segment.sourceLogicalMaskSha256}:${request.connectivity}`)
      const components = [
        {
          componentId: "comp-001",
          rank: 1,
          voxelCount: 70,
          volumeMm3: 140,
          volumeMl: 0.14,
          bboxIjk: [1, 5, 1, 5, 1, 4] as [number, number, number, number, number, number],
          centroidIjk: [2.5, 2.5, 2.0] as [number, number, number],
          centroidLPS: [-2.5, 12.5, 4.0] as [number, number, number],
          anchorVoxelIjk: [2, 2, 2] as [number, number, number],
          anchorLPS: [-3.0, 12.0, 4.0] as [number, number, number],
          touchesBoundary: false,
          componentMaskSha256: comp1Sha,
        },
        {
          componentId: "comp-002",
          rank: 2,
          voxelCount: 30,
          volumeMm3: 60,
          volumeMl: 0.06,
          bboxIjk: [6, 9, 6, 9, 4, 7] as [number, number, number, number, number, number],
          centroidIjk: [7.0, 7.0, 5.0] as [number, number, number],
          centroidLPS: [2.0, 17.0, 10.0] as [number, number, number],
          anchorVoxelIjk: [7, 7, 5] as [number, number, number],
          anchorLPS: [2.0, 17.0, 10.0] as [number, number, number],
          touchesBoundary: false,
          componentMaskSha256: comp2Sha,
        },
      ].filter((c) => c.voxelCount >= request.minVoxels)

      const reportFile = "segmentation-components-result.json"
      const reportBytes = Buffer.from(JSON.stringify({ components }), "utf8")
      writeFileSync(join(request.outputDir, reportFile), reportBytes)

      let extractedSegment: WorkerSegmentationComponentsData["extractedSegment"] = null
      let extractedRank: number | null = null
      let extractedCompId: string | null = null
      if (request.extractComponentRank !== undefined) {
        const chosen = components.find((c) => c.rank === request.extractComponentRank)
        if (!chosen) {
          return {
            ok: false,
            error: {
              code: "RESOURCE_NOT_FOUND",
              message: `Requested component rank ${request.extractComponentRank} not found.`,
              retryable: false,
            },
          }
        }
        extractedRank = chosen.rank
        extractedCompId = chosen.componentId
        const ckptFile = `comp-r${chosen.rank}.bin`
        const ckptBytes = Buffer.from(`comp-ckpt-${chosen.componentMaskSha256.slice(0, 12)}`)
        writeFileSync(join(request.outputDir, ckptFile), ckptBytes)
        const segNum = request.extractSegmentNumber ?? 1
        const segLabel = request.extractSegmentLabel ?? `Comp ${chosen.rank}`
        const nz = request.grid.dimensionsXYZ[2]
        extractedSegment = {
          segmentId: request.extractSegmentId ?? `seg-${segNum}-comp`,
          segmentNumber: segNum,
          label: segLabel,
          voxelCount: chosen.voxelCount,
          volumeMm3: chosen.volumeMm3,
          volumeMl: chosen.volumeMl,
          bboxIjk: chosen.bboxIjk,
          nonEmptySlices: [1, 2, 3],
          nonEmptySliceCount: 3,
          sliceDigestsSha256: Array.from({ length: nz }, (_, z) =>
            sha256Hex(`comp-slice:${z}:${chosen.componentMaskSha256}`),
          ),
          logicalMaskSha256: chosen.componentMaskSha256,
          objectDigestSha256: sha256Hex(`obj:${chosen.componentMaskSha256}`),
          checkpointManifest: {
            schemaVersion: SCHEMA_VERSION,
            encodingVersion: 1,
            codec: "zstd",
            compressionLevel: 1,
            chunkDepthZ: 8,
            segmentNumber: segNum,
            segmentLabel: segLabel,
            referenceGrid: request.grid,
            empty: false,
            bboxXYZ: chosen.bboxIjk,
            localDimsXYZ: [
              chosen.bboxIjk[1] - chosen.bboxIjk[0],
              chosen.bboxIjk[3] - chosen.bboxIjk[2],
              chosen.bboxIjk[5] - chosen.bboxIjk[4],
            ],
            rowStrideBytes: 1,
            voxelCount: chosen.voxelCount,
            logicalMaskSha256: chosen.componentMaskSha256,
            payloadByteLength: ckptBytes.byteLength,
            indexByteLength: 2,
            chunks: [
              {
                chunkIndex: 0,
                localZStart: 0,
                localZEnd: chosen.bboxIjk[5] - chosen.bboxIjk[4],
                globalZStart: chosen.bboxIjk[4],
                globalZEnd: chosen.bboxIjk[5],
                byteOffset: 0,
                compressedByteLength: ckptBytes.byteLength,
                uncompressedByteLength:
                  (chosen.bboxIjk[5] - chosen.bboxIjk[4]) *
                  (chosen.bboxIjk[3] - chosen.bboxIjk[2]),
                compressedSha256: sha256Hex(ckptBytes),
                uncompressedSha256: sha256Hex("uncomp"),
              },
            ],
          },
          stagedCheckpointFileName: ckptFile,
          stagedCheckpointSha256: sha256Hex(ckptBytes),
          stagedCheckpointByteLength: ckptBytes.byteLength,
        }
      }

      const result: WorkerSegmentationComponentsData = {
        schemaVersion: SCHEMA_VERSION,
        status: "ok",
        algorithmId: SEGMENTATION_COMPONENTS_ALGORITHM_ID,
        algorithmVersion: SEGMENTATION_COMPONENTS_ALGORITHM_VERSION,
        connectivity: request.connectivity,
        connectivityDescription: CONNECTIVITY_RULE_DESCRIPTIONS[request.connectivity],
        minVoxels: request.minVoxels,
        affineDeterminant: 2.0,
        voxelVolumeMm3: 2.0,
        totalSourceVoxels: 100,
        totalSourceVolumeMm3: 200,
        totalSourceVolumeMl: 0.2,
        totalComponentCount: 2,
        filteredComponentCount: components.length,
        excludedComponentCount: 2 - components.length,
        components,
        extractedComponentRank: extractedRank,
        extractedComponentId: extractedCompId,
        extractedSegment,
        extractedSegmentOverlaps: [],
        stagedReportFileName: reportFile,
        stagedReportSha256: sha256Hex(reportBytes),
        stagedReportByteLength: reportBytes.byteLength,
        computedAt: "2026-12-15T12:00:00.000Z",
      }
      return { ok: true, result }
    },
  }
}

describe("MS-49 Boolean Set Ops & Connected Components Core Store Tests", () => {
  const tempDirs: string[] = []
  const openStores: WorkspaceStore[] = []

  afterEach(() => {
    for (const s of openStores.splice(0)) {
      s.close()
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function setupWorkspace(
    adapter?: SpatialBooleanWorkerAdapter,
    resourceBudget?: { maxWorkerBytes?: number; reservedInteractiveBytes?: number },
  ) {
    const dir = mkdtempSync(join(tmpdir(), "ms49-core-"))
    tempDirs.push(dir)
    const store = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-ms49-store",
    })
    openStores.push(store)
    store.createProject({ projectId: "proj-a", name: "Project A" })
    store.createProject({ projectId: "proj-b", name: "Project B" })
    const registry = new OperationRegistry({ resolveStore: () => store })
    registerDefaultCoreOperations(registry, {
      resourceBudget,
      workerAdapter: {
        executeProbeCompute: async () => ({
          ok: false,
          error: { code: "WORKER_UNAVAILABLE", message: "unused", retryable: false },
        }),
        ...(adapter ?? makeStubBooleanAdapter()),
      },
    })
    return { store, registry }
  }

  it("enforces D03 auth-first (cross-project ownership + allowedSegments) BEFORE idempotency replay/conflict", async () => {
    const { store, registry } = setupWorkspace()
    const segA = seedSegmentationRevision(store, {
      artifactId: "seg-proj-a",
      projectId: "proj-a",
    })
    const segB = seedSegmentationRevision(store, {
      artifactId: "seg-proj-b",
      projectId: "proj-b",
    })

    // 1. Read-only principal rejected with PERMISSION_DENIED on both boolean and components
    await expect(
      registry.execute({
        operationId: "segmentation.subtract",
        principal: READONLY_PRINCIPAL,
        workspaceId: "ws-ms49-store",
        projectId: "proj-a",
        idempotencyKey: "k-ro-bool",
        input: {
          left: { segmentation: segA.segRef, segmentId: "seg-1-liver" },
          right: { segmentation: segA.segRef, segmentId: "seg-2-tumor" },
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      registry.execute({
        operationId: "segmentation.components",
        principal: READONLY_PRINCIPAL,
        workspaceId: "ws-ms49-store",
        projectId: "proj-a",
        idempotencyKey: "k-ro-cc",
        input: {
          segmentation: segA.segRef,
          segmentId: "seg-1-liver",
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 2. Establish a committed idempotency key for writer in proj-a
    const first = await registry.execute({
      operationId: "segmentation.subtract",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms49-store",
      projectId: "proj-a",
      idempotencyKey: "k-auth-first-bool",
      input: {
        left: { segmentation: segA.segRef, segmentId: "seg-1-liver" },
        right: { segmentation: segA.segRef, segmentId: "seg-2-tumor" },
      },
    })
    expect(first.kind).toBe("job")
    await registry.waitForAllJobs()

    // 3. Reusing THE SAME idempotencyKey with a cross-project right operand MUST return PERMISSION_DENIED (403), NEVER IDEMPOTENCY_CONFLICT (409)!
    await expect(
      registry.execute({
        operationId: "segmentation.subtract",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms49-store",
        projectId: "proj-a",
        idempotencyKey: "k-auth-first-bool",
        input: {
          left: { segmentation: segA.segRef, segmentId: "seg-1-liver" },
          right: { segmentation: segB.segRef, segmentId: "seg-2-tumor" },
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 4. Reusing THE SAME idempotencyKey after principal's allowedSegments is revoked MUST return PERMISSION_DENIED (403), NEVER replay!
    const restrictedPrincipal = {
      ...WRITER_PRINCIPAL,
      allowedSegments: ["seg-1-liver"], // seg-2-tumor is NOT allowed!
    } as AuthPrincipal & { allowedSegments: string[] }

    await expect(
      registry.execute({
        operationId: "segmentation.subtract",
        principal: restrictedPrincipal,
        workspaceId: "ws-ms49-store",
        projectId: "proj-a",
        idempotencyKey: "k-auth-first-bool",
        input: {
          left: { segmentation: segA.segRef, segmentId: "seg-1-liver" },
          right: { segmentation: segA.segRef, segmentId: "seg-2-tumor" },
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "SEGMENT_NOT_AUTHORIZED" }),
    })

    // Same D03 auth-first check for segmentation.components
    const firstCc = await registry.execute({
      operationId: "segmentation.components",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms49-store",
      projectId: "proj-a",
      idempotencyKey: "k-auth-first-cc",
      input: {
        segmentation: segA.segRef,
        segmentId: "seg-2-tumor",
      },
    })
    expect(firstCc.kind).toBe("job")
    await registry.waitForAllJobs()

    await expect(
      registry.execute({
        operationId: "segmentation.components",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms49-store",
        projectId: "proj-a",
        idempotencyKey: "k-auth-first-cc",
        input: {
          segmentation: segB.segRef,
          segmentId: "seg-2-tumor",
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      registry.execute({
        operationId: "segmentation.components",
        principal: restrictedPrincipal,
        workspaceId: "ws-ms49-store",
        projectId: "proj-a",
        idempotencyKey: "k-auth-first-cc",
        input: {
          segmentation: segA.segRef,
          segmentId: "seg-2-tumor",
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "SEGMENT_NOT_AUTHORIZED" }),
    })

    // 5. Additional D03 auth-before-idempotency vectors:
    // 5a. Cross-project expectedHead with reused idempotencyKey -> PERMISSION_DENIED (never IDEMPOTENCY_CONFLICT)
    await expect(
      registry.execute({
        operationId: "segmentation.subtract",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms49-store",
        projectId: "proj-a",
        idempotencyKey: "k-auth-first-bool",
        input: {
          left: { segmentation: segA.segRef, segmentId: "seg-1-liver" },
          right: { segmentation: segA.segRef, segmentId: "seg-2-tumor" },
          outputMode: "draft-segment",
          draftId: "draft-dummy",
          expectedHead: segB.segRef,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      registry.execute({
        operationId: "segmentation.components",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms49-store",
        projectId: "proj-a",
        idempotencyKey: "k-auth-first-cc",
        input: {
          segmentation: segA.segRef,
          segmentId: "seg-1-liver",
          createDraftFromComponentRank: 1,
          expectedHead: segB.segRef,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 5b. Unauthorized outputSegmentId even in derived-segmentation mode -> PERMISSION_DENIED (SEGMENT_NOT_AUTHORIZED)
    await expect(
      registry.execute({
        operationId: "segmentation.subtract",
        principal: restrictedPrincipal,
        workspaceId: "ws-ms49-store",
        projectId: "proj-a",
        idempotencyKey: "k-auth-first-bool",
        input: {
          left: { segmentation: segA.segRef, segmentId: "seg-1-liver" },
          right: { segmentation: segA.segRef, segmentId: "seg-1-liver" },
          outputMode: "derived-segmentation",
          outputSegmentId: "seg-2-tumor",
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "SEGMENT_NOT_AUTHORIZED" }),
    })

    // 5c. Unauthorized componentSegmentId on segmentation.components -> PERMISSION_DENIED (SEGMENT_NOT_AUTHORIZED)
    await expect(
      registry.execute({
        operationId: "segmentation.components",
        principal: restrictedPrincipal,
        workspaceId: "ws-ms49-store",
        projectId: "proj-a",
        idempotencyKey: "k-auth-first-cc",
        input: {
          segmentation: segA.segRef,
          segmentId: "seg-1-liver",
          createDraftFromComponentRank: 1,
          componentSegmentId: "seg-2-tumor",
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "SEGMENT_NOT_AUTHORIZED" }),
    })
  })

  it("rejects mismatched grids before enqueueing any job (0 artifacts created) and ignores hidden displayState", async () => {
    let workerCallCount = 0
    const { store, registry } = setupWorkspace(
      makeStubBooleanAdapter({
        onBooleanCall: () => {
          workerCallCount += 1
        },
      }),
    )
    const seg1 = seedSegmentationRevision(store, { artifactId: "seg-g1" })
    const segDiffGrid = seedSegmentationRevision(store, {
      artifactId: "seg-g2-shifted",
      gridOverrides: {
        voxelToWorld: [
          1.0, 0, 0, -4.5, // shifted origin by +0.5 mm!
          0, 1.0, 0, 10,
          0, 0, 2.0, 0,
          0, 0, 0, 1,
        ],
      },
    })

    const beforeArtifacts = store.listArtifacts({ projectId: "proj-a" }).length

    // Mismatched grid rejected synchronously at enqueue with SPATIAL_MISMATCH + concrete gridDiff
    let caught: CoreStoreError | null = null
    try {
      await registry.execute({
        operationId: "segmentation.union",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms49-store",
        projectId: "proj-a",
        idempotencyKey: "k-mismatch-grid",
        input: {
          left: { segmentation: seg1.segRef, segmentId: "seg-1-liver" },
          right: { segmentation: segDiffGrid.segRef, segmentId: "seg-2-tumor" },
        },
      })
    } catch (err) {
      caught = err as CoreStoreError
    }
    expect(caught).toBeInstanceOf(CoreStoreError)
    expect(caught?.code).toBe("SPATIAL_MISMATCH")
    expect(
      (caught?.details?.gridDiff as { originDeltaMm?: number } | undefined)
        ?.originDeltaMm,
    ).toBeCloseTo(0.5, 5)
    expect(workerCallCount).toBe(0)
    expect(store.listArtifacts({ projectId: "proj-a" }).length).toBe(
      beforeArtifacts,
    )

    // Hidden displayState invariance: visible vs hidden produces bit-identical logicalMaskSha256 & voxelCount
    const resVisible = await registry.execute({
      operationId: "segmentation.subtract",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms49-store",
      projectId: "proj-a",
      idempotencyKey: "k-disp-visible",
      input: {
        left: { segmentation: seg1.segRef, segmentId: "seg-1-liver" },
        right: { segmentation: seg1.segRef, segmentId: "seg-2-tumor" },
        displayState: [
          { segmentId: "seg-1-liver", visible: true, opacity: 1.0 },
          { segmentId: "seg-2-tumor", visible: true, opacity: 1.0 },
        ],
      },
    })
    const resHidden = await registry.execute({
      operationId: "segmentation.subtract",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms49-store",
      projectId: "proj-a",
      idempotencyKey: "k-disp-hidden",
      input: {
        left: { segmentation: seg1.segRef, segmentId: "seg-1-liver" },
        right: { segmentation: seg1.segRef, segmentId: "seg-2-tumor" },
        displayState: [
          { segmentId: "seg-1-liver", visible: false, opacity: 0.0 },
          { segmentId: "seg-2-tumor", visible: false, opacity: 0.0 },
        ],
      },
    })
    await registry.waitForAllJobs()
    expect(resVisible.kind).toBe("job")
    expect(resHidden.kind).toBe("job")
    const outVis = SegmentationBooleanOutputSchema.parse(
      store.getJob(resVisible.kind === "job" ? resVisible.job.jobId : "")!.result,
    )
    const outHid = SegmentationBooleanOutputSchema.parse(
      store.getJob(resHidden.kind === "job" ? resHidden.job.jobId : "")!.result,
    )
    expect(outVis.displayStateIgnored).toBe(true)
    expect(outHid.displayStateIgnored).toBe(true)
    expect(outVis.resultLogicalMaskSha256).toBe(outHid.resultLogicalMaskSha256)
    expect(outVis.resultVoxelCount).toBe(outHid.resultVoxelCount)
    expect(outVis.approvedHead).toBeNull()
  })

  it("supports writing boolean result into an open draft with expectedHead validation & links source edges", async () => {
    const { store, registry } = setupWorkspace()
    const segLeft = seedSegmentationRevision(store, { artifactId: "seg-left" })
    const segRight = seedSegmentationRevision(store, { artifactId: "seg-right" })

    const createdDraft = store.createDraft({
      projectId: "proj-a",
      base: segLeft.segRef,
      actorId: WRITER_PRINCIPAL.actorId,
      idempotencyKey: "k-draft-open",
      inputHash: sha256Hex("k-draft-open"),
    })

    // Stale expectedHead MUST be rejected with REVISION_CONFLICT
    await expect(
      registry.execute({
        operationId: "segmentation.subtract",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms49-store",
        projectId: "proj-a",
        idempotencyKey: "k-draft-stale",
        input: {
          left: { segmentation: segLeft.segRef, segmentId: "seg-1-liver" },
          right: { segmentation: segRight.segRef, segmentId: "seg-2-tumor" },
          outputMode: "draft-segment",
          draftId: createdDraft.draft.draftId,
          expectedHead: { id: segLeft.segRef.id, revision: 99 },
          outputSegmentLabel: "Liver minus Tumor",
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({ reason: "STALE_DRAFT_HEAD" }),
    })

    // Valid expectedHead advances draft.head atomically without mutating segLeft@1 or segRight@1
    const execRes = await registry.execute({
      operationId: "segmentation.subtract",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms49-store",
      projectId: "proj-a",
      idempotencyKey: "k-draft-valid",
      input: {
        left: { segmentation: segLeft.segRef, segmentId: "seg-1-liver" },
        right: { segmentation: segRight.segRef, segmentId: "seg-2-tumor" },
        outputMode: "draft-segment",
        draftId: createdDraft.draft.draftId,
        expectedHead: createdDraft.draft.head,
        outputSegmentLabel: "Liver minus Tumor",
      },
    })
    expect(execRes.kind).toBe("job")
    await registry.waitForAllJobs()
    const finalJob = store.getJob(execRes.kind === "job" ? execRes.job.jobId : "")!
    expect(finalJob.status).toBe("succeeded")
    const out = SegmentationBooleanOutputSchema.parse(finalJob.result)
    expect(out.outputMode).toBe("draft-segment")
    expect(out.segmentation).toEqual({ id: segLeft.segRef.id, revision: 2 })
    expect(out.draft?.head).toEqual({ id: segLeft.segRef.id, revision: 2 })
    expect(out.sources).toEqual([segLeft.segRef, segRight.segRef])

    // Verify source edges link to BOTH segLeft@1 and segRight@1 and store integrity is clean
    const committedRev = store.getRevision(out.segmentation)!
    expect(committedRev.parentRevision).toBe(1)
    expect(committedRev.sources).toEqual([segLeft.segRef, segRight.segRef])
    expect(store.getRevision(segLeft.segRef)!.contentSha256).toBe(
      segLeft.revision.contentSha256,
    )
    expect(store.verifyWorkspace().ok).toBe(true)
  })

  it("promotes a selected connected component into a new editable draft with D03 idempotency & expectedHead check", async () => {
    const { store, registry } = setupWorkspace()
    const segSrc = seedSegmentationRevision(store, { artifactId: "seg-cc-src" })

    // Stale expectedHead rejected with REVISION_CONFLICT
    await expect(
      registry.execute({
        operationId: "segmentation.components",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms49-store",
        projectId: "proj-a",
        idempotencyKey: "k-cc-stale-head",
        input: {
          segmentation: segSrc.segRef,
          segmentId: "seg-1-liver",
          connectivity: "18-edge",
          createDraftFromComponentRank: 2,
          expectedHead: { id: segSrc.segRef.id, revision: 99 },
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({ reason: "STALE_DRAFT_HEAD" }),
    })

    // Valid creation of measurement + component segmentation + open draft
    const first = await registry.execute({
      operationId: "segmentation.components",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms49-store",
      projectId: "proj-a",
      idempotencyKey: "k-cc-create-draft",
      input: {
        segmentation: segSrc.segRef,
        segmentId: "seg-1-liver",
        connectivity: "18-edge",
        createDraftFromComponentRank: 2,
        expectedHead: segSrc.segRef,
        componentSegmentLabel: "Selected Island 2",
      },
    })
    expect(first.kind).toBe("job")
    await registry.waitForAllJobs()
    const job1 = store.getJob(first.kind === "job" ? first.job.jobId : "")!
    expect(job1.error).toBeNull()
    expect(job1.status).toBe("succeeded")
    const out1 = SegmentationComponentsOutputSchema.parse(job1.result)

    expect(out1.connectivity).toBe("18-edge")
    expect(out1.filteredComponentCount).toBe(2)
    expect(out1.extractedComponentRank).toBe(2)
    expect(out1.extractedComponentId).toBe("comp-002")
    expect(out1.componentSegmentation).not.toBeNull()
    expect(out1.draft).not.toBeNull()
    expect(out1.draft?.base).toEqual(out1.componentSegmentation)
    expect(out1.draft?.baseApproved).toBeNull()
    expect(out1.draft?.head).toEqual(out1.componentSegmentation)

    const measRev = store.getRevision(out1.measurement)!
    const measPayload = ComponentsMeasurementPayloadSchema.parse(measRev.payload)
    expect(measPayload.measurementKind).toBe("segmentation.components")
    expect(measRev.sources).toEqual([segSrc.segRef])

    const compSegRev = store.getRevision(out1.componentSegmentation!)!
    expect(compSegRev.sources).toEqual([segSrc.segRef])

    // D03 Idempotency replay returns the exact same job & draft without duplicating artifacts
    const replay = await registry.execute({
      operationId: "segmentation.components",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms49-store",
      projectId: "proj-a",
      idempotencyKey: "k-cc-create-draft",
      input: {
        segmentation: segSrc.segRef,
        segmentId: "seg-1-liver",
        connectivity: "18-edge",
        createDraftFromComponentRank: 2,
        expectedHead: segSrc.segRef,
        componentSegmentLabel: "Selected Island 2",
      },
    })
    expect(replay.kind).toBe("job")
    expect(replay.response.replayed).toBe(true)
    expect(replay.kind === "job" ? replay.job.jobId : "").toBe(job1.jobId)

    // Same idempotencyKey with different rank MUST fail with IDEMPOTENCY_CONFLICT
    await expect(
      registry.execute({
        operationId: "segmentation.components",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms49-store",
        projectId: "proj-a",
        idempotencyKey: "k-cc-create-draft",
        input: {
          segmentation: segSrc.segRef,
          segmentId: "seg-1-liver",
          connectivity: "18-edge",
          createDraftFromComponentRank: 1,
          expectedHead: segSrc.segRef,
          componentSegmentLabel: "Selected Island 2",
        },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })

    expect(store.verifyWorkspace().ok).toBe(true)
  })

  it("enforces pre-allocation LIMIT_EXCEEDED memory budgets before calling worker and preserves segmentNumber when replacing draft segment", async () => {
    // 1. Pre-allocation LIMIT_EXCEEDED in Core before dispatching worker
    let boolWorkerCalls = 0
    let ccWorkerCalls = 0
    const tight = setupWorkspace(
      makeStubBooleanAdapter({
        onBooleanCall: () => {
          boolWorkerCalls += 1
        },
        onComponentsCall: () => {
          ccWorkerCalls += 1
        },
      }),
      { maxWorkerBytes: 2048, reservedInteractiveBytes: 1024 },
    )
    const segTight = seedSegmentationRevision(tight.store, { artifactId: "seg-tight" })

    const boolExec = await tight.registry.execute({
      operationId: "segmentation.union",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms49-store",
      projectId: "proj-a",
      idempotencyKey: "k-core-oom-bool",
      input: {
        left: { segmentation: segTight.segRef, segmentId: "seg-1-liver" },
        right: { segmentation: segTight.segRef, segmentId: "seg-2-tumor" },
      },
    })
    const ccExec = await tight.registry.execute({
      operationId: "segmentation.components",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms49-store",
      projectId: "proj-a",
      idempotencyKey: "k-core-oom-cc",
      input: {
        segmentation: segTight.segRef,
        segmentId: "seg-1-liver",
        connectivity: "18-edge",
      },
    })
    await tight.registry.waitForAllJobs()
    expect(boolWorkerCalls).toBe(0)
    expect(ccWorkerCalls).toBe(0)

    const boolJob = tight.store.getJob(boolExec.kind === "job" ? boolExec.job.jobId : "")!
    expect(boolJob.status).toBe("failed")
    expect(boolJob.error?.code).toBe("LIMIT_EXCEEDED")
    expect(boolJob.error?.details?.reason).toBe("RESOURCE_BUDGET_EXCEEDED")

    const ccJob = tight.store.getJob(ccExec.kind === "job" ? ccExec.job.jobId : "")!
    expect(ccJob.status).toBe("failed")
    expect(ccJob.error?.code).toBe("LIMIT_EXCEEDED")
    expect(ccJob.error?.details?.reason).toBe("RESOURCE_BUDGET_EXCEEDED")

    // 2. Preserves existing segmentNumber when componentSegmentId replaces an existing segment in an open draft
    const normal = setupWorkspace()
    const segNormal = seedSegmentationRevision(normal.store, { artifactId: "seg-replace" })
    const draft = normal.store.createDraft({
      projectId: "proj-a",
      base: segNormal.segRef,
      actorId: WRITER_PRINCIPAL.actorId,
      idempotencyKey: "k-draft-replace",
      inputHash: sha256Hex("k-draft-replace"),
    })

    const replaceExec = await normal.registry.execute({
      operationId: "segmentation.components",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms49-store",
      projectId: "proj-a",
      idempotencyKey: "k-cc-replace-existing",
      input: {
        segmentation: segNormal.segRef,
        segmentId: "seg-1-liver",
        connectivity: "6-face",
        createDraftFromComponentRank: 1,
        draftId: draft.draft.draftId,
        expectedHead: draft.draft.head,
        componentSegmentId: "seg-2-tumor", // existing segmentNumber === 2!
        componentSegmentLabel: "Replaced Tumor From Comp 1",
      },
    })
    await normal.registry.waitForAllJobs()
    const replaceJob = normal.store.getJob(
      replaceExec.kind === "job" ? replaceExec.job.jobId : "",
    )!
    expect(replaceJob.error).toBeNull()
    expect(replaceJob.status).toBe("succeeded")
    const replaceOut = SegmentationComponentsOutputSchema.parse(replaceJob.result)
    const rev = normal.store.getRevision(replaceOut.componentSegmentation!)!
    const segs = (rev.payload as { segments: Array<{ segmentId: string; segmentNumber: number }> }).segments
    expect(segs).toHaveLength(2)
    expect(segs.find((s) => s.segmentId === "seg-2-tumor")?.segmentNumber).toBe(2)
    expect(normal.store.verifyWorkspace().ok).toBe(true)
  })
})
