import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type AuthPrincipal,
  CommentCancelDeliveryOutputSchema,
  CommentClaimDeliveryOutputSchema,
  CommentInspectDeliveryOutputSchema,
  CommentListDeliveriesOutputSchema,
  CommentReassignDeliveryOutputSchema,
  CommentReplyOutputSchema,
  CommentSendOutputSchema,
  type RegularGrid,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  type SegmentationPayload,
  type Vec3,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import { CURRENT_STORE_SCHEMA_VERSION } from "../src/migrations.js"
import {
  OperationRegistry,
  registerDefaultCoreOperations,
} from "../src/operation-registry.js"
import { WorkspaceStore } from "../src/store.js"

const tempDirs: string[] = []
const openStores: WorkspaceStore[] = []

function makeTempWorkspaceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ms37-core-ws-"))
  tempDirs.push(dir)
  return dir
}

function hasLeakedPath(value: unknown): boolean {
  if (typeof value === "string") return containsLocalFilesystemPath(value)
  if (Array.isArray(value)) return value.some((item) => hasLeakedPath(item))
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((v) =>
      hasLeakedPath(v),
    )
  }
  return false
}

function makeGrid(frameId = "frame-ms37"): RegularGrid {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId,
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [16, 16, 6],
    voxelToWorld: [
      1.5, 0, 0, -12,
      0, 2.0, 0, -16,
      0, 0, 3.0, 10,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

function voxelToLps(grid: RegularGrid, x: number, y: number, z: number): Vec3 {
  const m = grid.voxelToWorld
  return [
    m[0] * x + m[1] * y + m[2] * z + m[3],
    m[4] * x + m[5] * y + m[6] * z + m[7],
    m[8] * x + m[9] * y + m[10] * z + m[11],
  ]
}

function makeSyntheticSegmentationPayload(
  grid: RegularGrid,
  volumeId: string,
): SegmentationPayload {
  const segGrid: RegularGrid = { ...grid, dtype: "uint8" }
  const zeroDigest = "0".repeat(64)
  const makeSeg = (id: string, num: number, label: string) => ({
    segmentId: id,
    segmentNumber: num,
    label,
    voxelCount: 0,
    volumeMm3: 0,
    volumeMl: 0,
    bboxIjk: null,
    nonEmptySlices: [],
    nonEmptySliceCount: 0,
    sliceDigestsSha256: Array.from({ length: 6 }, () => zeroDigest),
    logicalMaskSha256: zeroDigest,
    objectDigestSha256: zeroDigest,
    checkpointIndex: {
      schemaVersion: SCHEMA_VERSION,
      encodingVersion: 1 as const,
      codec: "zstd" as const,
      compressionLevel: 1,
      chunkDepthZ: 8,
      segmentNumber: num,
      segmentLabel: label,
      referenceGrid: segGrid,
      empty: true,
      bboxXYZ: null,
      localDimsXYZ: [0, 0, 0] as [number, number, number],
      rowStrideBytes: 0,
      voxelCount: 0,
      logicalMaskSha256: zeroDigest,
      payloadByteLength: 0,
      indexByteLength: 0,
      chunks: [],
    },
    checkpointAssetId: null,
    checkpointAsset: null,
    referencedFrameCount: 0,
    zeroFilledSliceCount: 6,
    sourceFrameCount: 0,
    sourceSopReferences: [],
  })

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "segmentation",
    targetVolume: { id: volumeId, revision: 1 },
    grid: segGrid,
    regularGrid: segGrid,
    overlapPolicy: "allow-overlap",
    approvedHead: null,
    referenceStatus: "unapproved-reference",
    sourceSeg: null,
    segmentCount: 2,
    segments: [
      makeSeg("seg-liver", 1, "Liver"),
      makeSeg("seg-tumor", 2, "Tumor_1"),
    ],
    overlapSummary: [],
    contentDigestSha256: zeroDigest,
    segmentationLogicalDigestSha256: zeroDigest,
  }
}

function makePrincipal(
  actorId: string,
  permissions: string[],
  extra?: Partial<AuthPrincipal>,
): AuthPrincipal {
  return {
    schemaVersion: SCHEMA_VERSION,
    actorId,
    actorType: "human",
    principalKind: "cli",
    allowedWorkspaces: ["ws-ms37"],
    allowedProjects: ["proj-a"],
    permissions,
    ...extra,
  }
}

function seedProject(store: WorkspaceStore, projectId = "proj-a") {
  store.createProject({ projectId, name: `Project ${projectId}` })
  const grid = makeGrid(`frame-${projectId}`)
  const volBytes = new Uint8Array(16 * 16 * 6 * 2)
  const vol = store.putVolume({
    projectId,
    artifactId: `vol-${projectId}`,
    name: "Synthetic CT",
    actorId: "seeder",
    idempotencyKey: `seed-vol-${projectId}`,
    grid,
    bytes: volBytes,
  })
  const segPayload = makeSyntheticSegmentationPayload(grid, vol.revision.id)
  const seg = store.putArtifact({
    projectId,
    artifactId: `seg-${projectId}`,
    kind: "segmentation",
    name: "Synthetic SEG",
    actorId: "seeder",
    idempotencyKey: `seed-seg-${projectId}`,
    operationName: "segmentation.import",
    bytes: Buffer.from(JSON.stringify(segPayload), "utf8"),
    mediaType: "application/json",
    spatial: grid.spatial,
    payload: segPayload as unknown as Record<string, unknown>,
  })
  return {
    grid,
    volumeRef: { id: vol.revision.id, revision: 1 },
    segRef: { id: seg.revision.id, revision: 1 },
  }
}

const FULL_PERMS = [
  SERVICE_PERMISSIONS.WORKSPACE_READ,
  SERVICE_PERMISSIONS.WORKSPACE_WRITE,
  SERVICE_PERMISSIONS.ARTIFACT_READ,
  SERVICE_PERMISSIONS.ARTIFACT_WRITE,
  SERVICE_PERMISSIONS.COMMENT_READ,
  SERVICE_PERMISSIONS.COMMENT_WRITE,
  SERVICE_PERMISSIONS.COMMENT_DISPATCH,
]

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()?.close()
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

describe("MS-37 Comment Delivery Lifecycle — Migration v6, Single-Claim Idempotency, Reassignment & Auth", () => {
  it("migrates seamlessly from schema v5 -> v6 preserving prior comments, grants, replies, and workspace integrity", async () => {
    const dir = makeTempWorkspaceDir()
    const v5 = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-ms37",
      targetSchemaVersion: 5,
    })
    const { grid, volumeRef, segRef } = seedProject(v5, "proj-a")
    const v5Registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => v5 }),
    )
    const clinician = makePrincipal("clinician-v5", FULL_PERMS)

    const cRes = await v5Registry.execute({
      operationId: "comment.create",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-v5-cmt",
      input: {
        commentId: "cmt-v5",
        volume: volumeRef,
        target: segRef,
        segmentId: "seg-tumor",
        frameId: grid.spatial.frameId,
        anchor: { kind: "point", pointLPS: voxelToLps(grid, 6, 6, 2) },
        message: "Check tumor margin in v5 schema.",
      },
    })
    expect(cRes.kind).toBe("sync")

    const sRes = await v5Registry.execute({
      operationId: "comment.send",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-v5-send",
      input: {
        commentId: "cmt-v5",
        intent: "ask",
        grantId: "cgrant-v5",
        deliveryId: "cdeliv-v5",
        targetSessionId: "sess-v5-old",
      },
    })
    expect(sRes.kind).toBe("sync")
    expect(v5.getWorkspaceInfo().sqlite.schemaUserVersion).toBe(5)
    v5.close()

    // Reopen at current schema version (v6)
    const v6 = WorkspaceStore.open({
      workspaceDir: dir,
      workspaceId: "ws-ms37",
    })
    openStores.push(v6)
    expect(CURRENT_STORE_SCHEMA_VERSION).toBe(10)
    expect(v6.getWorkspaceInfo().sqlite.schemaUserVersion).toBe(10)

    const deliveryBefore = v6.getCommentDelivery("cdeliv-v5")
    expect(deliveryBefore).not.toBeNull()
    expect(deliveryBefore?.deliveryId).toBe("cdeliv-v5")
    expect(deliveryBefore?.deliveryStatus).toBe("pending")
    expect(deliveryBefore?.targetSessionId).toBe("sess-v5-old")
    expect(deliveryBefore?.reassignedCount).toBe(0)
    expect(deliveryBefore?.previousSessionIds).toEqual([])

    const v6Registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => v6 }),
    )
    const reassigned = await v6Registry.execute({
      operationId: "comment.reassignDelivery",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-v6-reassign",
      input: {
        deliveryId: "cdeliv-v5",
        targetSessionId: "sess-v6-new",
        reason: "upgraded session after migration",
      },
    })
    expect(reassigned.kind).toBe("sync")
    if (reassigned.kind === "sync") {
      const out = CommentReassignDeliveryOutputSchema.parse(
        reassigned.response.data,
      )
      expect(out.reassigned).toBe(true)
      expect(out.delivery.targetSessionId).toBe("sess-v6-new")
      expect(out.delivery.previousSessionIds).toEqual(["sess-v5-old"])
    }

    const verify = v6.verifyWorkspace()
    expect(verify.ok).toBe(true)
    expect(verify.foreignKeysOk).toBe(true)
    expect(verify.sqliteIntegrityOk).toBe(true)
  })

  it("enforces stable deliveryId lifecycle, single-claim idempotency across repeated wakes, missing targetSessionId pending state, and pure reply without mutating approved_heads", async () => {
    const dir = makeTempWorkspaceDir()
    const store = WorkspaceStore.open({ workspaceDir: dir, workspaceId: "ws-ms37" })
    openStores.push(store)
    const { grid, volumeRef, segRef } = seedProject(store, "proj-a")
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
    )

    const clinician = makePrincipal("clinician-1", FULL_PERMS)
    const agent1 = makePrincipal("agent-1", FULL_PERMS, { actorType: "agent" })
    const agent2 = makePrincipal("agent-2", FULL_PERMS, { actorType: "agent" })

    await registry.execute({
      operationId: "comment.create",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-cmt-1",
      input: {
        commentId: "cmt-life",
        volume: volumeRef,
        target: segRef,
        segmentId: "seg-tumor",
        frameId: grid.spatial.frameId,
        anchor: { kind: "point", pointLPS: voxelToLps(grid, 5, 5, 2) },
        message: "Verify whether lesion boundary needs edit.",
      },
    })

    // 1. Missing targetSessionId -> cleanly retained as pending unassigned
    const sendUnassigned = await registry.execute({
      operationId: "comment.send",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-send-unassigned",
      input: {
        commentId: "cmt-life",
        intent: "ask",
        deliveryId: "cdeliv-unassigned",
        grantId: "cgrant-unassigned",
      },
    })
    expect(sendUnassigned.kind).toBe("sync")
    if (sendUnassigned.kind === "sync") {
      const parsed = CommentSendOutputSchema.parse(sendUnassigned.response.data)
      expect(parsed.delivery.deliveryId).toBe("cdeliv-unassigned")
      expect(parsed.delivery.deliveryStatus).toBe("pending")
      expect(parsed.delivery.targetSessionId).toBeNull()
      expect(hasLeakedPath(parsed)).toBe(false)
    }

    // 2. Unavailable/offline targetSessionId -> cleanly retained as pending
    await registry.execute({
      operationId: "comment.send",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-send-offline",
      input: {
        commentId: "cmt-life",
        intent: "ask",
        deliveryId: "cdeliv-offline",
        grantId: "cgrant-offline",
        targetSessionId: "sess-offline-99",
      },
    })

    // List unassigned pending deliveries
    const unassignedList = await registry.execute({
      operationId: "comment.listDeliveries",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      input: { deliveryStatus: "pending", unassignedOnly: true },
    })
    expect(unassignedList.kind).toBe("sync")
    if (unassignedList.kind === "sync") {
      const listed = CommentListDeliveriesOutputSchema.parse(
        unassignedList.response.data,
      )
      expect(listed.totalCount).toBe(1)
      expect(listed.items[0].delivery.deliveryId).toBe("cdeliv-unassigned")
    }

    // 3. Single-claim by agent-1 on sess-alpha
    const claim1 = await registry.execute({
      operationId: "comment.claimDelivery",
      principal: agent1,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-claim-1",
      input: {
        deliveryId: "cdeliv-unassigned",
        sessionId: "sess-alpha",
      },
    })
    expect(claim1.kind).toBe("sync")
    let firstOpId = ""
    let firstClaimedAt = ""
    if (claim1.kind === "sync") {
      const out1 = CommentClaimDeliveryOutputSchema.parse(claim1.response.data)
      expect(out1.delivery.deliveryStatus).toBe("claimed")
      expect(out1.delivery.claimedBySessionId).toBe("sess-alpha")
      expect(out1.delivery.claimedByActorId).toBe("agent-1")
      expect(out1.alreadyClaimedBySelf).toBe(false)
      expect(claim1.response.replayed).toBe(false)
      firstOpId = out1.claimReceiptOperationId
      firstClaimedAt = out1.delivery.claimedAt!
      expect(claim1.response.receipt?.operationId).toBe(firstOpId)
    }

    // 4. Repeated delivery wake / polling by SAME session & actor with a NEW idempotencyKey ->
    // returns EXACT single claim receipt with ZERO duplicate claim rows/events!
    const claimRepeatNewKey = await registry.execute({
      operationId: "comment.claimDelivery",
      principal: agent1,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-claim-1-poll-retry",
      input: {
        deliveryId: "cdeliv-unassigned",
        sessionId: "sess-alpha",
      },
    })
    expect(claimRepeatNewKey.kind).toBe("sync")
    if (claimRepeatNewKey.kind === "sync") {
      const out2 = CommentClaimDeliveryOutputSchema.parse(
        claimRepeatNewKey.response.data,
      )
      expect(out2.alreadyClaimedBySelf).toBe(true)
      expect(out2.claimReceiptOperationId).toBe(firstOpId)
      expect(out2.delivery.claimedAt).toBe(firstClaimedAt)
      expect(claimRepeatNewKey.response.replayed).toBe(true)
      expect(claimRepeatNewKey.response.receipt?.operationId).toBe(firstOpId)
    }

    // Verify strictly 1 claim operation receipt & 1 claim event in SQLite!
    const claimReceipts = store
      .listOperationReceipts({ projectId: "proj-a" })
      .filter((r) => r.operationName === "comment.claimDelivery")
    expect(claimReceipts).toHaveLength(1)
    expect(claimReceipts[0].operationId).toBe(firstOpId)
    const claimEvents = store
      .listEvents({ projectId: "proj-a" })
      .filter((e) => e.eventType === "comment.delivery.claimed")
    expect(claimEvents).toHaveLength(1)

    // 5. Different actor spoofing the same sessionId is rejected with 409 DELIVERY_ALREADY_CLAIMED
    await expect(
      registry.execute({
        operationId: "comment.claimDelivery",
        principal: agent2,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-claim-spoof",
        input: {
          deliveryId: "cdeliv-unassigned",
          sessionId: "sess-alpha",
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({ reason: "DELIVERY_ALREADY_CLAIMED" }),
    })

    // 6. Pure reply with noChangeConclusion + evidenceRefs NEVER mutates approved_heads
    const approvedBefore = store.getApprovedHead(segRef.id)
    expect(approvedBefore).toBeNull()

    const replyRes = await registry.execute({
      operationId: "comment.reply",
      principal: agent1,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-reply-nochange",
      input: {
        commentId: "cmt-life",
        deliveryId: "cdeliv-unassigned",
        sessionId: "sess-alpha",
        message: "Reviewed adjacent slices; current segmentation matches anatomy, no modification needed.",
        evidenceRefs: [
          { kind: "observation", observationId: "obs-z2-axial", label: "Axial z=2" },
          { kind: "artifact", artifact: volumeRef, label: "Reference CT" },
        ],
        noChangeConclusion: true,
      },
    })
    expect(replyRes.kind).toBe("sync")
    if (replyRes.kind === "sync") {
      const rOut = CommentReplyOutputSchema.parse(replyRes.response.data)
      expect(rOut.reply.deliveryId).toBe("cdeliv-unassigned")
      expect(rOut.reply.sessionId).toBe("sess-alpha")
      expect(rOut.reply.noChangeNeeded).toBe(true)
      expect(rOut.reply.evidenceRefs).toHaveLength(2)
      expect(rOut.delivery?.deliveryStatus).toBe("replied")
      expect(rOut.delivery?.replyId).toBe(rOut.reply.replyId)
      expect(rOut.delivery?.noChangeConclusion).toBe(true)
      expect(rOut.delivery?.linkedEvidenceRefs).toHaveLength(2)
    }
    expect(store.getApprovedHead(segRef.id)).toBeNull()

    // Duplicate reply on already-replied delivery with new key -> 409 DELIVERY_ALREADY_REPLIED
    await expect(
      registry.execute({
        operationId: "comment.reply",
        principal: agent1,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-reply-dup",
        input: {
          commentId: "cmt-life",
          deliveryId: "cdeliv-unassigned",
          sessionId: "sess-alpha",
          message: "Duplicate late reply.",
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({ reason: "DELIVERY_ALREADY_REPLIED" }),
    })

    // 7. Cannot cancel an already-replied delivery
    await expect(
      registry.execute({
        operationId: "comment.cancelDelivery",
        principal: clinician,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-cancel-replied",
        input: { deliveryId: "cdeliv-unassigned" },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({ reason: "DELIVERY_ALREADY_REPLIED" }),
    })

    // 8. Cancel the pending offline delivery -> revokes grant & blocks later claim/reassign
    const cancelRes = await registry.execute({
      operationId: "comment.cancelDelivery",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-cancel-offline",
      input: {
        deliveryId: "cdeliv-offline",
        reason: "Offline session abandoned",
      },
    })
    expect(cancelRes.kind).toBe("sync")
    if (cancelRes.kind === "sync") {
      const cOut = CommentCancelDeliveryOutputSchema.parse(
        cancelRes.response.data,
      )
      expect(cOut.previousDeliveryStatus).toBe("pending")
      expect(cOut.delivery.deliveryStatus).toBe("cancelled")
      expect(cOut.delivery.cancelReason).toBe("Offline session abandoned")
      expect(cOut.grant.status).toBe("revoked")
    }

    await expect(
      registry.execute({
        operationId: "comment.claimDelivery",
        principal: agent1,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-claim-cancelled",
        input: { deliveryId: "cdeliv-offline", sessionId: "sess-offline-99" },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({ reason: "DELIVERY_CANCELLED" }),
    })
  })

  it("handles atomic reassignment of pending delivery, rejects late old-session claim/reply, and returns existing progress without clobbering when already claimed or replied", async () => {
    const dir = makeTempWorkspaceDir()
    const store = WorkspaceStore.open({ workspaceDir: dir, workspaceId: "ws-ms37" })
    openStores.push(store)
    const { grid, volumeRef, segRef } = seedProject(store, "proj-a")
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
    )

    const clinician = makePrincipal("clinician-r", FULL_PERMS)
    const agentOld = makePrincipal("agent-old", FULL_PERMS, { actorType: "agent" })
    const agentNew = makePrincipal("agent-new", FULL_PERMS, { actorType: "agent" })

    await registry.execute({
      operationId: "comment.create",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-r-cmt",
      input: {
        commentId: "cmt-reassign",
        volume: volumeRef,
        target: segRef,
        segmentId: "seg-tumor",
        frameId: grid.spatial.frameId,
        anchor: { kind: "point", pointLPS: voxelToLps(grid, 7, 7, 2) },
        message: "Inspect tumor border.",
      },
    })

    await registry.execute({
      operationId: "comment.send",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-r-send",
      input: {
        commentId: "cmt-reassign",
        intent: "ask",
        deliveryId: "cdeliv-reassign",
        grantId: "cgrant-reassign",
        targetSessionId: "sess-old",
      },
    })

    // Wrong session cannot claim before reassignment
    await expect(
      registry.execute({
        operationId: "comment.claimDelivery",
        principal: agentNew,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-early-wrong",
        input: { deliveryId: "cdeliv-reassign", sessionId: "sess-new" },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({
        reason: "DELIVERY_SESSION_MISMATCH",
        expectedSessionId: "sess-old",
        requestedSessionId: "sess-new",
      }),
    })

    // Atomic reassignment: sess-old -> sess-new
    const reassigned = await registry.execute({
      operationId: "comment.reassignDelivery",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-r-reassign-1",
      input: {
        deliveryId: "cdeliv-reassign",
        targetSessionId: "sess-new",
        expectedTargetSessionId: "sess-old",
        reason: "sess-old disconnected",
      },
    })
    expect(reassigned.kind).toBe("sync")
    if (reassigned.kind === "sync") {
      const rOut = CommentReassignDeliveryOutputSchema.parse(
        reassigned.response.data,
      )
      expect(rOut.reassigned).toBe(true)
      expect(rOut.outcome).toBe("reassigned")
      expect(rOut.previousTargetSessionId).toBe("sess-old")
      expect(rOut.delivery.targetSessionId).toBe("sess-new")
      expect(rOut.delivery.reassignedCount).toBe(1)
      expect(rOut.delivery.previousSessionIds).toEqual(["sess-old"])
    }

    // Late old session claim MUST fail cleanly with 409 DELIVERY_SESSION_MISMATCH
    await expect(
      registry.execute({
        operationId: "comment.claimDelivery",
        principal: agentOld,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-late-old-claim",
        input: { deliveryId: "cdeliv-reassign", sessionId: "sess-old" },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({
        reason: "DELIVERY_SESSION_MISMATCH",
        expectedSessionId: "sess-new",
        requestedSessionId: "sess-old",
      }),
    })

    // Late old session direct reply MUST also fail with 409 DELIVERY_SESSION_MISMATCH
    await expect(
      registry.execute({
        operationId: "comment.reply",
        principal: agentOld,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-late-old-reply",
        input: {
          commentId: "cmt-reassign",
          deliveryId: "cdeliv-reassign",
          sessionId: "sess-old",
          message: "Late reply from old session should be rejected.",
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({ reason: "DELIVERY_SESSION_MISMATCH" }),
    })

    // New session claims cleanly
    const newClaim = await registry.execute({
      operationId: "comment.claimDelivery",
      principal: agentNew,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-new-claim",
      input: { deliveryId: "cdeliv-reassign", sessionId: "sess-new" },
    })
    expect(newClaim.kind).toBe("sync")
    const claimOpId =
      newClaim.kind === "sync"
        ? CommentClaimDeliveryOutputSchema.parse(newClaim.response.data)
            .claimReceiptOperationId
        : ""

    // Attempting reassignment AFTER claim does NOT clobber — returns existing progress!
    const afterClaimReassign = await registry.execute({
      operationId: "comment.reassignDelivery",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-r-reassign-after-claim",
      input: {
        deliveryId: "cdeliv-reassign",
        targetSessionId: "sess-third",
      },
    })
    expect(afterClaimReassign.kind).toBe("sync")
    if (afterClaimReassign.kind === "sync") {
      const out = CommentReassignDeliveryOutputSchema.parse(
        afterClaimReassign.response.data,
      )
      expect(out.reassigned).toBe(false)
      expect(out.outcome).toBe("already_claimed")
      expect(out.delivery.deliveryStatus).toBe("claimed")
      expect(out.delivery.targetSessionId).toBe("sess-new")
      expect(out.delivery.claimedBySessionId).toBe("sess-new")
      expect(out.delivery.reassignedCount).toBe(1)
      expect(out.existingProgress?.deliveryStatus).toBe("claimed")
      expect(out.existingProgress?.claimedBySessionId).toBe("sess-new")
      expect(out.existingProgress?.claimOperationId).toBe(claimOpId)
    }

    // New session replies
    const replyRes = await registry.execute({
      operationId: "comment.reply",
      principal: agentNew,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-new-reply",
      input: {
        commentId: "cmt-reassign",
        deliveryId: "cdeliv-reassign",
        sessionId: "sess-new",
        message: "Verified boundary; no modification needed.",
        noChangeNeeded: true,
      },
    })
    expect(replyRes.kind).toBe("sync")
    const replyId =
      replyRes.kind === "sync"
        ? CommentReplyOutputSchema.parse(replyRes.response.data).reply.replyId
        : ""

    // Attempting reassignment AFTER reply returns existing replied progress without clobbering
    const afterReplyReassign = await registry.execute({
      operationId: "comment.reassignDelivery",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-r-reassign-after-reply",
      input: {
        deliveryId: "cdeliv-reassign",
        targetSessionId: "sess-fourth",
      },
    })
    expect(afterReplyReassign.kind).toBe("sync")
    if (afterReplyReassign.kind === "sync") {
      const out = CommentReassignDeliveryOutputSchema.parse(
        afterReplyReassign.response.data,
      )
      expect(out.reassigned).toBe(false)
      expect(out.outcome).toBe("already_replied")
      expect(out.existingProgress?.deliveryStatus).toBe("replied")
      expect(out.existingProgress?.replyId).toBe(replyId)
    }

    // Inspect delivery verifies persisted claimReceipt + reply
    const inspected = await registry.execute({
      operationId: "comment.inspectDelivery",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      input: { deliveryId: "cdeliv-reassign" },
    })
    expect(inspected.kind).toBe("sync")
    if (inspected.kind === "sync") {
      const iOut = CommentInspectDeliveryOutputSchema.parse(
        inspected.response.data,
      )
      expect(iOut.delivery.deliveryStatus).toBe("replied")
      expect(iOut.claimReceipt?.operationId).toBe(claimOpId)
      expect(iOut.replies).toHaveLength(1)
      expect(iOut.replies[0].replyId).toBe(replyId)
      expect(hasLeakedPath(iOut)).toBe(false)
    }
  })

  it("enforces D03 auth-before-idempotency, central principal.commentGrantId containment, segment isolation, and cross-project delivery protection", async () => {
    const dir = makeTempWorkspaceDir()
    const store = WorkspaceStore.open({ workspaceDir: dir, workspaceId: "ws-ms37" })
    openStores.push(store)
    const projA = seedProject(store, "proj-a")
    const projB = seedProject(store, "proj-b")
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
    )

    const clinicianAll = makePrincipal("clinician-all", FULL_PERMS, {
      allowedProjects: ["proj-a", "proj-b"],
    })

    // Create comments & deliveries in proj-a (two grants: ask on tumor, edit on liver) and proj-b
    await registry.execute({
      operationId: "comment.create",
      principal: clinicianAll,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-a-cmt",
      input: {
        commentId: "cmt-a",
        volume: projA.volumeRef,
        target: projA.segRef,
        segmentId: "seg-tumor",
        frameId: projA.grid.spatial.frameId,
        anchor: { kind: "point", pointLPS: voxelToLps(projA.grid, 4, 4, 2) },
        message: "Project A tumor comment",
      },
    })
    await registry.execute({
      operationId: "comment.send",
      principal: clinicianAll,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-a-send-1",
      input: {
        commentId: "cmt-a",
        intent: "ask",
        grantId: "cgrant-a-ask",
        deliveryId: "cdeliv-a-ask",
        targetSessionId: "sess-a1",
      },
    })
    await registry.execute({
      operationId: "comment.send",
      principal: clinicianAll,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-a-send-2",
      input: {
        commentId: "cmt-a",
        intent: "edit",
        grantId: "cgrant-a-edit",
        deliveryId: "cdeliv-a-edit",
        targetSessionId: "sess-a2",
        allowedSegments: ["seg-liver"],
        roi: { roiIjk: [2, 8, 2, 8, 1, 3] },
      },
    })

    await registry.execute({
      operationId: "comment.create",
      principal: clinicianAll,
      workspaceId: "ws-ms37",
      projectId: "proj-b",
      idempotencyKey: "k-b-cmt",
      input: {
        commentId: "cmt-b",
        volume: projB.volumeRef,
        target: projB.segRef,
        segmentId: "seg-tumor",
        frameId: projB.grid.spatial.frameId,
        anchor: { kind: "point", pointLPS: voxelToLps(projB.grid, 4, 4, 2) },
        message: "Project B comment",
      },
    })

    // 1. Grant-scoped agent principal (bound to cgrant-a-ask)
    const askAgent = makePrincipal("agent-ask-scoped", FULL_PERMS, {
      actorType: "agent",
      allowedProjects: ["proj-a"],
      commentGrantId: "cgrant-a-ask",
    })
    const askOps = registry.listAuthorizedOperationIds(askAgent, "ws-ms37")
    expect(askOps).toContain("comment.claimDelivery")
    expect(askOps).toContain("comment.inspectDelivery")
    expect(askOps).toContain("comment.listDeliveries")
    expect(askOps).not.toContain("comment.reassignDelivery")
    expect(askOps).not.toContain("comment.cancelDelivery")

    // Ask-scoped agent CANNOT call reassignDelivery or cancelDelivery
    await expect(
      registry.execute({
        operationId: "comment.reassignDelivery",
        principal: askAgent,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-ask-reassign-deny",
        input: { deliveryId: "cdeliv-a-ask", targetSessionId: "sess-hijack" },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({
        reason: "COMMENT_INTENT_WRITE_FORBIDDEN",
      }),
    })

    await expect(
      registry.execute({
        operationId: "comment.cancelDelivery",
        principal: askAgent,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-ask-cancel-deny",
        input: { deliveryId: "cdeliv-a-ask" },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({
        reason: "COMMENT_INTENT_WRITE_FORBIDDEN",
      }),
    })

    // Ask-scoped agent CANNOT claim/inspect OTHER delivery in same project
    await expect(
      registry.execute({
        operationId: "comment.claimDelivery",
        principal: askAgent,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-ask-other-claim-deny",
        input: { deliveryId: "cdeliv-a-edit", sessionId: "sess-a2" },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "COMMENT_GRANT_MISMATCH" }),
    })

    // listDeliveries for grant-scoped agent returns ONLY its own grant's delivery
    const scopedList = await registry.execute({
      operationId: "comment.listDeliveries",
      principal: askAgent,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      input: {},
    })
    expect(scopedList.kind).toBe("sync")
    if (scopedList.kind === "sync") {
      const listed = CommentListDeliveriesOutputSchema.parse(
        scopedList.response.data,
      )
      expect(listed.totalCount).toBe(1)
      expect(listed.items[0].delivery.deliveryId).toBe("cdeliv-a-ask")
    }

    // Ask-scoped agent CAN claim its own delivery
    const askClaim = await registry.execute({
      operationId: "comment.claimDelivery",
      principal: askAgent,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-ask-own-claim",
      input: { deliveryId: "cdeliv-a-ask", sessionId: "sess-a1" },
    })
    expect(askClaim.kind).toBe("sync")

    // Ask-scoped agent CANNOT attach linkedReviewId or candidate to reply
    await expect(
      registry.execute({
        operationId: "comment.reply",
        principal: askAgent,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-ask-linked-rev-deny",
        input: {
          commentId: "cmt-a",
          deliveryId: "cdeliv-a-ask",
          sessionId: "sess-a1",
          message: "Trying to attach review under ask grant",
          linkedReviewId: "rev-fake",
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({
        reason: "COMMENT_INTENT_WRITE_FORBIDDEN",
      }),
    })

    // 2. D03 Auth-Before-Idempotency: after losing COMMENT_WRITE or project access,
    // replaying k-ask-own-claim MUST fail with 403 BEFORE returning cached receipt!
    const revokedAskAgent = makePrincipal(
      "agent-ask-scoped",
      [SERVICE_PERMISSIONS.COMMENT_READ],
      {
        actorType: "agent",
        allowedProjects: ["proj-a"],
        commentGrantId: "cgrant-a-ask",
      },
    )
    await expect(
      registry.execute({
        operationId: "comment.claimDelivery",
        principal: revokedAskAgent,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-ask-own-claim",
        input: { deliveryId: "cdeliv-a-ask", sessionId: "sess-a1" },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    const switchedProjAgent = makePrincipal("agent-ask-scoped", FULL_PERMS, {
      actorType: "agent",
      allowedProjects: ["proj-b"],
    })
    await expect(
      registry.execute({
        operationId: "comment.claimDelivery",
        principal: switchedProjAgent,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-ask-own-claim",
        input: { deliveryId: "cdeliv-a-ask", sessionId: "sess-a1" },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 3. Cross-project smuggling: calling proj-b with proj-a's deliveryId or evidenceRef -> 403
    const projBOnly = makePrincipal("clinician-b", FULL_PERMS, {
      allowedProjects: ["proj-b"],
    })
    await expect(
      registry.execute({
        operationId: "comment.inspectDelivery",
        principal: projBOnly,
        workspaceId: "ws-ms37",
        projectId: "proj-b",
        input: { deliveryId: "cdeliv-a-ask" },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "CROSS_PROJECT_DELIVERY" }),
    })

    await expect(
      registry.execute({
        operationId: "comment.reply",
        principal: projBOnly,
        workspaceId: "ws-ms37",
        projectId: "proj-b",
        idempotencyKey: "k-b-xproj-ev",
        input: {
          commentId: "cmt-b",
          message: "Attempting cross-project evidence ref",
          evidenceRefs: [{ kind: "artifact", artifact: projA.volumeRef }],
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "CROSS_PROJECT_EVIDENCE" }),
    })

    // 4. Restricted-segment principal cannot reassign/claim edit delivery targeting seg-liver
    const tumorOnly = makePrincipal("clinician-tumor-only", FULL_PERMS, {
      allowedProjects: ["proj-a"],
      allowedSegments: ["seg-tumor"],
    })
    await expect(
      registry.execute({
        operationId: "comment.reassignDelivery",
        principal: tumorOnly,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-tumor-reassign-liver-deny",
        input: { deliveryId: "cdeliv-a-edit", targetSessionId: "sess-x" },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "SEGMENT_NOT_AUTHORIZED" }),
    })

    // 5. Dispatcher without ARTIFACT_WRITE cannot reassign/cancel an 'edit' delivery (capability containment)
    const askDispatcherOnly = makePrincipal(
      "dispatcher-no-write",
      [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
        SERVICE_PERMISSIONS.COMMENT_READ,
        SERVICE_PERMISSIONS.COMMENT_DISPATCH,
      ],
      { allowedProjects: ["proj-a"] },
    )
    await expect(
      registry.execute({
        operationId: "comment.reassignDelivery",
        principal: askDispatcherOnly,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-disp-reassign-edit-deny",
        input: { deliveryId: "cdeliv-a-edit", targetSessionId: "sess-x" },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({
        reason: "CAPABILITY_ESCALATION_FORBIDDEN",
      }),
    })
  })

  it("enforces B1 allowedSegments on comment.reply evidenceRefs (mesh, all 5 measurement types, unrecognized fail-closed), candidate, and linkedReviewId BEFORE idempotency", async () => {
    const dir = makeTempWorkspaceDir()
    const store = WorkspaceStore.open({ workspaceDir: dir, workspaceId: "ws-ms37" })
    openStores.push(store)
    const { grid, volumeRef, segRef } = seedProject(store, "proj-a")
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
    )

    const clinician = makePrincipal("clinician-b1", FULL_PERMS)
    const tumorOnly = makePrincipal("tumor-only-user", FULL_PERMS, {
      allowedSegments: ["seg-tumor"],
    })
    const zeroDigest = "0".repeat(64)
    const nowIso = "2026-04-01T00:00:00.000Z"

    // Create tumor-scoped comment (accessible to tumorOnly)
    await registry.execute({
      operationId: "comment.create",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-b1-cmt",
      input: {
        commentId: "cmt-b1-tumor",
        volume: volumeRef,
        target: segRef,
        segmentId: "seg-tumor",
        frameId: grid.spatial.frameId,
        anchor: { kind: "point", pointLPS: voxelToLps(grid, 6, 6, 2) },
        message: "Tumor-scoped comment for B1 verification.",
      },
    })

    const putPayloadArtifact = (
      artifactId: string,
      kind: "measurement" | "mesh",
      payload: Record<string, unknown>,
    ) => {
      const res = store.putArtifact({
        projectId: "proj-a",
        artifactId,
        kind,
        name: artifactId,
        actorId: "seeder",
        idempotencyKey: `k-seed-${artifactId}`,
        operationName: `seed.${kind}`,
        bytes: Buffer.from(JSON.stringify(payload), "utf8"),
        mediaType: "application/json",
        spatial: grid.spatial,
        payload,
      })
      return { id: res.revision.id, revision: res.revision.revision }
    }

    // 1. Volume measurement for unauthorized seg-liver vs authorized seg-tumor
    const makeVolMeasPayload = (segmentId: string, segmentNumber: number, label: string) => ({
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementKind: "spatial.volume",
      sourceSegmentation: segRef,
      sourceSegmentationContentSha256: zeroDigest,
      sourceSegmentationLogicalDigestSha256: zeroDigest,
      grid,
      algorithmId: "spatial.volume.binary-voxel-count",
      algorithmVersion: "1.0.0",
      definition: "count(mask > 0) * abs(det(voxelToWorld[0:3,0:3])) mm^3; mL = mm^3 / 1000",
      toleranceMm3: 1e-6,
      overlapPolicy: "independent-per-segment",
      affineDeterminant: 9.0,
      voxelVolumeMm3: 9.0,
      segments: [
        {
          segmentId,
          segmentNumber,
          label,
          voxelCount: 10,
          voxelVolumeMm3: 9.0,
          affineDeterminant: 9.0,
          volumeMm3: 90,
          volumeMl: 0.09,
          bboxIjk: null,
          isEmpty: false,
          sourceCheckpointAssetId: null,
          sourceLogicalMaskSha256: zeroDigest,
        },
      ],
      totalMeasuredSegments: 1,
      computedAt: nowIso,
    })
    const measLiverRef = putPayloadArtifact(
      "meas-liver",
      "measurement",
      makeVolMeasPayload("seg-liver", 1, "Liver"),
    )
    const measTumorRef = putPayloadArtifact(
      "meas-tumor",
      "measurement",
      makeVolMeasPayload("seg-tumor", 2, "Tumor_1"),
    )

    // 2. Mesh for unauthorized seg-liver vs authorized seg-tumor
    const makeMeshPayload = (segmentId: string, segmentNumber: number, label: string) => ({
      schemaVersion: SCHEMA_VERSION,
      kind: "mesh",
      meshRole: "formal",
      sourceSegmentation: segRef,
      sourceSegmentationContentSha256: zeroDigest,
      sourceSegmentationLogicalDigestSha256: zeroDigest,
      sourceLogicalMaskSha256: zeroDigest,
      segmentId,
      segmentNumber,
      label,
      frameId: grid.spatial.frameId,
      unit: "mm",
      coordinateSystem: "LPS",
      grid,
      algorithmId: "vtk.flying-edges-3d",
      algorithmVersion: "1.0.0",
      vtkVersion: "9.7.2",
      isovalue: 0.5,
      boundaryPadVoxels: 1,
      parameters: {
        smoothingIterations: 0,
        smoothingPassBand: 0.1,
        decimationTargetReduction: 0,
      },
      cacheKeySha256: zeroDigest,
      isEmpty: true,
      vertexCount: 0,
      triangleCount: 0,
      rawDegenerateTriangleCount: 0,
      degenerateTriangleCount: 0,
      boundsLPS: null,
      cropGeometry: null,
      surfaceAreaMm2: 0,
      meshEnclosedVolumeMm3: 0,
      sourceMaskVoxelCount: 0,
      sourceMaskVolumeMm3: 0,
      sourceMaskVolumeMl: 0,
      volumeMeasurementNote: "test",
      surfaceSha256: zeroDigest,
      vtpAssetRef: null,
      binaryGeometryAssetRef: null,
      jobId: "job-1",
      computedAt: nowIso,
    })
    const meshLiverRef = putPayloadArtifact(
      "mesh-liver",
      "mesh",
      makeMeshPayload("seg-liver", 1, "Liver"),
    )
    const meshTumorRef = putPayloadArtifact(
      "mesh-tumor",
      "mesh",
      makeMeshPayload("seg-tumor", 2, "Tumor_1"),
    )

    // 3. Components measurement for unauthorized seg-liver
    const compLiverRef = putPayloadArtifact("meas-comp-liver", "measurement", {
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementKind: "segmentation.components",
      sourceSegmentation: segRef,
      sourceSegmentationContentSha256: zeroDigest,
      sourceSegmentId: "seg-liver",
      sourceSegmentNumber: 1,
      sourceSegmentLabel: "Liver",
      sourceLogicalMaskSha256: zeroDigest,
      grid,
      connectivity: "26-corner",
      connectivityDescription: "26-connected",
      minVoxels: 1,
      algorithmId: "segmentation.components.connected-labeling",
      algorithmVersion: "1.0.0",
      affineDeterminant: 9.0,
      voxelVolumeMm3: 9.0,
      totalSourceVoxels: 0,
      totalSourceVolumeMm3: 0,
      totalSourceVolumeMl: 0,
      totalComponentCount: 0,
      filteredComponentCount: 0,
      excludedComponentCount: 0,
      components: [],
      computedAt: nowIso,
    })

    // 4. Algorithm measurement for unauthorized seg-liver
    const algLiverRef = putPayloadArtifact("meas-alg-liver", "measurement", {
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementType: "external-algorithm",
      measurementKind: "radiomics-stats",
      segmentId: "seg-liver",
      targetVolume: volumeRef,
      sourceSegmentation: segRef,
      regularGrid: grid,
      authorizedRoiIjk: null,
      resultAsset: {
        assetId: "asset-alg-1",
        sha256: zeroDigest,
        mediaType: "application/json",
        byteLength: 2,
      },
      data: { meanHu: 65 },
      dataDigestSha256: zeroDigest,
      externalAlgorithmProvenance: {
        schemaVersion: SCHEMA_VERSION,
        resultType: "derived-measurement",
        callerDeclared: {
          algorithmName: "ext-alg",
          algorithmVersion: "1.0.0",
          environment: "python-3.12",
          parameters: {},
          parametersHash: zeroDigest,
          declaredInputs: {
            sourceVolume: volumeRef,
            sourceVolumeDigestSha256: zeroDigest,
            sourceSegmentation: segRef,
            sourceSegmentationContentDigestSha256: zeroDigest,
            sourceSegmentLogicalMaskSha256: null,
            verifiedInputDigestSha256: null,
          },
        },
        coreMeasured: {
          actorId: "seeder",
          actorType: "human",
          principalKind: "cli",
          submittedAt: nowIso,
          uploadSessionId: "up-1",
          uploadFileName: "metrics.json",
          uploadExpiresAt: nowIso,
          measuredUploadSha256: zeroDigest,
          measuredUploadByteLength: 2,
          verifiedInputDigestSha256: zeroDigest,
          measuredOutputDigestSha256: zeroDigest,
          changedVoxelCount: null,
          addedVoxelCount: null,
          removedVoxelCount: null,
          netDeltaVoxels: null,
          actualChangedBboxIjk: null,
          authorizedRoiIjk: null,
          outOfRoiChangedVoxelCount: 0,
          executablePluginRejectedCheckPassed: true,
        },
      },
    })

    // 5. Unrecognized measurement payload -> must fail closed (UNRECOGNIZED_SEGMENT_SCOPE)
    const unknownMeasRef = putPayloadArtifact("meas-unknown", "measurement", {
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementKind: "custom.unrecognized",
      value: 42,
    })

    // 6. Create a pending review request targeting segRef (which contains seg-liver + seg-tumor)
    await registry.execute({
      operationId: "draft.create",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-b1-draft",
      input: {
        base: segRef,
        draftId: "draft-b1-liver",
      },
    })
    store.saveValidationReport({
      schemaVersion: SCHEMA_VERSION,
      validationId: "val-b1-1",
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      candidate: segRef,
      contentHash: zeroDigest,
      passed: true,
      checks: [
        {
          checkId: "chk-grid",
          kind: "spatial-grid",
          passed: true,
          message: "Grid verified.",
        },
      ],
      verifiedAt: nowIso,
      engineVersion: "0.1.0",
    })
    store.submitReviewRequest({
      projectId: "proj-a",
      reviewId: "rev-liver",
      draftId: "draft-b1-liver",
      expectedCandidate: segRef,
      validationId: "val-b1-1",
      contentHash: zeroDigest,
      comparisonBaseline: segRef,
      summary: {
        changedSegmentCount: 0,
        totalSegmentCount: 2,
        totalAddedVoxels: 0,
        totalRemovedVoxels: 0,
        netDeltaVoxels: 0,
        netVolumeDeltaMm3: 0,
        netVolumeDeltaMl: 0,
        changedSlices: [],
        isEmptyDiff: true,
      },
      perSegmentDiffs: [],
      actorId: "clinician-b1",
      idempotencyKey: "k-b1-submit-rev",
      inputHash: "c".repeat(64),
    })

    // Positive: tumor-only user CAN cite seg-tumor measurement & mesh
    const okReply = await registry.execute({
      operationId: "comment.reply",
      principal: tumorOnly,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-b1-committed",
      input: {
        commentId: "cmt-b1-tumor",
        message: "Authorized tumor-only evidence.",
        evidenceRefs: [
          { kind: "measurement", artifact: measTumorRef },
          { kind: "artifact", artifact: meshTumorRef },
        ],
      },
    })
    expect(okReply.kind).toBe("sync")

    // Fresh keys: ALL unauthorized-segment references MUST fail with 403 SEGMENT_NOT_AUTHORIZED
    for (const [label, input] of [
      [
        "volume measurement (seg-liver)",
        {
          commentId: "cmt-b1-tumor",
          message: "Unauthorized liver measurement",
          evidenceRefs: [{ kind: "measurement", artifact: measLiverRef }],
        },
      ],
      [
        "mesh (seg-liver)",
        {
          commentId: "cmt-b1-tumor",
          message: "Unauthorized liver mesh",
          evidenceRefs: [{ kind: "artifact", artifact: meshLiverRef }],
        },
      ],
      [
        "components measurement (seg-liver)",
        {
          commentId: "cmt-b1-tumor",
          message: "Unauthorized liver components",
          evidenceRefs: [{ kind: "measurement", artifact: compLiverRef }],
        },
      ],
      [
        "algorithm measurement (seg-liver)",
        {
          commentId: "cmt-b1-tumor",
          message: "Unauthorized liver alg measurement",
          evidenceRefs: [{ kind: "measurement", artifact: algLiverRef }],
        },
      ],
      [
        "linkedReviewId containing seg-liver",
        {
          commentId: "cmt-b1-tumor",
          message: "Unauthorized review link",
          linkedReviewId: "rev-liver",
        },
      ],
      [
        "reviewId containing seg-liver",
        {
          commentId: "cmt-b1-tumor",
          message: "Unauthorized reviewId",
          reviewId: "rev-liver",
        },
      ],
      [
        "candidate segmentation containing seg-liver",
        {
          commentId: "cmt-b1-tumor",
          message: "Unauthorized candidate seg",
          candidate: segRef,
        },
      ],
    ] as const) {
      await expect(
        registry.execute({
          operationId: "comment.reply",
          principal: tumorOnly,
          workspaceId: "ws-ms37",
          projectId: "proj-a",
          idempotencyKey: `k-b1-fresh-${label}`,
          input,
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "SEGMENT_NOT_AUTHORIZED" }),
      })

      // D03 Auth-Before-Idempotency: reusing ALREADY-COMMITTED key "k-b1-committed"
      // with unauthorized payload MUST return 403 PERMISSION_DENIED (NEVER 409 IDEMPOTENCY_CONFLICT)!
      await expect(
        registry.execute({
          operationId: "comment.reply",
          principal: tumorOnly,
          workspaceId: "ws-ms37",
          projectId: "proj-a",
          idempotencyKey: "k-b1-committed",
          input,
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "SEGMENT_NOT_AUTHORIZED" }),
      })
    }

    // Fail-closed on unrecognized measurement payload (both fresh key & reused key)
    for (const key of ["k-b1-unknown-fresh", "k-b1-committed"]) {
      await expect(
        registry.execute({
          operationId: "comment.reply",
          principal: tumorOnly,
          workspaceId: "ws-ms37",
          projectId: "proj-a",
          idempotencyKey: key,
          input: {
            commentId: "cmt-b1-tumor",
            message: "Unrecognized measurement",
            evidenceRefs: [{ kind: "measurement", artifact: unknownMeasRef }],
          },
        }),
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "UNRECOGNIZED_SEGMENT_SCOPE" }),
      })
    }
  })

  it("enforces B2 mandatory matching sessionId on comment.reply for both targetSessionId-pinned pending and claimed deliveries while preserving unassigned pending compatibility", async () => {
    const dir = makeTempWorkspaceDir()
    const store = WorkspaceStore.open({ workspaceDir: dir, workspaceId: "ws-ms37" })
    openStores.push(store)
    const { grid, volumeRef, segRef } = seedProject(store, "proj-a")
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
    )

    const clinician = makePrincipal("clinician-b2", FULL_PERMS)
    const agent = makePrincipal("agent-b2", FULL_PERMS, { actorType: "agent" })

    await registry.execute({
      operationId: "comment.create",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-b2-cmt",
      input: {
        commentId: "cmt-b2",
        volume: volumeRef,
        target: segRef,
        segmentId: "seg-tumor",
        frameId: grid.spatial.frameId,
        anchor: { kind: "point", pointLPS: voxelToLps(grid, 6, 6, 2) },
        message: "Session binding regression check.",
      },
    })

    // Case 1: Pinned pending delivery (targetSessionId = "sess-pinned")
    await registry.execute({
      operationId: "comment.send",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-b2-send-pinned",
      input: {
        commentId: "cmt-b2",
        intent: "ask",
        grantId: "cgrant-b2-pinned",
        deliveryId: "cdeliv-b2-pinned",
        targetSessionId: "sess-pinned",
      },
    })

    // Omitting sessionId on a targetSessionId-pinned pending delivery MUST fail with 409 DELIVERY_SESSION_MISMATCH!
    await expect(
      registry.execute({
        operationId: "comment.reply",
        principal: agent,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-b2-reply-pinned-omitted",
        input: {
          commentId: "cmt-b2",
          deliveryId: "cdeliv-b2-pinned",
          message: "Bypass attempt omitting sessionId on pinned pending delivery",
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({
        reason: "DELIVERY_SESSION_MISMATCH",
        expectedSessionId: "sess-pinned",
        requestedSessionId: null,
      }),
    })

    // Matching sessionId succeeds
    const pinnedReplyOk = await registry.execute({
      operationId: "comment.reply",
      principal: agent,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-b2-reply-pinned-ok",
      input: {
        commentId: "cmt-b2",
        deliveryId: "cdeliv-b2-pinned",
        sessionId: "sess-pinned",
        message: "Legitimate pinned session reply.",
      },
    })
    expect(pinnedReplyOk.kind).toBe("sync")

    // Case 2: Claimed delivery (claimedBySessionId = "sess-claimed", claimedByActorId = "agent-b2")
    await registry.execute({
      operationId: "comment.send",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-b2-send-claimed",
      input: {
        commentId: "cmt-b2",
        intent: "ask",
        grantId: "cgrant-b2-claimed",
        deliveryId: "cdeliv-b2-claimed",
        targetSessionId: null,
      },
    })
    await registry.execute({
      operationId: "comment.claimDelivery",
      principal: agent,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-b2-claim",
      input: {
        deliveryId: "cdeliv-b2-claimed",
        sessionId: "sess-claimed",
      },
    })

    // Omitting sessionId on a claimed delivery (even by the SAME actor!) MUST fail with 409 DELIVERY_SESSION_MISMATCH!
    await expect(
      registry.execute({
        operationId: "comment.reply",
        principal: agent,
        workspaceId: "ws-ms37",
        projectId: "proj-a",
        idempotencyKey: "k-b2-reply-claimed-omitted",
        input: {
          commentId: "cmt-b2",
          deliveryId: "cdeliv-b2-claimed",
          message: "Bypass attempt omitting sessionId on claimed delivery",
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({
        reason: "DELIVERY_SESSION_MISMATCH",
        claimedBySessionId: "sess-claimed",
        requestedSessionId: null,
      }),
    })

    // Matching sessionId succeeds
    const claimedReplyOk = await registry.execute({
      operationId: "comment.reply",
      principal: agent,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-b2-reply-claimed-ok",
      input: {
        commentId: "cmt-b2",
        deliveryId: "cdeliv-b2-claimed",
        sessionId: "sess-claimed",
        message: "Legitimate claimed session reply.",
      },
    })
    expect(claimedReplyOk.kind).toBe("sync")

    // Case 3: Unassigned pending delivery (targetSessionId = null) remains MS-36 compatible without sessionId
    await registry.execute({
      operationId: "comment.send",
      principal: clinician,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-b2-send-unassigned",
      input: {
        commentId: "cmt-b2",
        intent: "ask",
        grantId: "cgrant-b2-unassigned",
        deliveryId: "cdeliv-b2-unassigned",
      },
    })
    const unassignedReplyOk = await registry.execute({
      operationId: "comment.reply",
      principal: agent,
      workspaceId: "ws-ms37",
      projectId: "proj-a",
      idempotencyKey: "k-b2-reply-unassigned-ok",
      input: {
        commentId: "cmt-b2",
        commentGrantId: "cgrant-b2-unassigned",
        message: "Backward-compatible MS-36 reply without sessionId on unassigned pending delivery.",
      },
    })
    expect(unassignedReplyOk.kind).toBe("sync")
  })
})
