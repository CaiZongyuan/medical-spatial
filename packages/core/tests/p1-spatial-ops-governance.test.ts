import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  type AuthPrincipal,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  type WorkerP1UpdatedSegment,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  OperationRegistry,
  type P1SpatialWorkerAdapter,
  WorkspaceStore,
  registerDefaultCoreOperations,
} from "../src/index.js"

const WS_ID = "ws-p1-gov"
const PROJ_ID = "proj-p1-gov"

const ADMIN_PRINCIPAL: AuthPrincipal = {
  schemaVersion: 1,
  actorId: "researcher-p1-gov",
  principalKind: "cli",
  allowedWorkspaces: [WS_ID],
  allowedProjects: [PROJ_ID],
  permissions: [
    SERVICE_PERMISSIONS.WORKSPACE_READ,
    SERVICE_PERMISSIONS.WORKSPACE_WRITE,
    SERVICE_PERMISSIONS.ARTIFACT_READ,
    SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    SERVICE_PERMISSIONS.ASSET_READ,
    SERVICE_PERMISSIONS.COMMENT_READ,
    SERVICE_PERMISSIONS.COMMENT_WRITE,
    SERVICE_PERMISSIONS.COMMENT_DISPATCH,
    SERVICE_PERMISSIONS.EVENTS_READ,
  ],
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex")
}

