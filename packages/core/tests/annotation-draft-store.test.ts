import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  type AuthPrincipal,
  type RegularGrid,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SegmentationPayloadSchema,
  type WorkerAnnotationApplyStrokeData,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  type AnnotationApplyStrokeWorkerRequest,
  type AnnotationWorkerAdapter,
  OperationRegistry,
  WorkspaceStore,
  registerDefaultCoreOperations,
} from "../src/index.js"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex")
}

function makePrincipal(overrides?: Partial<AuthPrincipal> & { allowedSegments?: string[] }): AuthPrincipal {
  return {
    schemaVersion: SCHEMA_VERSION,
    actorId: "researcher-alice",
    principalKind: "cli",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      SERVICE_PERMISSIONS.ASSET_READ,
    ],
    allowedWorkspaces: ["ws-ms20-core"],
    allowedProjects: ["ws-ms20-core:proj-liver"],
    ...overrides,
  } as AuthPrincipal
}

function makeGrid(frameId = "dicom-for:1.2.826.0.1.3680043.20"): RegularGrid {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId,
      dicomFrameOfReferenceUID: "1.2.826.0.1.3680043.20",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [32, 32, 10],
    voxelToWorld: [
      1, 0, 0, -100,
      0, 1, 0, -50,
      0, 0, 1.5, 10,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "uint8",
  }
}

function seedReferenceSegmentation(store: WorkspaceStore, projectId: string): {
  volumeRef: { id: string; revision: number }
  segRef: { id: string; revision: number }
  grid: RegularGrid
} {
  const grid = makeGrid()
  const volBytes = new Uint8Array(32 * 32 * 10)
  const volRes = store.putVolume({
    projectId,
    artifactId: "vol-ref-1",
    name: "Reference CT",
    actorId: "seed-importer",
    idempotencyKey: "seed-vol-1",
    grid,
    bytes: volBytes,
  })

  const rawSegBytes = Buffer.from("synthetic-raw-dicom-seg")
  const rawSegSha = sha256Hex(rawSegBytes)
  const emptySliceDigest = sha256Hex("empty-slice\x0032x32")
  const sliceDigests = Array.from({ length: 10 }, () => emptySliceDigest)
  const emptyLogical = sha256Hex(
    JSON.stringify({ dimensionsXYZ: [32, 32, 10], sliceDigests, version: 1 }),
  )
  const seg1ObjDigest = sha256Hex("obj-seg-1-liver-v1")
  const seg2ObjDigest = sha256Hex("obj-seg-2-tumor-v1")

  const segPayload = SegmentationPayloadSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    kind: "segmentation",
    sourceFormat: "dicom-seg",
    targetVolume: { id: volRes.revision.id, revision: volRes.revision.revision },
    grid,
    regularGrid: grid,
    overlapPolicy: "allow-overlap",
    approvedHead: null,
    referenceStatus: "unapproved-reference",
    sourceSeg: {
      sopInstanceUid: "1.2.3.4.5.seg",
      seriesInstanceUid: "1.2.3.4.seg-series",
      studyInstanceUid: "1.2.3.study",
      frameOfReferenceUid: "1.2.826.0.1.3680043.20",
      transferSyntaxUid: "1.2.840.10008.1.2.1",
      segmentationType: "BINARY",
      frameCount: 0,
      sourceFileName: "reference-seg.dcm",
      sourceSha256: rawSegSha,
      sourceByteLength: rawSegBytes.byteLength,
      rawAsset: {
        assetId: `asset-${rawSegSha}`,
        sha256: rawSegSha,
        mediaType: "application/dicom",
        byteLength: rawSegBytes.byteLength,
      },
    },
    segmentCount: 2,
    segments: [
      {
        segmentId: "seg-1-liver",
        segmentNumber: 1,
        label: "Liver",
        voxelCount: 0,
        volumeMm3: 0,
        volumeMl: 0,
        bboxIjk: null,
        nonEmptySlices: [],
        nonEmptySliceCount: 0,
        referencedFrameCount: 0,
        zeroFilledSliceCount: 10,
        sliceDigestsSha256: sliceDigests,
        logicalMaskSha256: emptyLogical,
        objectDigestSha256: seg1ObjDigest,
        checkpointAssetId: null,
        checkpointAsset: null,
        checkpointIndex: {
          schemaVersion: SCHEMA_VERSION,
          encodingVersion: 1,
          codec: "zstd",
          compressionLevel: 1,
          chunkDepthZ: 8,
          segmentNumber: 1,
          segmentLabel: "Liver",
          referenceGrid: grid,
          empty: true,
          bboxXYZ: null,
          localDimsXYZ: [0, 0, 0],
          rowStrideBytes: 0,
          voxelCount: 0,
          logicalMaskSha256: emptyLogical,
          payloadByteLength: 0,
          indexByteLength: 0,
          chunks: [],
        },
        sourceFrameCount: 0,
        sourceSopReferences: [],
      },
      {
        segmentId: "seg-2-tumor",
        segmentNumber: 2,
        label: "Tumor_1",
        voxelCount: 0,
        volumeMm3: 0,
        volumeMl: 0,
        bboxIjk: null,
        nonEmptySlices: [],
        nonEmptySliceCount: 0,
        referencedFrameCount: 0,
        zeroFilledSliceCount: 10,
        sliceDigestsSha256: sliceDigests,
        logicalMaskSha256: emptyLogical,
        objectDigestSha256: seg2ObjDigest,
        checkpointAssetId: null,
        checkpointAsset: null,
        checkpointIndex: {
          schemaVersion: SCHEMA_VERSION,
          encodingVersion: 1,
          codec: "zstd",
          compressionLevel: 1,
          chunkDepthZ: 8,
          segmentNumber: 2,
          segmentLabel: "Tumor_1",
          referenceGrid: grid,
          empty: true,
          bboxXYZ: null,
          localDimsXYZ: [0, 0, 0],
          rowStrideBytes: 0,
          voxelCount: 0,
          logicalMaskSha256: emptyLogical,
          payloadByteLength: 0,
          indexByteLength: 0,
          chunks: [],
        },
        sourceFrameCount: 0,
        sourceSopReferences: [],
      },
    ],
    overlapSummary: [
      {
        segmentIds: ["seg-1-liver", "seg-2-tumor"],
        segmentNumbers: [1, 2],
        segmentLabels: ["Liver", "Tumor_1"],
        overlapVoxelCount: 0,
        overlapVolumeMm3: 0,
        overlapVolumeMl: 0,
        relation: "disjoint",
      },
    ],
    contentDigestSha256: sha256Hex("collection-v1"),
    segmentationLogicalDigestSha256: sha256Hex("seg-logical-v1"),
  })

  const segPut = store.putArtifact({
    projectId,
    artifactId: "seg-ref-1",
    kind: "segmentation",
    name: "Reference Liver SEG",
    actorId: "seed-importer",
    idempotencyKey: "seed-seg-1",
    operationName: "segmentation.import",
    bytes: rawSegBytes,
    mediaType: "application/dicom",
    assetRole: "source-seg",
    sources: [{ id: volRes.revision.id, revision: volRes.revision.revision }],
    spatial: grid.spatial,
    payload: segPayload as Record<string, unknown>,
  })

  return {
    volumeRef: { id: volRes.revision.id, revision: volRes.revision.revision },
    segRef: { id: segPut.revision.id, revision: segPut.revision.revision },
    grid,
  }
}

