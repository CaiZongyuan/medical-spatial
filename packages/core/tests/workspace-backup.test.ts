import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  type AuthPrincipal,
  ProjectExportOutputSchema,
  ProjectImportOutputSchema,
  type RegularGrid,
  ReviewApproveOutputSchema,
  ReviewGetApprovedHeadOutputSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  type SegmentationPayload,
  WORKSPACE_BACKUP_MANIFEST_PATH,
  WORKSPACE_BACKUP_SQLITE_PATH,
  computeManifestDigestSha256,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  CURRENT_STORE_SCHEMA_VERSION,
  OperationRegistry,
  PaxTarStreamWriter,
  WorkspaceStore,
  acquireOrDiscoverWorkspaceLock,
  assetDiskPath,
  computeSegmentationContentHash,
  createFilePaxTarSink,
  createWorkspaceBackup,
  registerDefaultCoreOperations,
  restoreWorkspaceFromBackup,
  verifyWorkspaceBackup,
} from "../src/index.js"

const tempDirs: string[] = []
const openStores: WorkspaceStore[] = []
const openDbs: DatabaseSync[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()?.close()
    } catch {
      // ignore close errors
    }
  }
  while (openStores.length > 0) {
    try {
      openStores.pop()?.close()
    } catch {
      // ignore close errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup race
    }
  }
})

const FULL_ADMIN_PERMISSIONS = [
  SERVICE_PERMISSIONS.WORKSPACE_READ,
  SERVICE_PERMISSIONS.WORKSPACE_WRITE,
  SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
  SERVICE_PERMISSIONS.PROJECT_READ,
  SERVICE_PERMISSIONS.PROJECT_WRITE,
  SERVICE_PERMISSIONS.ARTIFACT_READ,
  SERVICE_PERMISSIONS.ARTIFACT_WRITE,
  SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
  SERVICE_PERMISSIONS.ASSET_READ,
  SERVICE_PERMISSIONS.EVENTS_READ,
  SERVICE_PERMISSIONS.COMMENT_READ,
  SERVICE_PERMISSIONS.COMMENT_WRITE,
  SERVICE_PERMISSIONS.COMMENT_DISPATCH,
  SERVICE_PERMISSIONS.REVIEW_APPROVE,
  SERVICE_PERMISSIONS.REVIEW_REJECT,
]

function makeAdminPrincipal(
  workspaceId: string,
  actorId = "admin-backup-owner",
  overrides?: Partial<AuthPrincipal>,
): AuthPrincipal {
  return {
    schemaVersion: SCHEMA_VERSION,
    actorId,
    actorType: "human",
    principalKind: "cli",
    allowedWorkspaces: [workspaceId],
    allowedProjects: [`${workspaceId}:*`],
    permissions: FULL_ADMIN_PERMISSIONS,
    ...overrides,
  }
}

function makeSampleGrid(frameId = "frame-lps-ms56"): RegularGrid {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId,
      dicomFrameOfReferenceUID: "1.2.840.10008.99.56.1",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [4, 4, 2],
    voxelToWorld: [
      1, 0, 0, -10,
      0, 1, 0, -20,
      0, 0, 2, 0,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

function buildRawUstarArchive(
  entries: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>,
): Buffer {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0)
    header.write(entry.path, 0, Math.min(entry.path.length, 100), "utf8")
    header.write("0000644\0", 100, "ascii")
    header.write("0000000\0", 108, "ascii")
    header.write("0000000\0", 116, "ascii")
    header.write(`${entry.bytes.byteLength.toString(8).padStart(11, "0")}\0`, 124, "ascii")
    header.write("00000000000\0", 136, "ascii")
    header.fill(0x20, 148, 156)
    header[156] = 0x30
    header.write("ustar\0", 257, "ascii")
    header.write("00", 263, "ascii")
    let sum = 0
    for (let i = 0; i < 512; i += 1) sum += header[i]
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii")
    chunks.push(header)
    if (entry.bytes.byteLength > 0) {
      chunks.push(Buffer.from(entry.bytes))
      const rem = entry.bytes.byteLength % 512
      if (rem !== 0) {
        chunks.push(Buffer.alloc(512 - rem, 0))
      }
    }
  }
  chunks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(chunks)
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

function hasAnyLocalPath(value: unknown): boolean {
  if (typeof value === "string") return containsLocalFilesystemPath(value)
  if (Array.isArray(value)) return value.some(hasAnyLocalPath)
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some(hasAnyLocalPath)
  }
  return false
}

