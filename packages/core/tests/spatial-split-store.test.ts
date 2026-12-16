import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  type AuthPrincipal,
  PLANE_NORMAL_ZERO_EPSILON,
  PLANE_SPLIT_NORMAL_REVERSAL_RULE,
  PLANE_SPLIT_SIGNED_DISTANCE_FORMULA,
  PLANE_UNIT_NORMAL_TOLERANCE,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
  SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
  SPLIT_CLINICAL_DISCLAIMER,
  SPLIT_GEOMETRIC_RATIO_SCOPE,
  SpatialSplitByPlaneOutputSchema,
  SplitByPlaneMeasurementPayloadSchema,
  type WorkerSpatialSplitByPlaneData,
  describeOnPlaneOwnershipRule,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  OperationRegistry,
  type SpatialSplitByPlaneWorkerRequest,
  type SpatialSplitWorkerAdapter,
  type StoreFaultHooks,
  WorkspaceStore,
  registerDefaultCoreOperations,
} from "../src/index.js"

const WRITER_PRINCIPAL: AuthPrincipal = {
  schemaVersion: 1,
  actorId: "researcher-ms51",
  principalKind: "cli",
  allowedWorkspaces: ["ws-ms51-store"],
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
  actorId: "viewer-ms51",
  principalKind: "cli",
  allowedWorkspaces: ["ws-ms51-store"],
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
      frameId: "frame-ms51-core",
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
    actorId: "researcher-ms51",
    idempotencyKey: `seed-vol-${options.artifactId}`,
    grid,
    bytes: volBytes,
  })

  const segDefs = options.segments ?? [
    { segmentId: "seg-1-liver", segmentNumber: 1, label: "Liver", voxelCount: 100 },
    { segmentId: "seg-2-tumor", segmentNumber: 2, label: "Tumor", voxelCount: 30 },
  ]

  const ckptBytes = Buffer.alloc(volBytes.byteLength, 0x2b)
  ckptBytes.write(`ckpt-bytes-${options.artifactId}`, 0, "utf8")
  const ckptHolder = store.putVolume({
    projectId,
    artifactId: `aux-ckpt-${options.artifactId}`,
    name: "Aux Ckpt",
    actorId: "researcher-ms51",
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
      bboxIjk: empty
        ? null
        : ([1, 5, 1, 5, 1, 4] as [number, number, number, number, number, number]),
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
        schemaVersion: 1 as const,
        encodingVersion: 1 as const,
        codec: "zstd" as const,
        compressionLevel: 1 as const,
        chunkDepthZ: 8 as const,
        segmentNumber: s.segmentNumber,
        segmentLabel: s.label,
        referenceGrid: grid,
        empty,
        bboxXYZ: empty ? null : [1, 5, 1, 5, 1, 4],
        localDimsXYZ: empty ? [0, 0, 0] : [4, 4, 3],
        rowStrideBytes: empty ? 0 : 1,
        voxelCount: s.voxelCount,
        logicalMaskSha256: logicalSha,
        payloadByteLength: empty ? 0 : ckptAsset.byteLength,
        indexByteLength: empty ? 0 : 64,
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
                compressedByteLength: ckptAsset.byteLength,
                uncompressedByteLength: 12,
                compressedSha256: ckptAsset.sha256,
                uncompressedSha256: sha256Hex(`uncomp:${s.segmentId}`),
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
          actorId: "researcher-ms51",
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

  return {
    segRef: { id: options.artifactId, revision: 1 },
    grid,
    sourceLogicalSha: builtSegments[0].logicalMaskSha256,
  }
}

function createFakeSplitWorkerAdapter(options?: {
  onCall?: (req: SpatialSplitByPlaneWorkerRequest) => void
  simulateFailure?: boolean
  posVoxels?: number
  negVoxels?: number
}): SpatialSplitWorkerAdapter & { readonly calls: SpatialSplitByPlaneWorkerRequest[] } {
  const calls: SpatialSplitByPlaneWorkerRequest[] = []

  const makeStagedHalf = (
    req: SpatialSplitByPlaneWorkerRequest,
    side: "pos" | "neg",
    segId: string,
    segNum: number,
    label: string,
    voxels: number,
  ) => {
    const empty = voxels === 0
    const logicalSha = sha256Hex(`staged:${side}:${segId}:${voxels}`)
    let fileName: string | null = null
    let fileSha: string | null = null
    let byteLength = 0
    if (!empty) {
      const bytes = Buffer.from(`fake-zstd-${side}-${segId}-${voxels}`, "utf8")
      fileName = `split-${side}-${logicalSha.slice(0, 8)}.bin`
      mkdirSync(req.outputDir, { recursive: true })
      writeFileSync(join(req.outputDir, fileName), bytes)
      fileSha = sha256Hex(bytes)
      byteLength = bytes.byteLength
    }
    return {
      segmentId: segId,
      segmentNumber: segNum,
      label,
      voxelCount: voxels,
      volumeMm3: voxels * 2.0,
      volumeMl: (voxels * 2.0) / 1000,
      bboxIjk: empty
        ? null
        : ([1, 3, 1, 5, 1, 4] as [number, number, number, number, number, number]),
      nonEmptySlices: empty ? [] : [1, 2, 3],
      nonEmptySliceCount: empty ? 0 : 3,
      sliceDigestsSha256: Array.from({ length: req.grid.dimensionsXYZ[2] }, (_, z) =>
        sha256Hex(`${segId}:slice:${z}`),
      ),
      logicalMaskSha256: logicalSha,
      objectDigestSha256: sha256Hex(`obj:${logicalSha}`),
      checkpointManifest: {
        schemaVersion: 1 as const,
        encodingVersion: 1 as const,
        codec: "zstd" as const,
        compressionLevel: 1 as const,
        chunkDepthZ: 8 as const,
        segmentNumber: segNum,
        segmentLabel: label,
        referenceGrid: req.grid,
        empty,
        bboxXYZ: empty
          ? null
          : ([1, 3, 1, 5, 1, 4] as [
              number,
              number,
              number,
              number,
              number,
              number,
            ]),
        localDimsXYZ: empty
          ? ([0, 0, 0] as [number, number, number])
          : ([2, 4, 3] as [number, number, number]),
        rowStrideBytes: empty ? 0 : 1,
        voxelCount: voxels,
        logicalMaskSha256: logicalSha,
        payloadByteLength: byteLength,
        indexByteLength: empty ? 0 : 32,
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
                compressedByteLength: byteLength,
                uncompressedByteLength: 12,
                compressedSha256: fileSha!,
                uncompressedSha256: sha256Hex(`u:${segId}`),
              },
            ],
      },
      stagedCheckpointFileName: fileName,
      stagedCheckpointSha256: fileSha,
      stagedCheckpointByteLength: byteLength,
    }
  }

  return {
    calls,
    async executeSpatialSplitByPlane(req) {
      calls.push(req)
      options?.onCall?.(req)
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 10))
      if (options?.simulateFailure) {
        return {
          ok: false,
          error: {
            code: "WORKER_FAILED",
            message: "Simulated split worker failure.",
            retryable: false,
          },
        }
      }

      const srcVoxels = req.sourceSegment.checkpointManifest.voxelCount
      const posVoxels = options?.posVoxels ?? Math.floor(srcVoxels * 0.6)
      const negVoxels = options?.negVoxels ?? srcVoxels - posVoxels

      const posStaged = makeStagedHalf(
        req,
        "pos",
        req.positiveSegmentId,
        req.positiveSegmentNumber,
        req.positiveSegmentLabel,
        posVoxels,
      )
      const negStaged = makeStagedHalf(
        req,
        "neg",
        req.negativeSegmentId,
        req.negativeSegmentNumber,
        req.negativeSegmentLabel,
        negVoxels,
      )

      const reportBytes = Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          operationId: "spatial.splitByPlane",
          posVoxels,
          negVoxels,
        }),
        "utf8",
      )
      const reportFile = "spatial-split-plane-result.json"
      mkdirSync(req.outputDir, { recursive: true })
      writeFileSync(join(req.outputDir, reportFile), reportBytes)

      const norm = Math.hypot(...req.planeNormalLPS)
      const unitNormal: [number, number, number] = [
        req.planeNormalLPS[0] / norm,
        req.planeNormalLPS[1] / norm,
        req.planeNormalLPS[2] / norm,
      ]

      const data: WorkerSpatialSplitByPlaneData = {
        schemaVersion: SCHEMA_VERSION,
        status: "ok",
        algorithmId: SPATIAL_SPLIT_BY_PLANE_ALGORITHM_ID,
        algorithmVersion: SPATIAL_SPLIT_BY_PLANE_ALGORITHM_VERSION,
        affineDeterminant: 2.0,
        voxelVolumeMm3: 2.0,
        sourceVoxelCount: srcVoxels,
        plane: {
          frameId: req.grid.spatial.frameId,
          coordinateSystem: "LPS",
          unit: "mm",
          originLPS: req.planeOriginLPS,
          inputNormalLPS: req.planeNormalLPS,
          unitNormalLPS: unitNormal,
          inputNormalNorm: norm,
          planeToleranceMm: req.planeToleranceMm,
          onPlaneSide: req.onPlaneSide,
        },
        semantics: {
          coordinateBasis: "voxel-center-lps-mm",
          signedDistanceFormula: PLANE_SPLIT_SIGNED_DISTANCE_FORMULA,
          displayClipPlaneUsed: false,
          onPlaneSide: req.onPlaneSide,
          onPlaneOwnershipRule: describeOnPlaneOwnershipRule(
            req.onPlaneSide,
            req.planeToleranceMm,
          ),
          planeToleranceMm: req.planeToleranceMm,
          unitNormalTolerance: PLANE_UNIT_NORMAL_TOLERANCE,
          zeroNormalEpsilon: PLANE_NORMAL_ZERO_EPSILON,
          normalReversalRule: PLANE_SPLIT_NORMAL_REVERSAL_RULE,
        },
        conservation: {
          sourceVoxelCount: srcVoxels,
          positiveVoxelCount: posVoxels,
          negativeVoxelCount: negVoxels,
          onPlaneVoxelCount: 0,
          intersectionVoxelCount: 0,
          voxelSumEqualsSource: true,
          unionEqualsSource: true,
          unionLogicalMaskSha256: req.sourceSegment.sourceLogicalMaskSha256,
          sourceVolumeMm3: srcVoxels * 2.0,
          sourceVolumeMl: (srcVoxels * 2.0) / 1000,
          positiveVolumeMm3: posVoxels * 2.0,
          positiveVolumeMl: (posVoxels * 2.0) / 1000,
          negativeVolumeMm3: negVoxels * 2.0,
          negativeVolumeMl: (negVoxels * 2.0) / 1000,
          volumeSumDeltaMm3: 0,
          positiveGeometricRatio: srcVoxels > 0 ? posVoxels / srcVoxels : null,
          negativeGeometricRatio: srcVoxels > 0 ? negVoxels / srcVoxels : null,
          positiveGeometricPercent: srcVoxels > 0 ? (posVoxels / srcVoxels) * 100 : null,
          negativeGeometricPercent: srcVoxels > 0 ? (negVoxels / srcVoxels) * 100 : null,
          geometricRatioScope: SPLIT_GEOMETRIC_RATIO_SCOPE,
          clinicalDisclaimer: SPLIT_CLINICAL_DISCLAIMER,
        },
        positiveSegment: posStaged,
        negativeSegment: negStaged,
        newSegmentOverlaps: [
          {
            segmentIds: [req.positiveSegmentId, req.negativeSegmentId],
            segmentNumbers: [req.positiveSegmentNumber, req.negativeSegmentNumber],
            segmentLabels: [req.positiveSegmentLabel, req.negativeSegmentLabel],
            overlapVoxelCount: 0,
            overlapVolumeMm3: 0,
            overlapVolumeMl: 0,
            relation: "disjoint",
          },
        ],
        stagedReportFileName: reportFile,
        stagedReportSha256: sha256Hex(reportBytes),
        stagedReportByteLength: reportBytes.byteLength,
        computedAt: "2026-12-15T12:00:00.000Z",
      }
      return { ok: true, result: data }
    },
  }
}