function makeGrid(dims: [number, number, number] = [8, 8, 4]) {
  return {
    schemaVersion: 1 as const,
    spatial: {
      kind: "patient" as const,
      frameId: "frame-p1-gov",
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: dims,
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
    dtype: "uint8" as const,
    storageOrder: "x-fastest" as const,
  }
}

function makeEmptyUpdatedSegment(
  segmentId: string,
  label: string,
): WorkerP1UpdatedSegment {
  const grid = makeGrid()
  const sliceDigests = [0, 1, 2, 3].map((z) => sha256Hex(`empty-slice-${z}`))
  const logical = sha256Hex(`logical-${segmentId}`)
  const obj = sha256Hex(`obj-${segmentId}`)
  return {
    segmentId,
    segmentNumber: 1,
    label,
    voxelCount: 0,
    volumeMm3: 0,
    volumeMl: 0,
    bboxIjk: null,
    nonEmptySlices: [],
    nonEmptySliceCount: 0,
    sliceDigestsSha256: sliceDigests,
    logicalMaskSha256: logical,
    objectDigestSha256: obj,
    checkpointIndex: {
      schemaVersion: 1,
      encodingVersion: 1,
      codec: "zstd",
      compressionLevel: 3,
      chunkDepthZ: 16,
      segmentNumber: 1,
      segmentLabel: label,
      referenceGrid: grid,
      empty: true,
      bboxXYZ: null,
      localDimsXYZ: [0, 0, 0],
      rowStrideBytes: 0,
      voxelCount: 0,
      logicalMaskSha256: logical,
      payloadByteLength: 0,
      indexByteLength: 0,
      chunks: [],
    },
    stagedCheckpointFileName: null,
    checkpointFileSha256: null,
    checkpointFileByteLength: 0,
  }
}

function insertSegArtifact(
  store: WorkspaceStore,
  artifactId: string,
  name: string,
  volRef: { id: string; revision: number },
  emptySeg: WorkerP1UpdatedSegment,
) {
  const grid = makeGrid()
  const payload = {
    schemaVersion: SCHEMA_VERSION,
    kind: "segmentation",
    targetVolume: volRef,
    grid,
    regularGrid: grid,
    overlapPolicy: "allow-overlap",
    approvedHead: null,
    referenceStatus: "unapproved-reference",
    sourceSeg: null,
    segmentCount: 1,
    segments: [
      {
        segmentId: emptySeg.segmentId,
        segmentNumber: 1,
        label: emptySeg.label,
        voxelCount: 0,
        volumeMm3: 0,
        volumeMl: 0,
        bboxIjk: null,
        nonEmptySlices: [],
        nonEmptySliceCount: 0,
        referencedFrameCount: 0,
        zeroFilledSliceCount: 0,
        sliceDigestsSha256: emptySeg.sliceDigestsSha256,
        logicalMaskSha256: emptySeg.logicalMaskSha256,
        objectDigestSha256: emptySeg.objectDigestSha256,
        checkpointAssetId: null,
        checkpointAsset: null,
        checkpointIndex: emptySeg.checkpointIndex,
        sourceFrameCount: 0,
        sourceSopReferences: [],
      },
    ],
    overlapSummary: [],
    contentDigestSha256: sha256Hex(`content-${artifactId}`),
    segmentationLogicalDigestSha256: sha256Hex(`seg-logical-${artifactId}`),
  }
  const now = "2026-01-01T00:00:00.000Z"
  const rawDb = new DatabaseSync(store.paths.dbPath)
  try {
    rawDb.exec("PRAGMA foreign_keys = ON;")
    rawDb
      .prepare(
        "INSERT INTO artifacts (artifact_id, workspace_id, project_id, kind, name, latest_revision, created_at, updated_at) VALUES (?, ?, ?, 'segmentation', ?, 1, ?, ?)",
      )
      .run(artifactId, store.workspaceId, PROJ_ID, name, now, now)
    rawDb
      .prepare(
        `INSERT INTO revisions (
          artifact_id, revision, workspace_id, project_id, kind, name,
          parent_revision, restored_from_artifact_id, restored_from_revision,
          spatial_json, payload_json, provenance_json, content_sha256, created_at
        ) VALUES (?, 1, ?, ?, 'segmentation', ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        artifactId,
        store.workspaceId,
        PROJ_ID,
        name,
        JSON.stringify(grid.spatial),
        JSON.stringify(payload),
        JSON.stringify({
          operationId: "op-seed",
          operationVersion: "1.0.0",
          engineVersion: "0.1.0",
          parametersHash: sha256Hex(artifactId),
          actorId: ADMIN_PRINCIPAL.actorId,
          createdAt: now,
        }),
        sha256Hex(JSON.stringify(payload)),
        now,
      )
  } finally {
    rawDb.close()
  }
  return { id: artifactId, revision: 1 }
}

function seedVolumeAndSeg(store: WorkspaceStore) {
  const grid = makeGrid()
  const volBytes = new Uint8Array(8 * 8 * 4)
  const volPub = store.putVolume({
    projectId: PROJ_ID,
    artifactId: "vol-1",
    name: "Seed Vol",
    actorId: ADMIN_PRINCIPAL.actorId,
    idempotencyKey: "seed-vol-1",
    grid,
    bytes: volBytes,
  })
  const volRef = {
    id: volPub.revision.id,
    revision: volPub.revision.revision,
  }
  const emptySeg = makeEmptyUpdatedSegment("seg-1-tumor", "Tumor")
  const segRef = insertSegArtifact(store, "seg-1", "Seed Seg", volRef, emptySeg)
  const seg2Ref = insertSegArtifact(
    store,
    "seg-2",
    "Other Seg",
    volRef,
    emptySeg,
  )
  return { volRef, segRef, seg2Ref, emptySeg }
}

async function waitForTerminalJob(store: WorkspaceStore, jobId: string) {
  for (let i = 0; i < 100; i += 1) {
    const job = store.getJob(jobId)
    if (
      job &&
      (job.status === "succeeded" ||
        job.status === "failed" ||
        job.status === "cancelled")
    ) {
      return job
    }
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`Timed out waiting for job ${jobId}`)
}

const tempDirs: string[] = []
const stores: WorkspaceStore[] = []

afterEach(() => {
  while (stores.length > 0) {
    stores.pop()!.close()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("D3 P1 Spatial Operations Core Governance (HV-1, HV-7, Spec #6)", () => {
  it("enforces D03 Step-1 comment-grant draftId & target checks before idempotency, resolves draft artifactId, and guards concurrent no-op draft CAS atomically", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p1-gov-"))
    tempDirs.push(dir)
    const store = WorkspaceStore.open({ workspaceDir: dir, workspaceId: WS_ID })
    stores.push(store)
    store.createProject({
      projectId: PROJ_ID,
      name: "P1 Gov Project",
    })

    const { volRef, segRef, seg2Ref, emptySeg } = seedVolumeAndSeg(store)

    let midFlightHook: (() => void) | null = null
    const fakeAdapter: P1SpatialWorkerAdapter = {
      async executeSegmentationMorphology() {
        midFlightHook?.()
        return {
          ok: true,
          result: {
            schemaVersion: SCHEMA_VERSION,
            status: "ok",
            operation: "fillHoles",
            radiusMm: null,
            fillHolesMode: "3d",
            roiIjk: null,
            changed: false,
            addedVoxelCount: 0,
            removedVoxelCount: 0,
            voxelCountBefore: 0,
            voxelCountAfter: 0,
            changedSlices: [],
            updatedSegment: emptySeg,
            overlapSummary: [],
            contentDigestSha256: sha256Hex("content-seg-1"),
            segmentationLogicalDigestSha256: sha256Hex("seg-logical-seg-1"),
          },
        }
      },
      async executeSegmentationFilterIslands() {
        throw new Error("not used")
      },
      async executeSegmentationInterpolate() {
        throw new Error("not used")
      },
      async executeSegmentationRegionGrow() {
        throw new Error("not used")
      },
      async executeSpatialRegister() {
        throw new Error("not used")
      },
      async executeVascularTerritory() {
        throw new Error("not used")
      },
    }

    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      {
        workerAdapter: {
          executeProbeCompute: async () => ({
            ok: false,
            error: {
              code: "WORKER_UNAVAILABLE",
              message: "unused",
              retryable: false,
            },
          }),
          ...fakeAdapter,
        },
        resourceBudget: {
          maxWorkerBytes: 256 * 1024 * 1024,
          reservedInteractiveBytes: 32 * 1024 * 1024,
          minSystemFreeMemoryBytes: 0,
        },
      },
    )

    // 1. Create comment + edit grant bound to seg-1@1
    const cmtRes = await registry.execute({
      operationId: "comment.create",
      principal: ADMIN_PRINCIPAL,
      workspaceId: WS_ID,
      projectId: PROJ_ID,
      idempotencyKey: "gov-cmt-create",
      input: {
        volume: volRef,
        target: segRef,
        frameId: "frame-p1-gov",
        message: "Test P1 governance",
        segmentIds: ["seg-1-tumor"],
        anchor: { kind: "point", pointLPS: [2, 2, 1] },
      },
    })
    const commentId =
      cmtRes.kind === "sync"
        ? (cmtRes.response.data as { comment: { commentId: string } }).comment
            .commentId
        : ""
    const sendRes = await registry.execute({
      operationId: "comment.send",
      principal: ADMIN_PRINCIPAL,
      workspaceId: WS_ID,
      projectId: PROJ_ID,
      idempotencyKey: "gov-cmt-send",
      input: {
        commentId,
        intent: "edit",
        allowedSegments: ["seg-1-tumor"],
        roi: { roiIjk: [0, 8, 0, 8, 0, 4] },
      },
    })
    const grantId =
      sendRes.kind === "sync"
        ? (sendRes.response.data as { grant: { grantId: string } }).grant
            .grantId
        : ""

    const draft1 = store.createDraft({
      projectId: PROJ_ID,
      actorId: ADMIN_PRINCIPAL.actorId,
      base: segRef,
      commentGrantId: grantId,
      idempotencyKey: "gov-draft-1",
      inputHash: sha256Hex("gov-draft-1"),
    }).draft
    const draftOther = store.createDraft({
      projectId: PROJ_ID,
      actorId: ADMIN_PRINCIPAL.actorId,
      base: seg2Ref,
      idempotencyKey: "gov-draft-other",
      inputHash: sha256Hex("gov-draft-other"),
    }).draft

    // HV-1a: Succeed a no-op job first, then reuse same idempotencyKey with different input lacking draftId -> MUST fail Step 1 PERMISSION_DENIED (NOT Step 2 IDEMPOTENCY_CONFLICT)!
    const okNoOpRes = await registry.execute({
      operationId: "segmentation.morphology",
      principal: ADMIN_PRINCIPAL,
      workspaceId: WS_ID,
      projectId: PROJ_ID,
      idempotencyKey: "gov-shared-key-1",
      input: {
        draftId: draft1.draftId,
        expectedRevision: draft1.head.revision,
        segmentId: "seg-1-tumor",
        operation: "fillHoles",
        commentGrantId: grantId,
      },
    })
    expect(okNoOpRes.kind).toBe("job")
    const okJob = await waitForTerminalJob(
      store,
      okNoOpRes.kind === "job" ? okNoOpRes.job.jobId : "",
    )
    expect(okJob.status).toBe("succeeded")

    await expect(
      registry.execute({
        operationId: "segmentation.morphology",
        principal: ADMIN_PRINCIPAL,
        workspaceId: WS_ID,
        projectId: PROJ_ID,
        idempotencyKey: "gov-shared-key-1",
        input: {
          segmentation: segRef,
          segmentId: "seg-1-tumor",
          operation: "dilate",
          radiusMm: 1.0,
          commentGrantId: grantId,
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "COMMENT_GRANT_DRAFT_REQUIRED" },
    })

    // HV-1b: Grant bound to seg-1 targeting draft for seg-2 MUST fail Step 1 with GRANT_TARGET_MISMATCH!
    await expect(
      registry.execute({
        operationId: "segmentation.morphology",
        principal: ADMIN_PRINCIPAL,
        workspaceId: WS_ID,
        projectId: PROJ_ID,
        idempotencyKey: "gov-wrong-draft-target",
        input: {
          draftId: draftOther.draftId,
          expectedRevision: draftOther.head.revision,
          segmentId: "seg-1-tumor",
          operation: "fillHoles",
          commentGrantId: grantId,
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "GRANT_TARGET_MISMATCH" },
    })

    // HV-1c: resolveTargetArtifactId resolves draft.artifactId when draftId + expectedRevision (without expectedHead) is passed!
    await expect(
      registry.execute({
        operationId: "segmentation.morphology",
        principal: ADMIN_PRINCIPAL,
        workspaceId: WS_ID,
        projectId: PROJ_ID,
        idempotencyKey: "gov-stale-latest-rev",
        expectedLatestRevision: 99,
        input: {
          draftId: draft1.draftId,
          expectedRevision: draft1.head.revision,
          segmentId: "seg-1-tumor",
          operation: "fillHoles",
          commentGrantId: grantId,
        },
      }),
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT" })

    // HV-7: Concurrent draft advance mid-flight while worker computes no-op -> atomic commit-time CAS fails job with REVISION_CONFLICT (STALE_DRAFT_HEAD)!
    const baseRev = store.getRevision(segRef)!
    midFlightHook = () => {
      store.commitDraftRevision({
        projectId: PROJ_ID,
        draftId: draft1.draftId,
        expectedHead: draft1.head,
        actorId: ADMIN_PRINCIPAL.actorId,
        operationName: "test.concurrentAdvance",
        operationVersion: "1.0.0",
        idempotencyKey: "gov-concurrent-advance-1",
        inputHash: sha256Hex("gov-concurrent-advance-1"),
        stagingOpId: "stage-concurrent-adv-1",
        stagedFiles: [],
        inheritedAssetBindings: [],
        sources: [{ ref: draft1.head, relation: "derived-from" }],
        artifactName: baseRev.name,
        buildRevisionPayloadAndOutput: ({ resultingRevision }) => ({
          payload: baseRev.payload,
          output: { head: resultingRevision },
          eventPayload: { draftId: draft1.draftId },
        }),
      })
    }
    const raceRes = await registry.execute({
      operationId: "segmentation.morphology",
      principal: ADMIN_PRINCIPAL,
      workspaceId: WS_ID,
      projectId: PROJ_ID,
      idempotencyKey: "gov-noop-race-advance",
      input: {
        draftId: draft1.draftId,
        expectedRevision: draft1.head.revision,
        segmentId: "seg-1-tumor",
        operation: "fillHoles",
        commentGrantId: grantId,
      },
    })
    const raceJob = await waitForTerminalJob(
      store,
      raceRes.kind === "job" ? raceRes.job.jobId : "",
    )
    expect(raceJob.status).toBe("failed")
    expect(raceJob.error?.code).toBe("REVISION_CONFLICT")
    expect(raceJob.error?.details?.reason).toBe("STALE_DRAFT_HEAD")
    midFlightHook = null

    // Spec #6: Heavy memory budget check fails closed BEFORE calling worker on spatial.register!
    const tinyBudgetRegistry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      {
        workerAdapter: {
          executeProbeCompute: async () => ({
            ok: false,
            error: {
              code: "WORKER_UNAVAILABLE",
              message: "unused",
              retryable: false,
            },
          }),
          ...fakeAdapter,
        },
        resourceBudget: {
          maxWorkerBytes: 2048,
          reservedInteractiveBytes: 1024,
          minSystemFreeMemoryBytes: 0,
        },
      },
    )
    const budgetRes = await tinyBudgetRegistry.execute({
      operationId: "spatial.register",
      principal: ADMIN_PRINCIPAL,
      workspaceId: WS_ID,
      projectId: PROJ_ID,
      idempotencyKey: "gov-reg-budget",
      input: {
        fixedVolume: volRef,
        movingVolume: volRef,
        transformType: "rigid",
      },
    })
    const budgetJob = await waitForTerminalJob(
      store,
      budgetRes.kind === "job" ? budgetRes.job.jobId : "",
    )
    expect(budgetJob.status).toBe("failed")
    expect(budgetJob.error?.code).toBe("LIMIT_EXCEEDED")
  })
})