function buildValidatedSegPayload(params: {
  readonly grid: RegularGrid
  readonly targetVolume: { readonly id: string; readonly revision: number }
  readonly checkpointAsset: {
    readonly assetId: string
    readonly sha256: string
    readonly byteLength: number
    readonly mediaType: string
  }
  readonly voxelCount: number
  readonly sliceTag: string
}): SegmentationPayload {
  const segGrid: RegularGrid = { ...params.grid, dtype: "uint8" }
  const sliceDigests = [
    sha256Text(`slice-0-${params.sliceTag}`),
    sha256Text(`slice-1-${params.sliceTag}`),
  ]

  const draftSegPayload: SegmentationPayload = {
    schemaVersion: SCHEMA_VERSION,
    kind: "segmentation",
    targetVolume: params.targetVolume,
    grid: segGrid,
    regularGrid: segGrid,
    overlapPolicy: "allow-overlap",
    approvedHead: null,
    referenceStatus: "unapproved-reference",
    sourceSeg: null,
    segmentCount: 1,
    segments: [
      {
        segmentId: "seg-liver",
        segmentNumber: 1,
        label: "Liver",
        voxelCount: params.voxelCount,
        volumeMm3: Number((params.voxelCount * 2).toFixed(6)),
        volumeMl: Number(((params.voxelCount * 2) / 1000).toFixed(6)),
        bboxIjk: [0, 2, 0, 2, 0, 2],
        nonEmptySlices: [0, 1],
        nonEmptySliceCount: 2,
        sliceDigestsSha256: sliceDigests,
        logicalMaskSha256: "0".repeat(64),
        objectDigestSha256: "0".repeat(64),
        checkpointIndex: {
          schemaVersion: SCHEMA_VERSION,
          encodingVersion: 1,
          codec: "zstd",
          compressionLevel: 1,
          chunkDepthZ: 2,
          segmentNumber: 1,
          segmentLabel: "Liver",
          referenceGrid: segGrid,
          empty: false,
          bboxXYZ: [0, 2, 0, 2, 0, 2],
          localDimsXYZ: [2, 2, 2],
          rowStrideBytes: 1,
          voxelCount: params.voxelCount,
          logicalMaskSha256: "0".repeat(64),
          payloadByteLength: params.checkpointAsset.byteLength,
          indexByteLength: 64,
          chunks: [
            {
              chunkIndex: 0,
              localZStart: 0,
              localZEnd: 2,
              globalZStart: 0,
              globalZEnd: 2,
              byteOffset: 0,
              compressedByteLength: params.checkpointAsset.byteLength,
              uncompressedByteLength: 4,
              compressedSha256: params.checkpointAsset.sha256,
              uncompressedSha256: params.checkpointAsset.sha256,
            },
          ],
        },
        checkpointAssetId: params.checkpointAsset.assetId,
        checkpointAsset: {
          assetId: params.checkpointAsset.assetId,
          sha256: params.checkpointAsset.sha256,
          mediaType: params.checkpointAsset.mediaType,
          byteLength: params.checkpointAsset.byteLength,
        },
        referencedFrameCount: 2,
        zeroFilledSliceCount: 0,
        sourceFrameCount: 2,
        sourceSopReferences: [],
      },
    ],
    overlapSummary: [],
    contentDigestSha256: "0".repeat(64),
    segmentationLogicalDigestSha256: "0".repeat(64),
  }

  const computed = computeSegmentationContentHash({
    ...draftSegPayload,
    sourceFormat: "nifti",
  })
  const logical = computed.recomputedLogicalDigests.get("seg-liver")!
  const objectDigest = computed.recomputedObjectDigests.get("seg-liver")!
  const seg = draftSegPayload.segments[0]
  return {
    ...draftSegPayload,
    segments: [
      {
        ...seg,
        logicalMaskSha256: logical,
        objectDigestSha256: objectDigest,
        checkpointIndex: {
          ...seg.checkpointIndex,
          logicalMaskSha256: logical,
        },
      },
    ],
    contentDigestSha256: computed.contentHash,
    segmentationLogicalDigestSha256: logical,
  }
}