describe("MS-51 Core Store Governance, D03 Auth-Before-Idempotency, Budgets & Atomic Commit", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  function setupHarness(options?: {
    workerAdapter?: SpatialSplitWorkerAdapter & {
      readonly calls: SpatialSplitByPlaneWorkerRequest[]
    }
    resourceBudget?: { maxWorkerBytes?: number; reservedInteractiveBytes?: number }
    getFaultHooks?: () => StoreFaultHooks | undefined
  }) {
    const rootDir = mkdtempSync(join(tmpdir(), "ms51-core-store-"))
    const store = WorkspaceStore.open({
      workspaceId: "ws-ms51-store",
      workspaceDir: rootDir,
    })
    store.createProject({ projectId: "proj-a", name: "Project A" })
    store.createProject({ projectId: "proj-b", name: "Project B" })

    const adapter = options?.workerAdapter ?? createFakeSplitWorkerAdapter()
    const registry = new OperationRegistry({
      resolveStore: () => store,
    })
    registerDefaultCoreOperations(registry, {
      workerAdapter: {
        executeProbeCompute: async () => ({
          ok: false,
          error: { code: "WORKER_UNAVAILABLE", message: "unused", retryable: false },
        }),
        executeSpatialSplitByPlane: adapter.executeSpatialSplitByPlane.bind(adapter),
      },
      resourceBudget: options?.resourceBudget,
      getFaultHooks: options?.getFaultHooks,
    })

    cleanups.push(async () => {
      await registry.close()
      store.close()
      rmSync(rootDir, { recursive: true, force: true })
    })

    return { store, registry, adapter }
  }

  it("enforces D03 auth-before-idempotency for cross-project refs and principal.allowedSegments in BOTH derived and draft modes", async () => {
    const { store, registry } = setupHarness()
    const { segRef: segA } = seedSegmentationRevision(store, {
      artifactId: "seg-a",
      projectId: "proj-a",
    })
    const { segRef: segB } = seedSegmentationRevision(store, {
      artifactId: "seg-b",
      projectId: "proj-b",
    })
    const draftA = store.createDraft({
      projectId: "proj-a",
      base: segA,
      actorId: "researcher-ms51",
      idempotencyKey: "draft-a-1",
      inputHash: sha256Hex("draft-a-1"),
    })
    const draftB = store.createDraft({
      projectId: "proj-b",
      base: segB,
      actorId: "researcher-ms51",
      idempotencyKey: "draft-b-1",
      inputHash: sha256Hex("draft-b-1"),
    })

    // 1. Read-only principal is rejected with PERMISSION_DENIED
    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: READONLY_PRINCIPAL,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "ro-split-1",
        input: {
          segmentation: segA,
          segmentId: "seg-1-liver",
          planeOriginLPS: [0, 12, 4],
          planeNormalLPS: [1, 0, 0],
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 2. Commit a valid split under key "shared-idem-key"
    const validExec = await registry.execute({
      operationId: "spatial.splitByPlane",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms51-store",
      projectId: "proj-a",
      idempotencyKey: "shared-idem-key",
      input: {
        segmentation: segA,
        segmentId: "seg-1-liver",
        planeOriginLPS: [0, 12, 4],
        planeNormalLPS: [1, 0, 0],
        positiveSegmentId: "seg-1-pos",
        negativeSegmentId: "seg-2-neg",
      },
    })
    expect(validExec.kind).toBe("job")
    await registry.waitForAllJobs()

    // 3. Reusing the SAME committed idempotencyKey with a cross-project segmentation MUST return PERMISSION_DENIED (NOT IDEMPOTENCY_CONFLICT!)
    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "shared-idem-key",
        input: {
          segmentation: segB,
          segmentId: "seg-1-liver",
          planeOriginLPS: [0, 12, 4],
          planeNormalLPS: [1, 0, 0],
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 4. Cross-project draftId / expectedHead / segmentationArtifactId / measurementArtifactId MUST return PERMISSION_DENIED BEFORE idempotency!
    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "shared-idem-key",
        input: {
          segmentation: segA,
          segmentId: "seg-1-liver",
          planeOriginLPS: [0, 12, 4],
          planeNormalLPS: [1, 0, 0],
          outputMode: "draft-segment",
          draftId: draftB.draft.draftId,
          expectedHead: segB,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "shared-idem-key",
        input: {
          segmentation: segA,
          segmentId: "seg-1-liver",
          planeOriginLPS: [0, 12, 4],
          planeNormalLPS: [1, 0, 0],
          segmentationArtifactId: segB.id,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 5. principal.allowedSegments checks source AND BOTH positiveSegmentId / negativeSegmentId BEFORE idempotency!
    const scopedPrincipal = {
      ...WRITER_PRINCIPAL,
      actorId: "scoped-agent-ms51",
      allowedSegments: ["seg-1-liver", "seg-1-pos"], // omits seg-2-neg!
    } as AuthPrincipal

    // Derived mode: missing negativeSegmentId in allowedSegments -> PERMISSION_DENIED
    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: scopedPrincipal,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "scoped-key-1",
        input: {
          segmentation: segA,
          segmentId: "seg-1-liver",
          planeOriginLPS: [0, 12, 4],
          planeNormalLPS: [1, 0, 0],
          positiveSegmentId: "seg-1-pos",
          negativeSegmentId: "seg-2-neg",
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Draft mode: missing negativeSegmentId in allowedSegments -> PERMISSION_DENIED
    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: scopedPrincipal,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "scoped-key-2",
        input: {
          segmentation: segA,
          segmentId: "seg-1-liver",
          planeOriginLPS: [0, 12, 4],
          planeNormalLPS: [1, 0, 0],
          outputMode: "draft-segment",
          draftId: draftA.draft.draftId,
          expectedHead: draftA.draft.head,
          positiveSegmentId: "seg-1-pos",
          negativeSegmentId: "seg-2-neg",
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Source segment excluded from allowedSegments -> PERMISSION_DENIED
    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: scopedPrincipal,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "scoped-key-3",
        input: {
          segmentation: segA,
          segmentId: "seg-2-tumor",
          planeOriginLPS: [0, 12, 4],
          planeNormalLPS: [1, 0, 0],
          positiveSegmentId: "seg-1-pos",
          negativeSegmentId: "seg-1-liver",
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
  })

  it("rejects zero normal, non-unit normal, frameId mismatch, and stale draft expectedHead BEFORE enqueueing any job", async () => {
    const { store, registry, adapter } = setupHarness()
    const { segRef } = seedSegmentationRevision(store, { artifactId: "seg-val" })
    const draft = store.createDraft({
      projectId: "proj-a",
      base: segRef,
      actorId: "researcher-ms51",
      idempotencyKey: "draft-val",
      inputHash: sha256Hex("draft-val"),
    })
    const initialArtifactCount = store.listArtifactsPage({ projectId: "proj-a" }).totalCount

    // Zero normal
    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "err-zero",
        input: {
          segmentation: segRef,
          segmentId: "seg-1-liver",
          planeOriginLPS: [0, 12, 4],
          planeNormalLPS: [0, 0, 0],
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: expect.objectContaining({ reason: "ZERO_PLANE_NORMAL" }),
    })

    // Non-unit normal
    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "err-nonunit",
        input: {
          segmentation: segRef,
          segmentId: "seg-1-liver",
          planeOriginLPS: [0, 12, 4],
          planeNormalLPS: [3, 4, 0],
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      details: expect.objectContaining({ reason: "NON_UNIT_PLANE_NORMAL" }),
    })

    // FrameId mismatch
    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "err-frame",
        input: {
          segmentation: segRef,
          segmentId: "seg-1-liver",
          planeOriginLPS: [0, 12, 4],
          planeNormalLPS: [1, 0, 0],
          frameId: "wrong-frame-id",
        },
      }),
    ).rejects.toMatchObject({
      code: "SPATIAL_MISMATCH",
      details: expect.objectContaining({ reason: "FRAME_ID_MISMATCH" }),
    })

    // Stale draft expectedHead
    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: WRITER_PRINCIPAL,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "err-stale-head",
        input: {
          segmentation: segRef,
          segmentId: "seg-1-liver",
          planeOriginLPS: [0, 12, 4],
          planeNormalLPS: [1, 0, 0],
          outputMode: "draft-segment",
          draftId: draft.draft.draftId,
          expectedHead: { id: segRef.id, revision: 99 },
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({ reason: "STALE_DRAFT_HEAD" }),
    })

    expect(adapter.calls.length).toBe(0)
    expect(store.listArtifactsPage({ projectId: "proj-a" }).totalCount).toBe(
      initialArtifactCount,
    )
  })

  it("enforces Core-side pre-allocation memory budget (LIMIT_EXCEEDED) with 0 worker calls and 0 artifacts", async () => {
    const adapter = createFakeSplitWorkerAdapter()
    const { store, registry } = setupHarness({
      workerAdapter: adapter,
      resourceBudget: {
        maxWorkerBytes: 4096,
        reservedInteractiveBytes: 3072, // only 1024 bytes available (< 4096 minimum estimate)
      },
    })
    const { segRef } = seedSegmentationRevision(store, { artifactId: "seg-budget" })
    const initialCount = store.listArtifactsPage({ projectId: "proj-a" }).totalCount

    const exec = await registry.execute({
      operationId: "spatial.splitByPlane",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms51-store",
      projectId: "proj-a",
      idempotencyKey: "budget-fail-1",
      input: {
        segmentation: segRef,
        segmentId: "seg-1-liver",
        planeOriginLPS: [0, 12, 4],
        planeNormalLPS: [1, 0, 0],
      },
    })
    expect(exec.kind).toBe("job")
    await registry.waitForAllJobs()
    if (exec.kind !== "job") return

    const finalJob = store.getJob(exec.job.jobId)!
    expect(finalJob.status).toBe("failed")
    expect(finalJob.error?.code).toBe("LIMIT_EXCEEDED")
    expect(finalJob.error?.suggestions?.length).toBeGreaterThan(0)
    expect(adapter.calls.length).toBe(0)
    expect(store.listArtifactsPage({ projectId: "proj-a" }).totalCount).toBe(initialCount)
  })

  it("commits zero half-pair outputs on fault injection (failAfterRename, ENOSPC) or commit-race cancellation", async () => {
    let activeFaults: StoreFaultHooks | undefined
    const { store, registry } = setupHarness({
      getFaultHooks: () => activeFaults,
    })
    const { segRef } = seedSegmentationRevision(store, { artifactId: "seg-atomic" })
    const draft = store.createDraft({
      projectId: "proj-a",
      base: segRef,
      actorId: "researcher-ms51",
      idempotencyKey: "draft-atomic",
      inputHash: sha256Hex("draft-atomic"),
    })
    const baselineArtifacts = store.listArtifactsPage({ projectId: "proj-a" }).totalCount

    // 1. Fail after atomic rename prior to SQLite commit -> ZERO artifacts, ZERO draft change!
    activeFaults = { failAfterRename: true }
    const execFail = await registry.execute({
      operationId: "spatial.splitByPlane",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms51-store",
      projectId: "proj-a",
      idempotencyKey: "atomic-fail-rename",
      input: {
        segmentation: segRef,
        segmentId: "seg-1-liver",
        planeOriginLPS: [0, 12, 4],
        planeNormalLPS: [1, 0, 0],
        outputMode: "draft-segment",
        draftId: draft.draft.draftId,
        expectedHead: draft.draft.head,
      },
    })
    await registry.waitForAllJobs()
    if (execFail.kind === "job") {
      expect(store.getJob(execFail.job.jobId)?.status).toBe("failed")
    }
    expect(store.listArtifactsPage({ projectId: "proj-a" }).totalCount).toBe(baselineArtifacts)
    expect(store.getDraft(draft.draft.draftId)?.head).toEqual(draft.draft.head)

    // 2. Commit-race cancellation right before BEGIN IMMEDIATE -> cancelled, ZERO half-pair outputs!
    let targetJobId = ""
    activeFaults = {
      onBeforeCommitTransaction: () => {
        if (targetJobId) {
          store.requestJobCancellation(targetJobId, "researcher-ms51")
        }
      },
    }
    const execCancel = await registry.execute({
      operationId: "spatial.splitByPlane",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms51-store",
      projectId: "proj-a",
      idempotencyKey: "atomic-cancel-race",
      input: {
        segmentation: segRef,
        segmentId: "seg-1-liver",
        planeOriginLPS: [0, 12, 4],
        planeNormalLPS: [1, 0, 0],
        segmentationArtifactId: "seg-cancel-out",
        measurementArtifactId: "meas-cancel-out",
      },
    })
    if (execCancel.kind === "job") {
      targetJobId = execCancel.job.jobId
    }
    await registry.waitForAllJobs()
    if (execCancel.kind === "job") {
      expect(store.getJob(execCancel.job.jobId)?.status).toBe("cancelled")
    }
    expect(store.getArtifact("seg-cancel-out")).toBeNull()
    expect(store.getArtifact("meas-cancel-out")).toBeNull()
    expect(store.listArtifactsPage({ projectId: "proj-a" }).totalCount).toBe(baselineArtifacts)

    // 3. Clean commit succeeds atomically and links both segmentation + measurement + draft head
    activeFaults = undefined
    const execOk = await registry.execute({
      operationId: "spatial.splitByPlane",
      principal: WRITER_PRINCIPAL,
      workspaceId: "ws-ms51-store",
      projectId: "proj-a",
      idempotencyKey: "atomic-draft-ok",
      input: {
        segmentation: segRef,
        segmentId: "seg-1-liver",
        planeOriginLPS: [0, 12, 4],
        planeNormalLPS: [1, 0, 0],
        outputMode: "draft-segment",
        draftId: draft.draft.draftId,
        expectedHead: draft.draft.head,
        positiveSegmentId: "seg-3-liver-pos",
        negativeSegmentId: "seg-4-liver-neg",
      },
    })
    await registry.waitForAllJobs()
    expect(execOk.kind).toBe("job")
    if (execOk.kind !== "job") return

    const okJob = store.getJob(execOk.job.jobId)!
    expect(okJob.status).toBe("succeeded")
    const out = SpatialSplitByPlaneOutputSchema.parse(okJob.result)
    expect(out.outputMode).toBe("draft-segment")
    expect(out.segmentation).toEqual({ id: segRef.id, revision: 2 })
    expect(out.draft?.head).toEqual({ id: segRef.id, revision: 2 })
    expect(out.positive.segmentId).toBe("seg-3-liver-pos")
    expect(out.negative.segmentId).toBe("seg-4-liver-neg")
    expect(out.conservation.intersectionVoxelCount).toBe(0)
    expect(out.conservation.unionEqualsSource).toBe(true)

    const measRev = store.getRevision(out.measurement)!
    const measPayload = SplitByPlaneMeasurementPayloadSchema.parse(measRev.payload)
    expect(measPayload.outputSegmentation).toEqual(out.segmentation)
    expect(measPayload.positiveOutput.segmentId).toBe("seg-3-liver-pos")
    expect(measPayload.negativeOutput.segmentId).toBe("seg-4-liver-neg")
    expect(measPayload.conservation.geometricRatioScope).toBe(SPLIT_GEOMETRIC_RATIO_SCOPE)
    expect(measPayload.conservation.clinicalDisclaimer).toBe(SPLIT_CLINICAL_DISCLAIMER)

    // Store verify passes cleanly with 0 orphan assets/revisions
    const verify = store.verifyWorkspace()
    expect(verify.ok).toBe(true)
  })

  it("enforces D03 auth-before-idempotency for principal.allowedSegments when positiveSegmentId/negativeSegmentId are omitted (replay, conflict, and fresh keys in derived & draft modes)", async () => {
    const { store, registry, adapter } = setupHarness()
    const { segRef } = seedSegmentationRevision(store, {
      artifactId: "seg-b1-omitted",
      projectId: "proj-a",
    })
    const draft = store.createDraft({
      projectId: "proj-a",
      base: segRef,
      actorId: "scoped-agent-b1",
      idempotencyKey: "draft-b1-omitted",
      inputHash: sha256Hex("draft-b1-omitted"),
    })

    const countJobsInDb = (): number => {
      const db = new DatabaseSync(store.paths.dbPath)
      try {
        const row = db
          .prepare("SELECT COUNT(*) AS cnt FROM jobs")
          .get() as { cnt: number }
        return row.cnt
      } finally {
        db.close()
      }
    }

    // 1. Authorized scoped principal commits a derived split with OMITTED output IDs
    // Deterministic auto IDs for "Liver" in derived-segmentation mode:
    //   positive = "seg-1-liver-positive", negative = "seg-2-liver-negative"
    const fullScopedPrincipal = {
      ...WRITER_PRINCIPAL,
      actorId: "scoped-agent-b1",
      allowedSegments: [
        "seg-1-liver",
        "seg-1-liver-positive",
        "seg-2-liver-negative",
      ],
    } as AuthPrincipal

    const committedExec = await registry.execute({
      operationId: "spatial.splitByPlane",
      principal: fullScopedPrincipal,
      workspaceId: "ws-ms51-store",
      projectId: "proj-a",
      idempotencyKey: "b1-committed-derived-key",
      input: {
        segmentation: segRef,
        segmentId: "seg-1-liver",
        planeOriginLPS: [0, 12, 4],
        planeNormalLPS: [1, 0, 0],
      },
    })
    expect(committedExec.kind).toBe("job")
    await registry.waitForAllJobs()
    const jobsAfterCommit = countJobsInDb()
    const callsAfterCommit = adapter.calls.length
    expect(jobsAfterCommit).toBe(1)
    expect(callsAfterCommit).toBe(1)

    // 2. Narrow principal's allowedSegments (omit "seg-2-liver-negative")
    const narrowedPrincipal = {
      ...WRITER_PRINCIPAL,
      actorId: "scoped-agent-b1",
      allowedSegments: ["seg-1-liver", "seg-1-liver-positive"],
    } as AuthPrincipal

    // 2a. Committed-key REPLAY attempt with omitted output IDs -> 403 PERMISSION_DENIED (NOT 202 replayed!)
    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: narrowedPrincipal,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "b1-committed-derived-key",
        input: {
          segmentation: segRef,
          segmentId: "seg-1-liver",
          planeOriginLPS: [0, 12, 4],
          planeNormalLPS: [1, 0, 0],
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({
        reason: "SEGMENT_NOT_AUTHORIZED",
        segmentId: "seg-2-liver-negative",
      }),
    })

    // 2b. Committed-key CONFLICT attempt (different plane, same key, omitted output IDs) -> 403 PERMISSION_DENIED (NOT 409 IDEMPOTENCY_CONFLICT!)
    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: narrowedPrincipal,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "b1-committed-derived-key",
        input: {
          segmentation: segRef,
          segmentId: "seg-1-liver",
          planeOriginLPS: [2, 12, 4],
          planeNormalLPS: [0, 1, 0],
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({
        reason: "SEGMENT_NOT_AUTHORIZED",
        segmentId: "seg-2-liver-negative",
      }),
    })

    // 2c. Fresh-key request in derived-segmentation mode with omitted output IDs -> 403 PERMISSION_DENIED (0 jobs enqueued!)
    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: narrowedPrincipal,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "b1-fresh-derived-key",
        input: {
          segmentation: segRef,
          segmentId: "seg-1-liver",
          planeOriginLPS: [0, 12, 4],
          planeNormalLPS: [1, 0, 0],
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({
        reason: "SEGMENT_NOT_AUTHORIZED",
        segmentId: "seg-2-liver-negative",
      }),
    })

    // 2d. Fresh-key request in draft-segment mode with omitted output IDs -> 403 PERMISSION_DENIED (0 jobs enqueued!)
    // Existing draft has segmentNumbers 1 & 2 -> auto IDs are "seg-3-liver-positive" & "seg-4-liver-negative"
    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: {
          ...WRITER_PRINCIPAL,
          actorId: "scoped-agent-b1",
          allowedSegments: ["seg-1-liver", "seg-3-liver-positive"], // omits seg-4-liver-negative!
        } as AuthPrincipal,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "b1-fresh-draft-key",
        input: {
          segmentation: segRef,
          segmentId: "seg-1-liver",
          planeOriginLPS: [0, 12, 4],
          planeNormalLPS: [1, 0, 0],
          outputMode: "draft-segment",
          draftId: draft.draft.draftId,
          expectedHead: draft.draft.head,
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({
        reason: "SEGMENT_NOT_AUTHORIZED",
        segmentId: "seg-4-liver-negative",
      }),
    })

    // 2e. Draft-segment mode with stale/nonexistent expectedHead still checks draft.head auto IDs BEFORE idempotency!
    await expect(
      registry.execute({
        operationId: "spatial.splitByPlane",
        principal: {
          ...WRITER_PRINCIPAL,
          actorId: "scoped-agent-b1",
          allowedSegments: ["seg-1-liver", "seg-3-liver-positive"],
        } as AuthPrincipal,
        workspaceId: "ws-ms51-store",
        projectId: "proj-a",
        idempotencyKey: "b1-stale-draft-key",
        input: {
          segmentation: segRef,
          segmentId: "seg-1-liver",
          planeOriginLPS: [0, 12, 4],
          planeNormalLPS: [1, 0, 0],
          outputMode: "draft-segment",
          draftId: draft.draft.draftId,
          expectedHead: { id: segRef.id, revision: 99 },
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({
        reason: "SEGMENT_NOT_AUTHORIZED",
        segmentId: "seg-4-liver-negative",
      }),
    })

    // Zero additional jobs were enqueued and zero worker calls were made by any of the 5 rejected attempts!
    expect(countJobsInDb()).toBe(jobsAfterCommit)
    expect(adapter.calls.length).toBe(callsAfterCommit)

    // 3. Positive control: granting both auto draft IDs succeeds cleanly!
    const draftOk = await registry.execute({
      operationId: "spatial.splitByPlane",
      principal: {
        ...WRITER_PRINCIPAL,
        actorId: "scoped-agent-b1",
        allowedSegments: [
          "seg-1-liver",
          "seg-3-liver-positive",
          "seg-4-liver-negative",
        ],
      } as AuthPrincipal,
      workspaceId: "ws-ms51-store",
      projectId: "proj-a",
      idempotencyKey: "b1-draft-allowed-ok",
      input: {
        segmentation: segRef,
        segmentId: "seg-1-liver",
        planeOriginLPS: [0, 12, 4],
        planeNormalLPS: [1, 0, 0],
        outputMode: "draft-segment",
        draftId: draft.draft.draftId,
        expectedHead: draft.draft.head,
      },
    })
    expect(draftOk.kind).toBe("job")
    await registry.waitForAllJobs()
    if (draftOk.kind === "job") {
      expect(store.getJob(draftOk.job.jobId)?.status).toBe("succeeded")
    }
  })
})