function makeDeterministicStrokeAdapter(): {
  adapter: AnnotationWorkerAdapter
  callLog: AnnotationApplyStrokeWorkerRequest[]
} {
  const callLog: AnnotationApplyStrokeWorkerRequest[] = []
  let seq = 0

  const adapter: AnnotationWorkerAdapter = {
    async executeAnnotationApplyStroke(request) {
      callLog.push(request)
      const { stroke, targetSegment, regularGrid, outputDir } = request

      // Simulate out-of-ROI check if point lands outside roiIjk
      if (stroke.roiIjk) {
        const [rx0, rx1, ry0, ry1] = stroke.roiIjk
        const pt = stroke.pointsLPS[0]
        const vx = pt[0] - regularGrid.voxelToWorld[3]
        const vy = pt[1] - regularGrid.voxelToWorld[7]
        if (vx - stroke.radiusMm < rx0 || vx + stroke.radiusMm >= rx1 || vy - stroke.radiusMm < ry0 || vy + stroke.radiusMm >= ry1) {
          return {
            ok: false,
            error: {
              code: "PERMISSION_DENIED",
              message: "Stroke extends outside authorized roiIjk.",
              details: { reason: "STROKE_OUT_OF_ROI" },
              retryable: false,
            },
          }
        }
      }

      // Treat erase on empty segment as clean no-op
      if (stroke.operation === "erase" && targetSegment.voxelCount === 0) {
        const noopResult: WorkerAnnotationApplyStrokeData = {
          schemaVersion: SCHEMA_VERSION,
          status: "ok",
          changed: false,
          noChange: true,
          authoritativeAppliedOnce: true,
          clientPatchSuperseded: stroke.clientPatchSuperseded,
          addedVoxels: 0,
          removedVoxels: 0,
          netDeltaVoxels: 0,
          voxelCountBefore: 0,
          voxelCountAfter: 0,
          volumeMm3After: 0,
          volumeMlAfter: 0,
          patchBboxIjk: null,
          beforeDigestSha256: targetSegment.logicalMaskSha256,
          afterDigestSha256: targetSegment.logicalMaskSha256,
          beforeObjectDigestSha256: targetSegment.objectDigestSha256,
          afterObjectDigestSha256: targetSegment.objectDigestSha256,
          changedSlices: [],
          recomputedSlices: [],
          encoding: "rle-xor",
          patchByteLength: 0,
          rleXorByteLength: 0,
          bitmapXorByteLength: 0,
          stagedPatchFileName: null,
          patchFileSha256: null,
          updatedSegment: {
            bboxIjk: null,
            nonEmptySlices: [],
            nonEmptySliceCount: 0,
            sliceDigestsSha256: targetSegment.sliceDigestsSha256,
            logicalMaskSha256: targetSegment.logicalMaskSha256,
            objectDigestSha256: targetSegment.objectDigestSha256,
            checkpointIndex: targetSegment.checkpointIndex,
            stagedCheckpointFileName: null,
            checkpointFileSha256: null,
            checkpointFileByteLength: 0,
          },
          overlapSummary: [...request.existingOverlapSummary],
          contentDigestSha256: sha256Hex("collection-v1"),
          segmentationLogicalDigestSha256: sha256Hex("seg-logical-v1"),
        }
        return { ok: true, result: noopResult }
      }

      seq += 1
      const added = stroke.operation === "paint" ? 13 : 0
      const removed = stroke.operation === "erase" ? Math.min(5, targetSegment.voxelCount) : 0
      const countAfter = targetSegment.voxelCount + added - removed
      const patchBytes = Buffer.from(`MXP1\x01patch-${seq}-${stroke.commandId}`)
      const patchFileName = `patch_${seq}.xor.bin`
      writeFileSync(resolve(outputDir, patchFileName), patchBytes)

      const ckptBytes = Buffer.from(`d05-ckpt-${seq}-${stroke.commandId}`)
      const ckptFileName = `ckpt_${seq}.d05.bin`
      writeFileSync(resolve(outputDir, ckptFileName), ckptBytes)

      const newSliceDigests = [...targetSegment.sliceDigestsSha256]
      newSliceDigests[stroke.sliceIndex] = sha256Hex(`slice-${stroke.sliceIndex}-rev-${seq}`)
      const afterLogical = sha256Hex(`logical-rev-${seq}`)
      const afterObj = sha256Hex(`obj-${targetSegment.segmentId}-rev-${seq}`)

      const result: WorkerAnnotationApplyStrokeData = {
        schemaVersion: SCHEMA_VERSION,
        status: "ok",
        changed: true,
        noChange: false,
        authoritativeAppliedOnce: true,
        clientPatchSuperseded: stroke.clientPatchSuperseded,
        addedVoxels: added,
        removedVoxels: removed,
        netDeltaVoxels: added - removed,
        voxelCountBefore: targetSegment.voxelCount,
        voxelCountAfter: countAfter,
        volumeMm3After: countAfter * 1.5,
        volumeMlAfter: (countAfter * 1.5) / 1000,
        patchBboxIjk: [10, 15, 10, 15, stroke.sliceIndex, stroke.sliceIndex + 1],
        beforeDigestSha256: targetSegment.logicalMaskSha256,
        afterDigestSha256: afterLogical,
        beforeObjectDigestSha256: targetSegment.objectDigestSha256,
        afterObjectDigestSha256: afterObj,
        changedSlices: [stroke.sliceIndex],
        recomputedSlices: [stroke.sliceIndex],
        encoding: "rle-xor",
        patchByteLength: patchBytes.byteLength,
        rleXorByteLength: patchBytes.byteLength,
        bitmapXorByteLength: patchBytes.byteLength + 32,
        stagedPatchFileName: patchFileName,
        patchFileSha256: sha256Hex(patchBytes),
        updatedSegment: {
          bboxIjk: [10, 15, 10, 15, stroke.sliceIndex, stroke.sliceIndex + 1],
          nonEmptySlices: [stroke.sliceIndex],
          nonEmptySliceCount: 1,
          sliceDigestsSha256: newSliceDigests,
          logicalMaskSha256: afterLogical,
          objectDigestSha256: afterObj,
          checkpointIndex: {
            schemaVersion: SCHEMA_VERSION,
            encodingVersion: 1,
            codec: "zstd",
            compressionLevel: 1,
            chunkDepthZ: 8,
            segmentNumber: targetSegment.segmentNumber,
            segmentLabel: targetSegment.label,
            referenceGrid: regularGrid,
            empty: false,
            bboxXYZ: [10, 15, 10, 15, stroke.sliceIndex, stroke.sliceIndex + 1],
            localDimsXYZ: [5, 5, 1],
            rowStrideBytes: 1,
            voxelCount: countAfter,
            logicalMaskSha256: afterLogical,
            payloadByteLength: ckptBytes.byteLength,
            indexByteLength: 64,
            chunks: [
              {
                chunkIndex: 0,
                localZStart: 0,
                localZEnd: 1,
                globalZStart: stroke.sliceIndex,
                globalZEnd: stroke.sliceIndex + 1,
                byteOffset: 0,
                compressedByteLength: ckptBytes.byteLength,
                uncompressedByteLength: 5,
                compressedSha256: sha256Hex(ckptBytes),
                uncompressedSha256: sha256Hex("raw-5"),
              },
            ],
          },
          stagedCheckpointFileName: ckptFileName,
          checkpointFileSha256: sha256Hex(ckptBytes),
          checkpointFileByteLength: ckptBytes.byteLength,
        },
        overlapSummary: [...request.existingOverlapSummary],
        contentDigestSha256: sha256Hex(`collection-rev-${seq}`),
        segmentationLogicalDigestSha256: sha256Hex(`seg-logical-rev-${seq}`),
      }
      return { ok: true, result }
    },
  }

  return { adapter, callLog }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("MS-20 Core Draft Store & Annotation Operations", () => {
  it("opens 2 independent drafts from the same base, derives authorId strictly from auth context, handles conflicts/staleness/rejections without advancing head, and survives restart", async () => {
    const wsDir = makeTempDir("ms20-core-ws-")
    let store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms20-core",
    })
    store.createProject({ projectId: "proj-liver", name: "Liver Draft Test" })
    const { segRef, grid } = seedReferenceSegmentation(store, "proj-liver")

    const { adapter, callLog } = makeDeterministicStrokeAdapter()
    const buildRegistry = (activeStore: WorkspaceStore) => {
      const reg = new OperationRegistry({
        resolveStore: () => activeStore,
      })
      return registerDefaultCoreOperations(reg, {
        workerAdapter: {
          executeProbeCompute: async () => ({
            ok: false,
            error: { code: "WORKER_UNAVAILABLE", message: "unused", retryable: false },
          }),
          executeAnnotationApplyStroke: (req, opts) =>
            adapter.executeAnnotationApplyStroke(req, opts),
        },
      })
    }

    let registry = buildRegistry(store)
    const alice = makePrincipal({ actorId: "researcher-alice" })
    const bob = makePrincipal({ actorId: "researcher-bob" })
    const readOnly = makePrincipal({
      actorId: "viewer-readonly",
      permissions: [
        SERVICE_PERMISSIONS.WORKSPACE_READ,
        SERVICE_PERMISSIONS.ARTIFACT_READ,
      ],
    })

    // 1. Read-only caller is rejected on draft.create
    await expect(
      registry.execute({
        operationId: "draft.create",
        principal: readOnly,
        workspaceId: "ws-ms20-core",
        projectId: "proj-liver",
        idempotencyKey: "ro-draft-1",
        input: { base: segRef },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 2. Open Draft A (Alice) with spoofed authorId in body -> MUST use authenticated actorId!
    const createA = await registry.execute({
      operationId: "draft.create",
      principal: alice,
      workspaceId: "ws-ms20-core",
      projectId: "proj-liver",
      idempotencyKey: "create-draft-a",
      input: { base: segRef, authorId: "spoofed-attacker" },
    })
    expect(createA.kind).toBe("sync")
    const draftA = (createA.kind === "sync" ? createA.response.data : null) as {
      draft: { draftId: string; authorId: string; base: { id: string; revision: number }; baseApproved: null; head: { id: string; revision: number } }
    }
    expect(draftA.draft.authorId).toBe("researcher-alice")
    expect(draftA.draft.base).toEqual(segRef)
    expect(draftA.draft.baseApproved).toBeNull()
    expect(draftA.draft.head).toEqual(segRef)

    // 3. Open Draft B (Bob) from the EXACT same pinned base segRef
    const createB = await registry.execute({
      operationId: "draft.create",
      principal: bob,
      workspaceId: "ws-ms20-core",
      projectId: "proj-liver",
      idempotencyKey: "create-draft-b",
      input: { base: segRef },
    })
    const draftB = (createB.kind === "sync" ? createB.response.data : null) as {
      draft: { draftId: string; authorId: string; head: { id: string; revision: number } }
    }
    expect(draftB.draft.draftId).not.toBe(draftA.draft.draftId)
    expect(draftB.draft.authorId).toBe("researcher-bob")

    // 4. Apply Stroke 1 on Draft A (with clientPatch also supplied -> applied strictly once!)
    const strokeA1 = await registry.execute({
      operationId: "annotation.applyStroke",
      principal: alice,
      workspaceId: "ws-ms20-core",
      projectId: "proj-liver",
      idempotencyKey: "stroke-a-1",
      input: {
        draftId: draftA.draft.draftId,
        expectedHead: segRef,
        segmentId: "seg-2-tumor",
        operation: "paint",
        plane: "axial",
        sliceIndex: 4,
        pointsLPS: [[-88, -38, 16]], // voxel (12, 12, 4)
        radiusMm: 2.5,
        expectedGrid: grid,
        clientPatch: { segmentId: "seg-2-tumor", encoding: "rle-xor", changedVoxelCount: 13 },
      },
    })
    expect(strokeA1.kind).toBe("sync")
    const a1Data = (strokeA1.kind === "sync" ? strokeA1.response.data : null) as {
      head: { id: string; revision: number }
      addedVoxels: number
      authorId: string
      patch: { authoritativeAppliedOnce: boolean; clientPatchSuperseded: boolean }
    }
    expect(a1Data.head).toEqual({ id: "seg-ref-1", revision: 2 })
    expect(a1Data.addedVoxels).toBe(13)
    expect(a1Data.authorId).toBe("researcher-alice")
    expect(a1Data.patch.authoritativeAppliedOnce).toBe(true)
    expect(a1Data.patch.clientPatchSuperseded).toBe(true)
    expect(callLog).toHaveLength(1)

    // 5. Idempotent replay of Stroke A1 creates 0 duplicate revisions and does NOT re-call worker
    const strokeA1Replay = await registry.execute({
      operationId: "annotation.applyStroke",
      principal: alice,
      workspaceId: "ws-ms20-core",
      projectId: "proj-liver",
      idempotencyKey: "stroke-a-1",
      input: {
        draftId: draftA.draft.draftId,
        expectedHead: segRef,
        segmentId: "seg-2-tumor",
        operation: "paint",
        plane: "axial",
        sliceIndex: 4,
        pointsLPS: [[-88, -38, 16]],
        radiusMm: 2.5,
        expectedGrid: grid,
        clientPatch: { segmentId: "seg-2-tumor", encoding: "rle-xor", changedVoxelCount: 13 },
      },
    })
    expect(strokeA1Replay.kind === "sync" && strokeA1Replay.response.replayed).toBe(true)
    expect(callLog).toHaveLength(1)

    // 6. Stale head on Draft A (still passing seg@1) -> REVISION_CONFLICT!
    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: alice,
        workspaceId: "ws-ms20-core",
        projectId: "proj-liver",
        idempotencyKey: "stroke-a-stale",
        input: {
          draftId: draftA.draft.draftId,
          expectedHead: segRef,
          segmentId: "seg-2-tumor",
          operation: "paint",
          plane: "axial",
          sliceIndex: 4,
          pointsLPS: [[-86, -38, 16]],
          radiusMm: 2.0,
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: { expectedRevision: 1, currentHeadRevision: 2 },
    })

    // 7. Draft B STILL advances independently from seg@1 -> seg@3 (with parentRevision = 1)!
    const strokeB1 = await registry.execute({
      operationId: "annotation.applyStroke",
      principal: bob,
      workspaceId: "ws-ms20-core",
      projectId: "proj-liver",
      idempotencyKey: "stroke-b-1",
      input: {
        draftId: draftB.draft.draftId,
        expectedHead: segRef,
        segmentId: "seg-1-liver",
        operation: "paint",
        plane: "axial",
        sliceIndex: 5,
        pointsPixel: [[12, 12]],
        observation: {
          viewportRevision: 7,
          expectedViewportRevision: 7,
          plane: "axial",
          sliceIndex: 5,
          frameId: grid.spatial.frameId,
          originLPS: [-100, -50, 10 + 5 * 1.5],
          stepULPS: [1, 0, 0],
          stepVLPS: [0, 1, 0],
          widthPx: 32,
          heightPx: 32,
        },
        radiusMm: 2.0,
      },
    })
    const b1Data = (strokeB1.kind === "sync" ? strokeB1.response.data : null) as {
      head: { id: string; revision: number }
    }
    expect(b1Data.head).toEqual({ id: "seg-ref-1", revision: 3 })
    expect(store.getRevision({ id: "seg-ref-1", revision: 3 })?.parentRevision).toBe(1)

    // 8. STALE_OBSERVATION cases (stale viewportRevision AND stale slice originLPS) do NOT advance head
    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: bob,
        workspaceId: "ws-ms20-core",
        projectId: "proj-liver",
        idempotencyKey: "stroke-b-stale-vp",
        input: {
          draftId: draftB.draft.draftId,
          expectedHead: b1Data.head,
          segmentId: "seg-1-liver",
          operation: "paint",
          plane: "axial",
          sliceIndex: 5,
          pointsPixel: [[12, 12]],
          observation: {
            viewportRevision: 6,
            expectedViewportRevision: 7,
            plane: "axial",
            sliceIndex: 5,
            frameId: grid.spatial.frameId,
            originLPS: [-100, -50, 10 + 5 * 1.5],
            stepULPS: [1, 0, 0],
            stepVLPS: [0, 1, 0],
          },
          radiusMm: 2.0,
        },
      }),
    ).rejects.toMatchObject({ code: "STALE_OBSERVATION" })

    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: bob,
        workspaceId: "ws-ms20-core",
        projectId: "proj-liver",
        idempotencyKey: "stroke-b-stale-slice-origin",
        input: {
          draftId: draftB.draft.draftId,
          expectedHead: b1Data.head,
          segmentId: "seg-1-liver",
          operation: "paint",
          plane: "axial",
          sliceIndex: 5,
          pointsPixel: [[12, 12]],
          observation: {
            plane: "axial",
            sliceIndex: 5,
            frameId: grid.spatial.frameId,
            originLPS: [-100, -50, 10 + 4 * 1.5], // stale origin from slice 4!
            stepULPS: [1, 0, 0],
            stepVLPS: [0, 1, 0],
          },
          radiusMm: 2.0,
        },
      }),
    ).rejects.toMatchObject({
      code: "STALE_OBSERVATION",
      details: { reason: "STALE_SLICE_MAPPING" },
    })

    // 9. Unauthorized segment, wrong grid, out-of-ROI, and excessive radius ALL reject without advancing head
    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: alice,
        workspaceId: "ws-ms20-core",
        projectId: "proj-liver",
        idempotencyKey: "stroke-a-unauth-seg",
        input: {
          draftId: draftA.draft.draftId,
          expectedHead: a1Data.head,
          segmentId: "seg-1-liver",
          allowedSegmentIds: ["seg-2-tumor"],
          operation: "paint",
          plane: "axial",
          sliceIndex: 4,
          pointsLPS: [[-88, -38, 16]],
          radiusMm: 2.0,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: alice,
        workspaceId: "ws-ms20-core",
        projectId: "proj-liver",
        idempotencyKey: "stroke-a-wrong-grid",
        input: {
          draftId: draftA.draft.draftId,
          expectedHead: a1Data.head,
          segmentId: "seg-2-tumor",
          operation: "paint",
          plane: "axial",
          sliceIndex: 4,
          pointsLPS: [[-88, -38, 16]],
          radiusMm: 2.0,
          expectedFrameId: "wrong-frame-id",
        },
      }),
    ).rejects.toMatchObject({ code: "SPATIAL_MISMATCH" })

    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: alice,
        workspaceId: "ws-ms20-core",
        projectId: "proj-liver",
        idempotencyKey: "stroke-a-oob-roi",
        input: {
          draftId: draftA.draft.draftId,
          expectedHead: a1Data.head,
          segmentId: "seg-2-tumor",
          operation: "paint",
          plane: "axial",
          sliceIndex: 4,
          pointsLPS: [[-88, -38, 16]],
          radiusMm: 4.0,
          roiIjk: [11, 14, 11, 14, 3, 6],
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: alice,
        workspaceId: "ws-ms20-core",
        projectId: "proj-liver",
        idempotencyKey: "stroke-a-huge-radius",
        input: {
          draftId: draftA.draft.draftId,
          expectedHead: a1Data.head,
          segmentId: "seg-2-tumor",
          operation: "paint",
          plane: "axial",
          sliceIndex: 4,
          pointsLPS: [[-88, -38, 16]],
          radiusMm: 250.0,
        },
      }),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" })

    // Verify heads did NOT advance after any rejected stroke
    expect(store.getDraft(draftA.draft.draftId)?.head).toEqual({ id: "seg-ref-1", revision: 2 })
    expect(store.getDraft(draftB.draft.draftId)?.head).toEqual({ id: "seg-ref-1", revision: 3 })
    expect(store.getApprovedHead("seg-ref-1")).toBeNull()

    // 10. No-op stroke on Draft A (erasing empty seg-1-liver) records receipt without advancing head
    const noopRes = await registry.execute({
      operationId: "annotation.applyStroke",
      principal: alice,
      workspaceId: "ws-ms20-core",
      projectId: "proj-liver",
      idempotencyKey: "stroke-a-noop",
      input: {
        draftId: draftA.draft.draftId,
        expectedHead: a1Data.head,
        segmentId: "seg-1-liver",
        operation: "erase",
        plane: "axial",
        sliceIndex: 4,
        pointsLPS: [[-88, -38, 16]],
        radiusMm: 2.0,
      },
    })
    const noopData = (noopRes.kind === "sync" ? noopRes.response.data : null) as {
      changed: boolean
      noChange: boolean
      addedVoxels: number
      removedVoxels: number
      head: { id: string; revision: number }
    }
    expect(noopData.changed).toBe(false)
    expect(noopData.noChange).toBe(true)
    expect(noopData.addedVoxels).toBe(0)
    expect(noopData.removedVoxels).toBe(0)
    expect(noopData.head).toEqual({ id: "seg-ref-1", revision: 2 })

    // 11. Restart WorkspaceStore & verify durability, read-only inspect, and verifyWorkspace()
    store.close()
    store = WorkspaceStore.open({ workspaceDir: wsDir, workspaceId: "ws-ms20-core" })
    registry = buildRegistry(store)

    const verifyReport = store.verifyWorkspace()
    expect(verifyReport.ok).toBe(true)
    expect(verifyReport.missingAssetCount).toBe(0)
    expect(verifyReport.corruptAssetCount).toBe(0)

    const inspectA = await registry.execute({
      operationId: "draft.inspect",
      principal: readOnly,
      workspaceId: "ws-ms20-core",
      projectId: "proj-liver",
      input: { draftId: draftA.draft.draftId },
    })
    const inspectAData = (inspectA.kind === "sync" ? inspectA.response.data : null) as {
      draft: { head: { revision: number }; base: { revision: number }; authorId: string }
      approvedHead: null
      edits: Array<{ addedVoxels: number }>
      receipts: Array<{ operationName: string }>
      totals: { editCount: number; addedVoxels: number; removedVoxels: number }
    }
    expect(inspectAData.draft.head.revision).toBe(2)
    expect(inspectAData.draft.base.revision).toBe(1)
    expect(inspectAData.draft.authorId).toBe("researcher-alice")
    expect(inspectAData.approvedHead).toBeNull()
    expect(inspectAData.edits).toHaveLength(1)
    expect(inspectAData.totals).toEqual({
      editCount: 1,
      addedVoxels: 13,
      removedVoxels: 0,
      netDeltaVoxels: 13,
    })
    // create + strokeA1 + noop = 3 persisted receipts!
    expect(inspectAData.receipts).toHaveLength(3)

    const listAll = await registry.execute({
      operationId: "draft.list",
      principal: readOnly,
      workspaceId: "ws-ms20-core",
      projectId: "proj-liver",
      input: { artifactId: "seg-ref-1" },
    })
    const listData = (listAll.kind === "sync" ? listAll.response.data : null) as {
      totalCount: number
      items: Array<{ draftId: string }>
    }
    expect(listData.totalCount).toBe(2)
    expect(listData.items.map((d) => d.draftId).sort()).toEqual(
      [draftA.draft.draftId, draftB.draft.draftId].sort(),
    )

    store.close()
  })

  it("enforces IDEMPOTENCY_CONFLICT, unit=mm, required observation for pointsPixel, principal.allowedSegments, and cross-project isolation", async () => {
    const wsDir = makeTempDir("ms20-core-guard-ws-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms20-core",
    })
    store.createProject({ projectId: "proj-liver", name: "Liver" })
    store.createProject({ projectId: "proj-other", name: "Other" })
    const { segRef } = seedReferenceSegmentation(store, "proj-liver")

    const { adapter } = makeDeterministicStrokeAdapter()
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      {
        workerAdapter: {
          executeProbeCompute: async () => ({
            ok: false,
            error: { code: "WORKER_UNAVAILABLE", message: "unused", retryable: false },
          }),
          executeAnnotationApplyStroke: (req, opts) =>
            adapter.executeAnnotationApplyStroke(req, opts),
        },
      },
    )

    const writer = makePrincipal({
      actorId: "writer-1",
      allowedProjects: ["ws-ms20-core:proj-liver", "ws-ms20-core:proj-other"],
    })
    const tumorOnlyPrincipal = makePrincipal({
      actorId: "agent-scoped",
      allowedSegments: ["seg-2-tumor"],
    })

    const created = await registry.execute({
      operationId: "draft.create",
      principal: writer,
      workspaceId: "ws-ms20-core",
      projectId: "proj-liver",
      idempotencyKey: "guard-create-1",
      input: { base: segRef },
    })
    const draftId = (
      (created.kind === "sync" ? created.response.data : null) as {
        draft: { draftId: string }
      }
    ).draft.draftId

    // unit != "mm" rejected
    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: writer,
        workspaceId: "ws-ms20-core",
        projectId: "proj-liver",
        idempotencyKey: "guard-px-unit",
        input: {
          draftId,
          expectedHead: segRef,
          segmentId: "seg-2-tumor",
          operation: "paint",
          plane: "axial",
          sliceIndex: 4,
          pointsLPS: [[-88, -38, 16]],
          radiusMm: 2.0,
          unit: "px",
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })

    // pointsPixel without observation rejected
    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: writer,
        workspaceId: "ws-ms20-core",
        projectId: "proj-liver",
        idempotencyKey: "guard-px-no-obs",
        input: {
          draftId,
          expectedHead: segRef,
          segmentId: "seg-2-tumor",
          operation: "paint",
          plane: "axial",
          sliceIndex: 4,
          pointsPixel: [[12, 12]],
          radiusMm: 2.0,
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })

    // principal.allowedSegments restriction
    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: tumorOnlyPrincipal,
        workspaceId: "ws-ms20-core",
        projectId: "proj-liver",
        idempotencyKey: "guard-seg-scope",
        input: {
          draftId,
          expectedHead: segRef,
          segmentId: "seg-1-liver",
          operation: "paint",
          plane: "axial",
          sliceIndex: 4,
          pointsLPS: [[-88, -38, 16]],
          radiusMm: 2.0,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Cross-project inspect rejected
    await expect(
      registry.execute({
        operationId: "draft.inspect",
        principal: writer,
        workspaceId: "ws-ms20-core",
        projectId: "proj-other",
        input: { draftId },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Apply stroke with key "dup-key", then reuse key with modified radius -> IDEMPOTENCY_CONFLICT
    await registry.execute({
      operationId: "annotation.applyStroke",
      principal: writer,
      workspaceId: "ws-ms20-core",
      projectId: "proj-liver",
      idempotencyKey: "dup-key",
      input: {
        draftId,
        expectedHead: segRef,
        segmentId: "seg-2-tumor",
        operation: "paint",
        plane: "axial",
        sliceIndex: 4,
        pointsLPS: [[-88, -38, 16]],
        radiusMm: 2.0,
      },
    })

    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: writer,
        workspaceId: "ws-ms20-core",
        projectId: "proj-liver",
        idempotencyKey: "dup-key",
        input: {
          draftId,
          expectedHead: segRef,
          segmentId: "seg-2-tumor",
          operation: "paint",
          plane: "axial",
          sliceIndex: 4,
          pointsLPS: [[-88, -38, 16]],
          radiusMm: 3.5, // different input!
        },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })

    expect(store.getDraft(draftId)?.head).toEqual({ id: "seg-ref-1", revision: 2 })
    store.close()
  })

  it("enforces D03 Step 1 assertAuthorized BEFORE idempotency replay/conflict and rejects collinear observation step vectors", async () => {
    const wsDir = makeTempDir("ms20-core-d03-step1-ws-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms20-core",
    })
    store.createProject({ projectId: "proj-liver", name: "Liver" })
    store.createProject({ projectId: "proj-other", name: "Other" })
    const { segRef, grid } = seedReferenceSegmentation(store, "proj-liver")

    // Also seed an independent segmentation in proj-other so proj-other can commit a receipt with a shared key
    const otherVol = store.putVolume({
      projectId: "proj-other",
      artifactId: "vol-other-1",
      name: "Other CT",
      actorId: "seed-importer",
      idempotencyKey: "seed-other-vol",
      grid,
      bytes: new Uint8Array(32 * 32 * 10),
    })
    const otherSeg = store.putArtifact({
      projectId: "proj-other",
      artifactId: "seg-other-1",
      kind: "segmentation",
      name: "Other SEG",
      actorId: "seed-importer",
      idempotencyKey: "seed-other-seg",
      operationName: "segmentation.import",
      bytes: Buffer.from("other-seg"),
      mediaType: "application/dicom",
      assetRole: "source-seg",
      sources: [{ id: otherVol.revision.id, revision: otherVol.revision.revision }],
      spatial: grid.spatial,
      payload: store.getRevision(segRef)!.payload,
    })

    const { adapter } = makeDeterministicStrokeAdapter()
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      {
        workerAdapter: {
          executeProbeCompute: async () => ({
            ok: false,
            error: { code: "WORKER_UNAVAILABLE", message: "unused", retryable: false },
          }),
          executeAnnotationApplyStroke: (req, opts) =>
            adapter.executeAnnotationApplyStroke(req, opts),
        },
      },
    )

    const writerAllSegs = makePrincipal({
      actorId: "actor-revokable",
      allowedProjects: ["ws-ms20-core:proj-liver", "ws-ms20-core:proj-other"],
      allowedSegments: ["seg-1-liver", "seg-2-tumor"],
    })
    const writerRevokedTumor = makePrincipal({
      actorId: "actor-revokable",
      allowedProjects: ["ws-ms20-core:proj-liver", "ws-ms20-core:proj-other"],
      allowedSegments: ["seg-1-liver"], // seg-2-tumor revoked!
    })

    // Open draft in proj-liver and commit stroke with key "k-stroke-1" while authorized for seg-2-tumor
    const draftLiverRes = await registry.execute({
      operationId: "draft.create",
      principal: writerAllSegs,
      workspaceId: "ws-ms20-core",
      projectId: "proj-liver",
      idempotencyKey: "k-draft-shared",
      input: { base: segRef },
    })
    const draftLiverId = (
      (draftLiverRes.kind === "sync" ? draftLiverRes.response.data : null) as {
        draft: { draftId: string }
      }
    ).draft.draftId

    const originalStrokeInput = {
      draftId: draftLiverId,
      expectedHead: segRef,
      segmentId: "seg-2-tumor",
      operation: "paint" as const,
      plane: "axial" as const,
      sliceIndex: 4,
      pointsLPS: [[-88, -38, 16]],
      radiusMm: 2.0,
    }
    const firstStroke = await registry.execute({
      operationId: "annotation.applyStroke",
      principal: writerAllSegs,
      workspaceId: "ws-ms20-core",
      projectId: "proj-liver",
      idempotencyKey: "k-stroke-1",
      input: originalStrokeInput,
    })
    expect(firstStroke.kind).toBe("sync")

    // Case 1: Revoked principal.allowedSegments replaying IDENTICAL idempotencyKey -> PERMISSION_DENIED (NOT 200 replayed!)
    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: writerRevokedTumor,
        workspaceId: "ws-ms20-core",
        projectId: "proj-liver",
        idempotencyKey: "k-stroke-1",
        input: originalStrokeInput,
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "SEGMENT_NOT_AUTHORIZED" },
    })

    // Case 2: Revoked principal.allowedSegments reusing idempotencyKey with MODIFIED input -> PERMISSION_DENIED (NOT IDEMPOTENCY_CONFLICT!)
    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: writerRevokedTumor,
        workspaceId: "ws-ms20-core",
        projectId: "proj-liver",
        idempotencyKey: "k-stroke-1",
        input: { ...originalStrokeInput, radiusMm: 4.0 },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "SEGMENT_NOT_AUTHORIZED" },
    })

    // Seed a valid draft & stroke receipt in proj-other under keys "k-other-draft" and "k-other-stroke"
    const draftOtherRes = await registry.execute({
      operationId: "draft.create",
      principal: writerAllSegs,
      workspaceId: "ws-ms20-core",
      projectId: "proj-other",
      idempotencyKey: "k-other-draft",
      input: { base: { id: otherSeg.revision.id, revision: otherSeg.revision.revision } },
    })
    const draftOtherId = (
      (draftOtherRes.kind === "sync" ? draftOtherRes.response.data : null) as {
        draft: { draftId: string }
      }
    ).draft.draftId

    await registry.execute({
      operationId: "annotation.applyStroke",
      principal: writerAllSegs,
      workspaceId: "ws-ms20-core",
      projectId: "proj-other",
      idempotencyKey: "k-other-stroke",
      input: {
        draftId: draftOtherId,
        expectedHead: { id: otherSeg.revision.id, revision: otherSeg.revision.revision },
        segmentId: "seg-1-liver",
        operation: "paint",
        plane: "axial",
        sliceIndex: 4,
        pointsLPS: [[-88, -38, 16]],
        radiusMm: 2.0,
      },
    })

    // Case 3: Cross-project draftId on annotation.applyStroke with reused idempotencyKey -> PERMISSION_DENIED (NOT IDEMPOTENCY_CONFLICT!)
    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: writerAllSegs,
        workspaceId: "ws-ms20-core",
        projectId: "proj-other",
        idempotencyKey: "k-other-stroke",
        input: {
          ...originalStrokeInput,
          draftId: draftLiverId, // belongs to proj-liver, called in proj-other!
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Case 4: Cross-project base on draft.create with reused idempotencyKey -> PERMISSION_DENIED (NOT IDEMPOTENCY_CONFLICT!)
    await expect(
      registry.execute({
        operationId: "draft.create",
        principal: writerAllSegs,
        workspaceId: "ws-ms20-core",
        projectId: "proj-other",
        idempotencyKey: "k-other-draft",
        input: { base: segRef }, // belongs to proj-liver, called in proj-other!
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Polish: Collinear stepULPS / stepVLPS rejected with STALE_OBSERVATION
    await expect(
      registry.execute({
        operationId: "annotation.applyStroke",
        principal: writerAllSegs,
        workspaceId: "ws-ms20-core",
        projectId: "proj-liver",
        idempotencyKey: "k-collinear-obs",
        input: {
          draftId: draftLiverId,
          expectedHead: { id: segRef.id, revision: 2 },
          segmentId: "seg-2-tumor",
          operation: "paint",
          plane: "axial",
          sliceIndex: 4,
          pointsPixel: [[12, 12]],
          observation: {
            plane: "axial",
            sliceIndex: 4,
            frameId: grid.spatial.frameId,
            originLPS: [-100, -50, 10 + 4 * 1.5],
            stepULPS: [1, 0, 0],
            stepVLPS: [2, 0, 0], // collinear with stepULPS!
          },
          radiusMm: 2.0,
        },
      }),
    ).rejects.toMatchObject({
      code: "STALE_OBSERVATION",
      details: { reason: "STALE_SLICE_ORIENTATION" },
    })

    store.close()
  })
})