async function seedRichWorkspace(params: {
  readonly wsDir: string
  readonly workspaceId: string
  readonly projectId: string
  readonly addInflightJob?: boolean
}) {
  const store = WorkspaceStore.open({
    workspaceDir: params.wsDir,
    workspaceId: params.workspaceId,
  })
  openStores.push(store)

  const registry = registerDefaultCoreOperations(
    new OperationRegistry({ resolveStore: () => store }),
  )
  const owner = makeAdminPrincipal(params.workspaceId, "dr-owner-a")
  const reviewer = makeAdminPrincipal(params.workspaceId, "dr-reviewer-a")

  store.createProject({
    projectId: params.projectId,
    name: "HCC Resection Primary Study",
  })
  store.createProject({
    projectId: "proj-secondary-control",
    name: "Control Cohort",
  })

  const grid = makeSampleGrid("frame-lps-ms56")

  const volBytes = new Uint8Array(4 * 4 * 2 * 2)
  volBytes.fill(11)
  const volume = store.putVolume({
    projectId: params.projectId,
    artifactId: "vol-ct-a",
    name: "CT Arterial Volume",
    actorId: owner.actorId,
    idempotencyKey: "seed-vol-1",
    grid,
    bytes: volBytes,
    metadata: { license: "CC-BY-4.0" },
  })
  const volRef = { id: volume.revision.id, revision: volume.revision.revision }

  const ckptV1 = store.putArtifact({
    projectId: params.projectId,
    artifactId: "seg-liver-a",
    kind: "segmentation",
    name: "Liver Segmentation",
    actorId: owner.actorId,
    idempotencyKey: "seed-seg-v1",
    operationName: "segmentation.import",
    bytes: Buffer.from("ZSTD-MASK-CHECKPOINT-V1", "utf8"),
    mediaType: "application/zstd",
    assetRole: "mask-checkpoint",
    spatial: grid.spatial,
    sources: [volRef],
    payload: { placeholder: true },
  })
  const segPayloadV2 = buildValidatedSegPayload({
    grid,
    targetVolume: volRef,
    checkpointAsset: ckptV1.revision.assets[0],
    voxelCount: 6,
    sliceTag: "v2-approved",
  })
  const segV2 = store.putArtifact({
    projectId: params.projectId,
    artifactId: "seg-liver-a",
    kind: "segmentation",
    name: "Liver Segmentation",
    actorId: owner.actorId,
    idempotencyKey: "seed-seg-v2",
    operationName: "segmentation.applyPatch",
    parentRevision: 1,
    bytes: Buffer.from("ZSTD-MASK-CHECKPOINT-V1", "utf8"),
    mediaType: "application/zstd",
    assetRole: "mask-checkpoint",
    spatial: grid.spatial,
    sources: [volRef],
    payload: segPayloadV2 as unknown as Record<string, unknown>,
  })
  const segRef = { id: segV2.revision.id, revision: segV2.revision.revision }

  // Validate, open draft, submitReview, and human-approve (sets approved_heads!)
  const valRes = await registry.execute({
    operationId: "review.validateCandidate",
    principal: owner,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    input: { candidate: segRef },
  })
  expect(valRes.kind).toBe("sync")
  const valData = (
    valRes as {
      response: {
        data: { validationId: string; contentHash: string; passed: boolean }
      }
    }
  ).response.data
  expect(valData.passed).toBe(true)

  const draftRes = await registry.execute({
    operationId: "draft.create",
    principal: owner,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    idempotencyKey: "seed-draft-1",
    input: { base: segRef },
  })
  expect(draftRes.kind).toBe("sync")
  const draftId = (draftRes.response as { data: { draft: { draftId: string } } })
    .data.draft.draftId

  const submitReview = await registry.execute({
    operationId: "draft.submitReview",
    principal: owner,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    idempotencyKey: "seed-submit-review-1",
    input: {
      draftId,
      expectedCandidate: segRef,
      validationId: valData.validationId,
      note: "Ready for local approval",
    },
  })
  expect(submitReview.kind).toBe("sync")
  const reviewId = (
    submitReview.response as { data: { reviewId: string } }
  ).data.reviewId

  const approveRes = await registry.execute({
    operationId: "review.approve",
    principal: reviewer,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    idempotencyKey: "seed-approve-1",
    input: {
      reviewId,
      expectedCandidate: segRef,
      expectedBaseApproved: null,
      expectedContentHash: valData.contentHash,
      validationId: valData.validationId,
      reason: "Verified liver boundary on arterial CT",
    },
  })
  expect(approveRes.kind).toBe("sync")
  const approved = ReviewApproveOutputSchema.parse(approveRes.response.data)
  expect(approved.approvedHead.revision).toBe(2)

  // Save scene (becomes entrySceneRef)
  const sceneRes = await registry.execute({
    operationId: "scene.save",
    principal: owner,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    idempotencyKey: "seed-scene-1",
    input: {
      artifactId: "scene-entry-a",
      name: "Liver Primary Review Scene",
      volumeRef: volRef,
      segmentationRef: segRef,
      viewport: {
        layout: "mpr",
        windowWidth: 400,
        windowLevel: 40,
        crosshairVoxel: [1, 1, 1],
        selectedSegmentId: "seg-liver",
        segmentAppearance: [
          { segmentId: "seg-liver", visible: true, opacity: 0.7 },
        ],
      },
    },
  })
  expect(sceneRes.kind).toBe("sync")
  const sceneRef = store.getProjectEntrySceneRef(params.projectId)!

  // Spatial comment + reply
  const commentRes = await registry.execute({
    operationId: "comment.create",
    principal: owner,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    idempotencyKey: "seed-comment-1",
    input: {
      volume: volRef,
      target: segRef,
      segmentIds: ["seg-liver"],
      frameId: grid.spatial.frameId,
      anchor: { kind: "point", pointLPS: [-9, -19, 2] },
      message: "Check right portal vein margin",
    },
  })
  expect(commentRes.kind).toBe("sync")
  const commentId = (
    commentRes.response as { data: { comment: { commentId: string } } }
  ).data.comment.commentId

  await registry.execute({
    operationId: "comment.reply",
    principal: reviewer,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    idempotencyKey: "seed-reply-1",
    input: {
      commentId,
      message: "Confirmed clear margin on slices 0-1",
      noChangeNeeded: true,
    },
  })

  // Archived research run
  const runCreate = await registry.execute({
    operationId: "run.create",
    principal: owner,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    idempotencyKey: "seed-run-1",
    input: {
      title: "Liver Margin QA Run",
      question: "Verify segment volume and margin",
      inputRevisions: [
        { role: "volume", artifact: volRef },
        { role: "segmentation", artifact: segRef, segmentIds: ["seg-liver"] },
      ],
      budget: { maxSteps: 10, maxObservations: 5, maxJobs: 4, maxDurationMs: 60_000 },
    },
  })
  const runId = (runCreate.response as { data: { run: { runId: string } } })
    .data.run.runId
  await registry.execute({
    operationId: "run.complete",
    principal: owner,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    idempotencyKey: "seed-run-complete-1",
    input: { runId, status: "completed", terminalReason: "QA verified" },
  })
  await registry.execute({
    operationId: "run.archive",
    principal: owner,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    idempotencyKey: "seed-run-archive-1",
    input: { runId, reason: "Archive for backup/import parity" },
  })

  let inflightJobId: string | null = null
  if (params.addInflightJob) {
    const enqueued = store.enqueueOperationJob({
      jobId: "job-inflight-backup-1",
      projectId: params.projectId,
      actorId: owner.actorId,
      operationId: "probe.asyncCompute",
      operationVersion: "1.0.0",
      idempotencyKey: "inflight-job-idem-1",
      inputHash: sha256Text("inflight-job-input"),
      stagingOpId: "stage-inflight-1",
      input: { seed: "backup-inflight", byteCount: 64 },
      pinnedAssetIds: [ckptV1.revision.assets[0].assetId],
    })
    store.transitionJobState(enqueued.job.jobId, ["queued"], "running", {
      progress: {
        percent: 45,
        phase: "computing",
        message: "In-flight when backup snapshot was captured",
        updatedAt: new Date().toISOString(),
      },
    })
    inflightJobId = enqueued.job.jobId
  }

  return {
    store,
    registry,
    owner,
    reviewer,
    grid,
    volRef,
    segRef,
    draftId,
    reviewId,
    sceneRef,
    commentId,
    runId,
    inflightJobId,
  }
}

describe("MS-56 Core Full Workspace Consistent Backup & Empty-Target Restore", () => {
  it("AC1: freezes a consistent SQLite snapshot + pins CAS assets against concurrent writes & concurrent gc(), then releases pins cleanly", async () => {
    const wsDir = makeTempDir("ms56-core-ac1-")
    const seeded = await seedRichWorkspace({
      wsDir,
      workspaceId: "ws-ac1-live",
      projectId: "proj-ac1-main",
      addInflightJob: true,
    })
    const { store, owner, inflightJobId } = seeded

    // Create transient/ephemeral files that MUST be excluded from backup
    mkdirSync(join(wsDir, "staging", "transient-op-999"), { recursive: true })
    writeFileSync(
      join(wsDir, "staging", "transient-op-999", "scratch.bin"),
      "ephemeral-staging-data",
    )
    writeFileSync(
      join(wsDir, "cache", "derived", "preview-thumb.bin"),
      "ephemeral-derived-cache",
    )

    // Create a truly unreferenced orphan CAS file (GC SHOULD remove this, NOT any pinned backup asset!)
    const orphanSha = sha256Text("truly-unreferenced-orphan-blob")
    const orphanDiskPath = assetDiskPath(wsDir, orphanSha)
    mkdirSync(join(wsDir, "assets", "sha256", orphanSha.slice(0, 2), orphanSha.slice(2, 4)), {
      recursive: true,
    })
    writeFileSync(orphanDiskPath, "orphan-bytes")

    let gcReportDuringBackup: ReturnType<WorkspaceStore["gc"]> | null = null
    let secondConnWrote = false

    const backup = await createWorkspaceBackup(store, {
      principal: owner,
      backupId: "wsbkp-ac1-consistent",
      idempotencyKey: "ac1-backup-idem-1",
      faults: {
        onSnapshotFrozen: async ({ pinnedAssetIds }) => {
          expect(pinnedAssetIds.length).toBeGreaterThan(0)

          // 1. Concurrent writer on a SECOND SQLite connection writes AFTER snapshot freeze!
          const secondDb = new DatabaseSync(store.paths.dbPath)
          openDbs.push(secondDb)
          secondDb.exec("PRAGMA busy_timeout = 5000;")
          const now = new Date().toISOString()
          secondDb
            .prepare(
              "INSERT INTO projects (project_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
            )
            .run("proj-after-freeze-conn2", "Written After Snapshot Freeze", now, now)
          secondConnWrote = true

          // Also write a new volume on primary connection AFTER snapshot freeze
          const postVolBytes = new Uint8Array(4 * 4 * 2 * 2)
          postVolBytes.fill(99)
          store.putVolume({
            projectId: "proj-after-freeze-conn2",
            artifactId: "vol-post-freeze",
            name: "Post Freeze Volume",
            actorId: owner.actorId,
            idempotencyKey: "post-freeze-vol-1",
            grid: seeded.grid,
            bytes: postVolBytes,
          })

          // Complete/cancel the in-flight job so its job_asset_pins are dropped during backup!
          if (inflightJobId) {
            store.failJob(
              inflightJobId,
              { code: "WORKER_FAILED", message: "Completed after freeze", retryable: true },
              owner.actorId,
            )
          }

          // 2. Concurrent store.gc({ dryRun: false }) runs WHILE backup streams!
          gcReportDuringBackup = store.gc({ dryRun: false })
        },
      },
    })

    expect(secondConnWrote).toBe(true)
    expect(gcReportDuringBackup).not.toBeNull()
    expect(gcReportDuringBackup!.protectedByBackupPinsCount).toBeGreaterThanOrEqual(
      backup.output.inventorySummary.assets,
    )
    expect(gcReportDuringBackup!.removedAssetSha256s).toContain(orphanSha)
    for (const a of backup.backupRecord.manifest.assets) {
      expect(gcReportDuringBackup!.removedAssetSha256s).not.toContain(a.sha256)
      expect(existsSync(assetDiskPath(wsDir, a.sha256))).toBe(true)
    }

    // Verify zero local paths leaked in backup output / manifest
    expect(hasAnyLocalPath(backup.output)).toBe(false)
    expect(hasAnyLocalPath(backup.backupRecord.manifest)).toBe(false)

    // Verify temporary pins were cleanly released in finally!
    const postGc = store.gc({ dryRun: true })
    expect(postGc.protectedByBackupPinsCount).toBe(0)

    // Verify offline verifier passes 100%
    const verified = await verifyWorkspaceBackup(backup.packageDiskPath)
    expect(verified.report.ok).toBe(true)
    expect(verified.report.issues).toEqual([])
    expect(verified.report.sqliteSchemaVersion).toBe(CURRENT_STORE_SCHEMA_VERSION)
    expect(verified.report.inventorySummary?.projects).toBe(2) // NOT 3 (proj-after-freeze-conn2 excluded!)
    expect(verified.report.inventorySummary?.approvedHeads).toBe(1)
    expect(verified.report.inventorySummary?.activeJobsAtBackupTime).toBe(1)

    // Verify idempotent replay with exact same idempotencyKey + input
    const replayed = await createWorkspaceBackup(store, {
      principal: owner,
      backupId: "wsbkp-ac1-consistent",
      idempotencyKey: "ac1-backup-idem-1",
    })
    expect(replayed.replayed).toBe(true)
    expect(replayed.output.backupId).toBe(backup.output.backupId)
    expect(replayed.output.manifestDigestSha256).toBe(
      backup.output.manifestDigestSha256,
    )

    // Verify hard-crash pin sweep on recoverInterruptedJobs()
    const firstAssetId = backup.backupRecord.manifest.assets[0].assetId
    store.pinAssetForBackup({
      pinId: "wsbkp-pin-crashed-001",
      backupId: "wsbkp-crashed-001",
      assetId: firstAssetId,
    })
    expect(store.gc({ dryRun: true }).protectedByBackupPinsCount).toBe(1)
    store.recoverInterruptedJobs()
    expect(store.gc({ dryRun: true }).protectedByBackupPinsCount).toBe(0)
  })

  it("AC1 D03: rejects non-admin, read-only, commentGrant, segment-restricted, project-restricted, and cross-workspace callers BEFORE idempotency with zero staging I/O", async () => {
    const wsDir = makeTempDir("ms56-core-auth-")
    const { store, registry, owner } = await seedRichWorkspace({
      wsDir,
      workspaceId: "ws-auth-check",
      projectId: "proj-auth-1",
    })

    // First commit a real admin backup with a known idempotencyKey
    const committed = await registry.execute({
      operationId: "workspace.backup",
      principal: owner,
      workspaceId: "ws-auth-check",
      idempotencyKey: "shared-admin-backup-key",
      input: { backupId: "wsbkp-admin-only-1" },
    })
    expect(committed.kind).toBe("sync")

    const unauthorizedPrincipals: Array<{ label: string; principal: AuthPrincipal }> = [
      {
        label: "writer without WORKSPACE_ADMIN",
        principal: makeAdminPrincipal("ws-auth-check", "non-admin-writer", {
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.WORKSPACE_WRITE,
            SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
          ],
        }),
      },
      {
        label: "read-only admin without WORKSPACE_WRITE",
        principal: makeAdminPrincipal("ws-auth-check", "readonly-admin", {
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
          ],
        }),
      },
      {
        label: "commentGrant-scoped caller",
        principal: makeAdminPrincipal("ws-auth-check", "agent-grant", {
          actorType: "agent",
          commentGrantId: "grant-001",
        }),
      },
      {
        label: "segment-restricted caller",
        principal: makeAdminPrincipal("ws-auth-check", "seg-restricted", {
          allowedSegments: ["seg-liver"],
        }),
      },
      {
        label: "single-project-restricted caller",
        principal: makeAdminPrincipal("ws-auth-check", "proj-restricted", {
          allowedProjects: ["ws-auth-check:proj-auth-1"],
        }),
      },
      {
        label: "cross-workspace caller",
        principal: makeAdminPrincipal("ws-other-workspace", "other-ws-admin"),
      },
    ]

    const stagingBefore = existsSync(store.paths.stagingRootDir)
      ? readdirSync(store.paths.stagingRootDir)
      : []

    for (const { label, principal } of unauthorizedPrincipals) {
      await expect(
        registry.execute({
          operationId: "workspace.backup",
          principal,
          workspaceId: "ws-auth-check",
          // Reuse committed admin's idempotencyKey to prove D03 auth runs BEFORE idempotency!
          idempotencyKey: "shared-admin-backup-key",
          input: { backupId: "wsbkp-admin-only-1" },
        }),
        `Expected ${label} to fail closed with PERMISSION_DENIED`,
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
    }

    const stagingAfter = existsSync(store.paths.stagingRootDir)
      ? readdirSync(store.paths.stagingRootDir)
      : []
    expect(stagingAfter).toEqual(stagingBefore)
  })

  it("AC2 + AC3: enforces all 5 fail-closed restore preconditions, supports corrupt/interrupted retry, and preserves identities, approvedHeads, receipts, and reconciled jobs with zero duplicate writes", async () => {
    const wsDirA = makeTempDir("ms56-core-src-")
    const seeded = await seedRichWorkspace({
      wsDir: wsDirA,
      workspaceId: "ws-restore-src",
      projectId: "proj-restore-main",
      addInflightJob: true,
    })
    const { store: storeA, owner } = seeded

    const backup = await createWorkspaceBackup(storeA, {
      principal: owner,
      backupId: "wsbkp-restore-main",
      idempotencyKey: "restore-src-bkp-1",
    })
    const backupFile = backup.packageDiskPath

    // Precondition 1: Non-admin caller fails closed
    const nonAdmin = makeAdminPrincipal("ws-restore-src", "non-admin", {
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      ],
    })
    const targetNonAdmin = join(makeTempDir("ms56-tgt-na-"), "empty-target")
    await expect(
      restoreWorkspaceFromBackup({
        principal: nonAdmin,
        backupPath: backupFile,
        targetWorkspaceDir: targetNonAdmin,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
    expect(existsSync(targetNonAdmin)).toBe(false)

    // Precondition 2: Non-empty target fails closed with TARGET_WORKSPACE_NOT_EMPTY, touching ZERO existing files!
    const nonEmptyTarget = makeTempDir("ms56-tgt-nonempty-")
    const sentinelFile = join(nonEmptyTarget, "core.sqlite")
    writeFileSync(sentinelFile, "EXISTING-PRECIOUS-DATA-DO-NOT-TOUCH")
    const sentinelBeforeSha = sha256Text(readFileSync(sentinelFile, "utf8"))
    await expect(
      restoreWorkspaceFromBackup({
        principal: owner,
        backupPath: backupFile,
        targetWorkspaceDir: nonEmptyTarget,
      }),
    ).rejects.toMatchObject({ code: "TARGET_WORKSPACE_NOT_EMPTY" })
    expect(sha256Text(readFileSync(sentinelFile, "utf8"))).toBe(sentinelBeforeSha)
    expect(readdirSync(nonEmptyTarget)).toEqual(["core.sqlite"])

    // Precondition 3: Source quiesce checks (sourceQuiesced: false, live writer.lock on sourceWorkspaceDir, activeMountedWorkspaceIds)
    const emptyTargetQuiesce = makeTempDir("ms56-tgt-quiesce-")
    await expect(
      restoreWorkspaceFromBackup({
        principal: owner,
        backupPath: backupFile,
        targetWorkspaceDir: emptyTargetQuiesce,
        sourceQuiesced: false,
      }),
    ).rejects.toMatchObject({ code: "SOURCE_WORKSPACE_NOT_QUIESCED" })
    expect(readdirSync(emptyTargetQuiesce)).toEqual([])

    const srcLock = await acquireOrDiscoverWorkspaceLock({
      workspaceDir: wsDirA,
      serviceId: "svc-live-source",
      mode: "standalone",
    })
    expect(srcLock.status).toBe("acquired")
    try {
      await expect(
        restoreWorkspaceFromBackup({
          principal: owner,
          backupPath: backupFile,
          targetWorkspaceDir: emptyTargetQuiesce,
          sourceWorkspaceDir: wsDirA,
        }),
      ).rejects.toMatchObject({ code: "SOURCE_WORKSPACE_NOT_QUIESCED" })
      expect(readdirSync(emptyTargetQuiesce)).toEqual([])
    } finally {
      if (srcLock.status === "acquired") srcLock.handle.release()
    }

    await expect(
      restoreWorkspaceFromBackup({
        principal: owner,
        backupPath: backupFile,
        targetWorkspaceDir: emptyTargetQuiesce,
        activeMountedWorkspaceIds: new Set(["ws-restore-src"]),
      }),
    ).rejects.toMatchObject({ code: "SOURCE_WORKSPACE_NOT_QUIESCED" })
    expect(readdirSync(emptyTargetQuiesce)).toEqual([])

    // Precondition 4: Incompatible schema version fails closed & leaves target cleanly empty
    const futureBackupPath = join(makeTempDir("ms56-future-"), "future.msbackup.tar")
    const fakeSqlite = Buffer.from("SQLite format 3\0future")
    const futureBody = {
      ...backup.backupRecord.manifest,
      sqliteSchemaVersion: 99,
      sqliteSnapshotBytes: fakeSqlite.byteLength,
      sqliteSnapshotSha256: createHash("sha256").update(fakeSqlite).digest("hex"),
      assetCount: 0,
      totalAssetBytes: 0,
      assets: [],
    }
    const futureManifest = {
      ...futureBody,
      manifestDigestSha256: computeManifestDigestSha256(
        futureBody as unknown as Record<string, unknown>,
      ),
    }
    const futureWriter = new PaxTarStreamWriter({
      sink: createFilePaxTarSink(futureBackupPath),
    })
    await futureWriter.addBufferEntry({
      path: WORKSPACE_BACKUP_MANIFEST_PATH,
      bytes: Buffer.from(JSON.stringify(futureManifest)),
    })
    await futureWriter.addBufferEntry({
      path: WORKSPACE_BACKUP_SQLITE_PATH,
      bytes: fakeSqlite,
    })
    await futureWriter.finalize()

    const retryableTarget = makeTempDir("ms56-tgt-retry-")
    await expect(
      restoreWorkspaceFromBackup({
        principal: owner,
        backupPath: futureBackupPath,
        targetWorkspaceDir: retryableTarget,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_SCHEMA_VERSION" })
    expect(readdirSync(retryableTarget)).toEqual([])

    // Precondition 5: Corrupt backup (flipped byte) fails closed & leaves target cleanly empty
    const corruptBackupPath = join(makeTempDir("ms56-corrupt-"), "corrupt.msbackup.tar")
    const corruptBytes = Buffer.from(readFileSync(backupFile))
    corruptBytes[Math.floor(corruptBytes.byteLength / 2)] ^= 0x55
    writeFileSync(corruptBackupPath, corruptBytes)
    await expect(
      restoreWorkspaceFromBackup({
        principal: owner,
        backupPath: corruptBackupPath,
        targetWorkspaceDir: retryableTarget,
      }),
    ).rejects.toMatchObject({ code: "CORRUPT_ASSET" })
    expect(readdirSync(retryableTarget)).toEqual([])

    // Simulated mid-restore faults (failAfterExtract, failBeforePublish, failAfterAssetsMove) leave target cleanly empty & retryable!
    for (const faults of [
      { failAfterExtract: true },
      { failBeforePublish: true },
      { failAfterAssetsMove: true },
    ] as const) {
      await expect(
        restoreWorkspaceFromBackup({
          principal: owner,
          backupPath: backupFile,
          targetWorkspaceDir: retryableTarget,
          faults,
        }),
      ).rejects.toMatchObject({ code: "WORKER_FAILED" })
      expect(readdirSync(retryableTarget)).toEqual([])
    }

    // Close source store (quiesced) and retry restore into the exact same retryableTarget -> SUCCEEDS!
    storeA.close()
    const restored = await restoreWorkspaceFromBackup({
      principal: owner,
      backupPath: backupFile,
      targetWorkspaceDir: retryableTarget,
      sourceWorkspaceDir: wsDirA,
      sourceQuiesced: true,
    })

    expect(hasAnyLocalPath(restored)).toBe(false)
    expect(restored.verifyOk).toBe(true)
    expect(restored.workspaceId).toBe("ws-restore-src")
    expect(restored.backupId).toBe("wsbkp-restore-main")
    expect(restored.sqliteSchemaVersion).toBe(CURRENT_STORE_SCHEMA_VERSION)
    expect(restored.activeHostLeasesInherited).toBe(0)
    expect(restored.reauthRequired).toBe(true)
    expect(restored.reconciledJobIds).toContain("job-inflight-backup-1")
    expect(restored.postRestoreInventory.activeJobsAtBackupTime).toBe(0)
    expect(restored.postRestoreInventory.approvedHeads).toBe(1)

    // AC3: Open restored workspace and reconcile EVERY entity & verify zero duplicate writes on idempotency replay!
    const restoredStore = WorkspaceStore.open({ workspaceDir: retryableTarget })
    openStores.push(restoredStore)
    const recovery = restoredStore.verifyStartupRecovery()
    expect(recovery.status).toBe("ok")
    expect(restoredStore.workspaceId).toBe("ws-restore-src")
    expect(restoredStore.listProjects().map((p) => p.projectId)).toEqual([
      "proj-restore-main",
      "proj-secondary-control",
    ])

    const restoredRegistry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => restoredStore }),
    )
    const headRes = await restoredRegistry.execute({
      operationId: "review.getApprovedHead",
      principal: owner,
      workspaceId: "ws-restore-src",
      projectId: "proj-restore-main",
      input: { artifactId: "seg-liver-a" },
    })
    const headData = ReviewGetApprovedHeadOutputSchema.parse(headRes.response.data)
    expect(headData.approvedHead).toEqual({ id: "seg-liver-a", revision: 2 })
    expect(headData.approvedRecord?.artifactRef.revision).toBe(2)
    expect(headData.approvedRecord?.approvedBy).toBe("dr-reviewer-a")

    // Reconciled job status check
    const reconciledJob = restoredStore.getJob("job-inflight-backup-1")
    expect(reconciledJob?.status).toBe("failed")
    expect(reconciledJob?.error?.details?.reason).toBe("SERVICE_INTERRUPTED")

    // Replay previously committed operation with SAME idempotencyKey -> ZERO duplicate writes!
    const revCountBeforeReplay = restoredStore.getWorkspaceInventorySummary().revisions
    const replayedVol = restoredStore.putVolume({
      projectId: "proj-restore-main",
      artifactId: "vol-ct-a",
      name: "CT Arterial Volume",
      actorId: owner.actorId,
      idempotencyKey: "seed-vol-1",
      grid: seeded.grid,
      bytes: new Uint8Array(4 * 4 * 2 * 2).fill(11),
      metadata: { license: "CC-BY-4.0" },
    })
    expect(replayedVol.replayed).toBe(true)
    expect(replayedVol.revision.revision).toBe(1)
    expect(restoredStore.getWorkspaceInventorySummary().revisions).toBe(
      revCountBeforeReplay,
    )
  })

  it("AC4: side-by-side comparison on identical approved source input — project.import (MS-55) resets approvedHead & remaps IDs vs workspace.restore (MS-56) preserves exact identities & local approvedHead", async () => {
    const wsDirA = makeTempDir("ms56-compare-a-")
    const seededA = await seedRichWorkspace({
      wsDir: wsDirA,
      workspaceId: "ws-compare-source-a",
      projectId: "proj-liver-source-a",
    })
    const { store: storeA, registry: registryA, owner: ownerA, segRef } = seededA

    // 1. Export Project Bundle (MS-54) from Workspace A
    const expExec = await registryA.execute({
      operationId: "project.export",
      principal: ownerA,
      workspaceId: "ws-compare-source-a",
      projectId: "proj-liver-source-a",
      idempotencyKey: "compare-proj-export-1",
      input: { exportId: "projexp-compare-1" },
    })
    expect(expExec.kind).toBe("job")
    await registryA.waitForAllJobs()
    const expJob = storeA.getJob((expExec as { job: { jobId: string } }).job.jobId)!
    expect(expJob.status).toBe("succeeded")
    const projExport = ProjectExportOutputSchema.parse(expJob.result)
    const projBundleDiskPath = storeA.getAssetDiskPath(
      projExport.packageAsset.assetId,
    )!.diskPath

    // 2. Full Workspace Backup (MS-56) of the EXACT SAME Workspace A
    const wsBackup = await createWorkspaceBackup(storeA, {
      principal: ownerA,
      backupId: "wsbkp-compare-1",
      idempotencyKey: "compare-ws-backup-1",
    })
    const wsBackupDiskPath = wsBackup.packageDiskPath

    // Quiesce Source A before restore
    storeA.close()

    // 3. Path 1 (MS-55): project.import into empty Workspace B
    const wsDirB = makeTempDir("ms56-compare-b-")
    const storeB = WorkspaceStore.open({
      workspaceDir: wsDirB,
      workspaceId: "ws-compare-import-b",
    })
    openStores.push(storeB)
    const registryB = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => storeB }),
      { allowedImportRoots: [wsDirA] },
    )
    const ownerB = makeAdminPrincipal("ws-compare-import-b", "dr-owner-b")

    const impExec = await registryB.execute({
      operationId: "project.import",
      principal: ownerB,
      workspaceId: "ws-compare-import-b",
      idempotencyKey: "compare-proj-import-1",
      input: {
        source: { kind: "bundlePath", bundlePath: projBundleDiskPath },
      },
    })
    const impOut = ProjectImportOutputSchema.parse(impExec.response.data)

    // Find remapped segmentation artifact in Workspace B
    const bArtifacts = storeB.listArtifacts({ projectId: impOut.projectId })
    const bSeg = bArtifacts.find((a) => a.kind === "segmentation")!
    const bHeadExec = await registryB.execute({
      operationId: "review.getApprovedHead",
      principal: ownerB,
      workspaceId: "ws-compare-import-b",
      projectId: impOut.projectId,
      input: { artifactId: bSeg.id },
    })
    const bHead = ReviewGetApprovedHeadOutputSchema.parse(bHeadExec.response.data)

    // 4. Path 2 (MS-56): workspace.restore into empty Workspace C
    const wsDirC = makeTempDir("ms56-compare-c-")
    const restoreOut = await restoreWorkspaceFromBackup({
      principal: ownerA,
      backupPath: wsBackupDiskPath,
      targetWorkspaceDir: wsDirC,
      sourceWorkspaceDir: wsDirA,
      sourceQuiesced: true,
    })
    expect(restoreOut.verifyOk).toBe(true)

    const storeC = WorkspaceStore.open({ workspaceDir: wsDirC })
    openStores.push(storeC)
    const registryC = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => storeC }),
    )
    const cHeadExec = await registryC.execute({
      operationId: "review.getApprovedHead",
      principal: ownerA,
      workspaceId: "ws-compare-source-a",
      projectId: "proj-liver-source-a",
      input: { artifactId: segRef.id },
    })
    const cHead = ReviewGetApprovedHeadOutputSchema.parse(cHeadExec.response.data)

    // Side-by-Side Assertions (AC4):
    // Workspace B (MS-55 Project Import): new identity, source_approved_local_pending, approvedHead === null!
    expect(storeB.workspaceId).not.toBe("ws-compare-source-a")
    expect(impOut.projectId).not.toBe("proj-liver-source-a")
    expect(bSeg.id).not.toBe(segRef.id)
    expect(bHead.approvedHead).toBeNull()
    expect(bHead.localApprovalStatus).toBe("source_approved_local_pending")
    expect(bHead.sourceApprovedReference).not.toBeNull()

    // Workspace C (MS-56 Full Workspace Restore): EXACT original identities & local approvedHead === r2 PRESERVED!
    expect(storeC.workspaceId).toBe("ws-compare-source-a")
    expect(storeC.getProject("proj-liver-source-a")).not.toBeNull()
    expect(storeC.getProjectImportProvenance("proj-liver-source-a")).toBeNull()
    expect(cHead.approvedHead).toEqual({ id: segRef.id, revision: 2 })
    expect(cHead.approvedRecord?.artifactRef.revision).toBe(2)
    expect(cHead.approvedRecord?.approvedBy).toBe("dr-reviewer-a")
    expect(cHead.status).toBe("approved")
    expect(cHead.sourceApprovedReference).toBeUndefined()
  })

  it("B1 + B2 + B3 hardening: enforces allowedRestoreRoots (incl. traversal & symlink/junction escape), converts duplicate/conflicting TAR entries into sanitized CORRUPT_ASSET, and enforces workspaceId scope before staging", async () => {
    const allowedRoot = makeTempDir("ms56-hardening-root-")
    const outsideRoot = makeTempDir("ms56-hardening-outside-")
    const wsDirA = join(allowedRoot, "ws-src-a")
    mkdirSync(wsDirA, { recursive: true })

    const { store: storeA, owner } = await seedRichWorkspace({
      wsDir: wsDirA,
      workspaceId: "ws-hardening-src",
      projectId: "proj-hardening-1",
    })
    const backup = await createWorkspaceBackup(storeA, {
      principal: owner,
      backupId: "wsbkp-hardening-1",
      idempotencyKey: "hardening-bkp-1",
    })
    const backupFile = backup.packageDiskPath
    storeA.close()

    // B2-1: Duplicate core.sqlite entries in TAR -> sanitized CORRUPT_ASSET (NO raw EEXIST / local path!)
    const dupTarPath = join(makeTempDir("ms56-dup-tar-"), "dup-sqlite.msbackup.tar")
    const fakeSql1 = Buffer.from("SQLite format 3\0first")
    const fakeSql2 = Buffer.from("SQLite format 3\0second")
    const dupBody = {
      ...backup.backupRecord.manifest,
      sqliteSnapshotBytes: fakeSql1.byteLength,
      sqliteSnapshotSha256: createHash("sha256").update(fakeSql1).digest("hex"),
      assetCount: 0,
      totalAssetBytes: 0,
      assets: [],
    }
    const dupManifest = {
      ...dupBody,
      manifestDigestSha256: computeManifestDigestSha256(
        dupBody as unknown as Record<string, unknown>,
      ),
    }
    writeFileSync(
      dupTarPath,
      buildRawUstarArchive([
        {
          path: WORKSPACE_BACKUP_MANIFEST_PATH,
          bytes: Buffer.from(JSON.stringify(dupManifest)),
        },
        { path: WORKSPACE_BACKUP_SQLITE_PATH, bytes: fakeSql1 },
        { path: WORKSPACE_BACKUP_SQLITE_PATH, bytes: fakeSql2 },
      ]),
    )

    const dupTarget = join(allowedRoot, "tgt-dup")
    mkdirSync(dupTarget, { recursive: true })
    let dupErr: unknown
    try {
      await restoreWorkspaceFromBackup({
        principal: owner,
        expectedWorkspaceId: "ws-hardening-src",
        requireWorkspaceScope: true,
        allowedRestoreRoots: [allowedRoot],
        backupPath: dupTarPath,
        targetWorkspaceDir: dupTarget,
      })
    } catch (err) {
      dupErr = err
    }
    expect(dupErr).toMatchObject({ code: "CORRUPT_ASSET" })
    expect(containsLocalFilesystemPath((dupErr as Error).message)).toBe(false)
    expect(readdirSync(dupTarget)).toEqual([])

    // B2-2: Conflicting file vs directory path in TAR (assets/sha256/aa then assets/sha256/aa/bb) -> sanitized CORRUPT_ASSET
    const conflictTarPath = join(makeTempDir("ms56-conflict-tar-"), "conflict.msbackup.tar")
    writeFileSync(
      conflictTarPath,
      buildRawUstarArchive([
        {
          path: WORKSPACE_BACKUP_MANIFEST_PATH,
          bytes: Buffer.from(JSON.stringify(dupManifest)),
        },
        { path: "assets/sha256/aa", bytes: Buffer.from("file-at-parent") },
        { path: "assets/sha256/aa/bb", bytes: Buffer.from("child-under-file") },
      ]),
    )

    let conflictErr: unknown
    try {
      await restoreWorkspaceFromBackup({
        principal: owner,
        expectedWorkspaceId: "ws-hardening-src",
        requireWorkspaceScope: true,
        allowedRestoreRoots: [allowedRoot],
        backupPath: conflictTarPath,
        targetWorkspaceDir: dupTarget,
      })
    } catch (err) {
      conflictErr = err
    }
    expect(conflictErr).toMatchObject({ code: "CORRUPT_ASSET" })
    expect(containsLocalFilesystemPath((conflictErr as Error).message)).toBe(false)
    expect(readdirSync(dupTarget)).toEqual([])

    // B1-1: Unconfigured allowedRestoreRoots ([]) fails closed with PERMISSION_DENIED
    await expect(
      restoreWorkspaceFromBackup({
        principal: owner,
        expectedWorkspaceId: "ws-hardening-src",
        requireWorkspaceScope: true,
        allowedRestoreRoots: [],
        backupPath: backupFile,
        targetWorkspaceDir: dupTarget,
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "RESTORE_ROOTS_NOT_CONFIGURED" },
    })

    // B1-2: Outside path (even non-empty!), ../ traversal, and symlink/NTFS junction escaping root -> PERMISSION_DENIED with zero oracle leak
    const nonEmptyOutside = join(outsideRoot, "victim-dir")
    mkdirSync(nonEmptyOutside, { recursive: true })
    writeFileSync(join(nonEmptyOutside, "secret.txt"), "do-not-probe")
    const escapeLink = join(allowedRoot, "escape-link")
    symlinkSync(
      outsideRoot,
      escapeLink,
      process.platform === "win32" ? "junction" : "dir",
    )

    for (const badTarget of [
      nonEmptyOutside,
      join(allowedRoot, "..", "escaped-sibling"),
      escapeLink,
      join(escapeLink, "nested-escape"),
    ]) {
      let pathErr: unknown
      try {
        await restoreWorkspaceFromBackup({
          principal: owner,
          expectedWorkspaceId: "ws-hardening-src",
          requireWorkspaceScope: true,
          allowedRestoreRoots: [allowedRoot],
          backupPath: backupFile,
          targetWorkspaceDir: badTarget,
        })
      } catch (err) {
        pathErr = err
      }
      expect(pathErr).toMatchObject({
        code: "PERMISSION_DENIED",
        details: { reason: "RESTORE_PATH_NOT_AUTHORIZED", field: "targetWorkspaceDir" },
      })
      expect(
        (pathErr as { details?: Record<string, unknown> }).details?.existingEntryCount,
      ).toBeUndefined()
      expect(containsLocalFilesystemPath((pathErr as Error).message)).toBe(false)
    }

    // B1-3: Outside sourceWorkspaceDir is ALSO rejected BEFORE reading lock/discovery!
    await expect(
      restoreWorkspaceFromBackup({
        principal: owner,
        expectedWorkspaceId: "ws-hardening-src",
        requireWorkspaceScope: true,
        allowedRestoreRoots: [allowedRoot],
        backupPath: backupFile,
        targetWorkspaceDir: dupTarget,
        sourceWorkspaceDir: nonEmptyOutside,
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "RESTORE_PATH_NOT_AUTHORIZED", field: "sourceWorkspaceDir" },
    })

    // B3: Scoped other-workspace admin fails closed before staging when omitting workspaceId OR targeting mismatching workspaceId
    const otherWsAdmin = makeAdminPrincipal("ws-other-tenant", "other-admin")
    await expect(
      restoreWorkspaceFromBackup({
        principal: otherWsAdmin,
        requireWorkspaceScope: true,
        allowedRestoreRoots: [allowedRoot],
        backupPath: backupFile,
        targetWorkspaceDir: dupTarget,
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "WORKSPACE_SCOPE_REQUIRED" },
    })
    await expect(
      restoreWorkspaceFromBackup({
        principal: otherWsAdmin,
        expectedWorkspaceId: "ws-hardening-src",
        requireWorkspaceScope: true,
        allowedRestoreRoots: [allowedRoot],
        backupPath: backupFile,
        targetWorkspaceDir: dupTarget,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
    await expect(
      restoreWorkspaceFromBackup({
        principal: otherWsAdmin,
        expectedWorkspaceId: "ws-other-tenant",
        requireWorkspaceScope: true,
        allowedRestoreRoots: [allowedRoot],
        backupPath: backupFile,
        targetWorkspaceDir: dupTarget,
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "RESTORE_WORKSPACE_ID_MISMATCH" },
    })
    expect(readdirSync(dupTarget)).toEqual([])

    // Legitimate restore into the exact same retryable target inside allowedRoot with matching workspaceId SUCCEEDS!
    const okOut = await restoreWorkspaceFromBackup({
      principal: owner,
      expectedWorkspaceId: "ws-hardening-src",
      requireWorkspaceScope: true,
      allowedRestoreRoots: [allowedRoot],
      backupPath: backupFile,
      targetWorkspaceDir: dupTarget,
      sourceWorkspaceDir: wsDirA,
      sourceQuiesced: true,
    })
    expect(okOut.verifyOk).toBe(true)
    expect(okOut.workspaceId).toBe("ws-hardening-src")
  })
})
