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
  VectorContourAnnotationPayloadSchema,
  type WorkerAnnotationApplyContourData,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  OperationRegistry,
  type SegmentOpsApplyContourWorkerRequest,
  type SegmentOpsApplyPatchWorkerRequest,
  type SegmentOpsWorkerAdapter,
  WorkspaceStore,
  registerDefaultCoreOperations,
  sha256CanonicalJson,
} from "../src/index.js"

const tempDirs: string[] = []
const openStores: WorkspaceStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex")
}

function makePrincipal(
  overrides?: Partial<AuthPrincipal> & { allowedSegments?: string[] },
): AuthPrincipal {
  return {
    schemaVersion: SCHEMA_VERSION,
    actorId: "researcher-ms22",
    principalKind: "cli",
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      SERVICE_PERMISSIONS.ASSET_READ,
    ],
    allowedWorkspaces: ["ws-ms22-core"],
    allowedProjects: ["ws-ms22-core:proj-liver"],
    ...overrides,
  } as AuthPrincipal
}

function makeGrid(
  frameId = "dicom-for:1.2.826.0.1.3680043.22",
  dims: [number, number, number] = [32, 32, 8],
): RegularGrid {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId,
      dicomFrameOfReferenceUID: "1.2.826.0.1.3680043.22",
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: dims,
    voxelToWorld: [
      1, 0, 0, -100,
      0, 1, 0, -50,
      0, 0, 2, 10,
      0, 0, 0, 1,
    ],
    voxelConvention: "zero-based-voxel-center",
    storageOrder: "x-fastest",
    dtype: "uint8",
  }
}

function seedMultiSegmentReference(
  store: WorkspaceStore,
  projectId: string,
): {
  volumeRef: { id: string; revision: number }
  segRef: { id: string; revision: number }
  grid: RegularGrid
} {
  const grid = makeGrid()
  const volBytes = new Uint8Array(32 * 32 * 8)
  const volRes = store.putVolume({
    projectId,
    artifactId: "vol-ref-1",
    name: "Reference CT",
    actorId: "seed-importer",
    idempotencyKey: "seed-vol-1",
    grid,
    bytes: volBytes,
  })

  const rawSegBytes = Buffer.from("synthetic-raw-dicom-seg-ms22")
  const rawSegSha = sha256Hex(rawSegBytes)
  const emptySliceDigest = sha256Hex("empty-slice\x0032x32")
  const sliceDigests = Array.from({ length: 8 }, () => emptySliceDigest)
  const emptyLogical = sha256Hex(
    JSON.stringify({ dimensionsXYZ: [32, 32, 8], sliceDigests, version: 1 }),
  )

  const makeSegRecord = (
    segmentId: string,
    segmentNumber: number,
    label: string,
  ) => ({
    segmentId,
    segmentNumber,
    label,
    voxelCount: 0,
    volumeMm3: 0,
    volumeMl: 0,
    bboxIjk: null,
    nonEmptySlices: [],
    nonEmptySliceCount: 0,
    referencedFrameCount: 0,
    zeroFilledSliceCount: 8,
    sliceDigestsSha256: sliceDigests,
    logicalMaskSha256: emptyLogical,
    objectDigestSha256: sha256Hex(`obj-${segmentId}-v1`),
    checkpointAssetId: null,
    checkpointAsset: null,
    checkpointIndex: {
      schemaVersion: SCHEMA_VERSION,
      encodingVersion: 1 as const,
      codec: "zstd" as const,
      compressionLevel: 1,
      chunkDepthZ: 8,
      segmentNumber,
      segmentLabel: label,
      referenceGrid: grid,
      empty: true,
      bboxXYZ: null,
      localDimsXYZ: [0, 0, 0] as [number, number, number],
      rowStrideBytes: 0,
      voxelCount: 0,
      logicalMaskSha256: emptyLogical,
      payloadByteLength: 0,
      indexByteLength: 0,
      chunks: [],
    },
    sourceFrameCount: 0,
    sourceSopReferences: [],
  })

  const segments = [
    makeSegRecord("seg-1-liver", 1, "Liver"),
    makeSegRecord("seg-2-zone-a", 2, "ZoneA"),
    makeSegRecord("seg-3-zone-b", 3, "ZoneB"),
  ]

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
      sopInstanceUid: "1.2.3.4.5.seg.ms22",
      seriesInstanceUid: "1.2.3.4.seg-series.ms22",
      studyInstanceUid: "1.2.3.study.ms22",
      frameOfReferenceUid: "1.2.826.0.1.3680043.22",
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
    segmentCount: segments.length,
    segments,
    overlapSummary: [],
    contentDigestSha256: sha256Hex("collection-v1"),
    segmentationLogicalDigestSha256: sha256Hex("seg-logical-v1"),
  })

  const segRev = store.putArtifact({
    projectId,
    artifactId: "seg-ref-1",
    kind: "segmentation",
    name: "Reference Segmentation",
    actorId: "seed-importer",
    idempotencyKey: "seed-seg-1",
    operationName: "segmentation.import",
    bytes: rawSegBytes,
    mediaType: "application/dicom",
    assetRole: "raw-dicom-seg",
    sources: [{ id: volRes.revision.id, revision: volRes.revision.revision }],
    spatial: grid.spatial,
    payload: segPayload as Record<string, unknown>,
  })

  return {
    volumeRef: { id: volRes.revision.id, revision: volRes.revision.revision },
    segRef: { id: segRev.revision.id, revision: segRev.revision.revision },
    grid,
  }
}

function makeFakeWorker(): {
  adapter: SegmentOpsWorkerAdapter
  contourCalls: SegmentOpsApplyContourWorkerRequest[]
  patchCalls: SegmentOpsApplyPatchWorkerRequest[]
} {
  const contourCalls: SegmentOpsApplyContourWorkerRequest[] = []
  const patchCalls: SegmentOpsApplyPatchWorkerRequest[] = []

  const buildSegUpdate = (
    reqOutDir: string,
    seg: {
      segmentId: string
      segmentNumber: number
      label: string
      voxelCount: number
      sliceDigestsSha256: string[]
      logicalMaskSha256: string
      objectDigestSha256: string
      checkpointIndex: WorkerAnnotationApplyContourData["segmentUpdates"][number]["updatedSegment"]["checkpointIndex"]
    },
    grid: RegularGrid,
    role: "primary" | "mutex-linked" | "patch-target" | "inverse-target",
    operation: string,
    added: number,
    removed: number,
    seedTag: string,
  ) => {
    const patchBytes = Buffer.from(`MXP1\x01${seedTag}-${seg.segmentId}`)
    const patchName = `patch_${seg.segmentNumber}.xor.bin`
    writeFileSync(resolve(reqOutDir, patchName), patchBytes)

    const ckptBytes = Buffer.from(`D05-CKPT-${seedTag}-${seg.segmentId}`)
    const ckptName = `ckpt_${seg.segmentNumber}.d05.bin`
    writeFileSync(resolve(reqOutDir, ckptName), ckptBytes)

    const afterSlices = [...seg.sliceDigestsSha256]
    afterSlices[3] = sha256Hex(`slice-3-${seedTag}-${seg.segmentId}`)
    const afterLogical = sha256Hex(`logical-${seedTag}-${seg.segmentId}`)
    const afterObj = sha256Hex(`obj-${seedTag}-${seg.segmentId}`)
    const afterCount = Math.max(5, seg.voxelCount + added - removed)

    return {
      segmentId: seg.segmentId,
      segmentNumber: seg.segmentNumber,
      label: seg.label,
      role,
      operation,
      changed: true,
      addedVoxels: added,
      removedVoxels: removed,
      netDeltaVoxels: added - removed,
      voxelCountBefore: seg.voxelCount,
      voxelCountAfter: afterCount,
      volumeMm3After: afterCount * 2,
      volumeMlAfter: (afterCount * 2) / 1000,
      patchBboxIjk: [4, 16, 4, 16, 3, 4] as [
        number,
        number,
        number,
        number,
        number,
        number,
      ],
      beforeDigestSha256: seg.logicalMaskSha256,
      afterDigestSha256: afterLogical,
      beforeRegionDigestSha256: sha256Hex(`before-region-${seedTag}-${seg.segmentId}`),
      afterRegionDigestSha256: sha256Hex(`after-region-${seedTag}-${seg.segmentId}`),
      beforeObjectDigestSha256: seg.objectDigestSha256,
      afterObjectDigestSha256: afterObj,
      changedSlices: [3],
      recomputedSlices: [3],
      encoding: "rle-xor" as const,
      patchByteLength: patchBytes.byteLength,
      rleXorByteLength: patchBytes.byteLength,
      bitmapXorByteLength: patchBytes.byteLength + 4,
      stagedPatchFileName: patchName,
      patchFileSha256: sha256Hex(patchBytes),
      updatedSegment: {
        bboxIjk: [4, 16, 4, 16, 3, 4] as [
          number,
          number,
          number,
          number,
          number,
          number,
        ],
        nonEmptySlices: [3],
        nonEmptySliceCount: 1,
        sliceDigestsSha256: afterSlices,
        logicalMaskSha256: afterLogical,
        objectDigestSha256: afterObj,
        checkpointIndex: {
          ...seg.checkpointIndex,
          referenceGrid: grid,
          empty: false,
          voxelCount: afterCount,
          logicalMaskSha256: afterLogical,
          bboxXYZ: [4, 16, 4, 16, 3, 4] as [
            number,
            number,
            number,
            number,
            number,
            number,
          ],
          localDimsXYZ: [12, 12, 1] as [number, number, number],
          rowStrideBytes: 2,
          payloadByteLength: ckptBytes.byteLength,
          indexByteLength: 64,
          chunks: [
            {
              chunkIndex: 0,
              localZStart: 0,
              localZEnd: 1,
              globalZStart: 3,
              globalZEnd: 4,
              byteOffset: 0,
              compressedByteLength: ckptBytes.byteLength,
              uncompressedByteLength: 24,
              compressedSha256: sha256Hex(ckptBytes),
              uncompressedSha256: sha256Hex(`raw-${seedTag}-${seg.segmentId}`),
            },
          ],
        },
        stagedCheckpointFileName: ckptName,
        checkpointFileSha256: sha256Hex(ckptBytes),
        checkpointFileByteLength: ckptBytes.byteLength,
      },
    }
  }

  const adapter: SegmentOpsWorkerAdapter = {
    async executeAnnotationApplyContour(req) {
      contourCalls.push(req)
      const updates = [
        buildSegUpdate(
          req.outputDir,
          req.targetSegment,
          req.regularGrid,
          "primary",
          `contour-${req.contour.action}`,
          40,
          0,
          `c-${contourCalls.length}`,
        ),
        ...req.mutexSegments.map((m) =>
          buildSegUpdate(
            req.outputDir,
            m,
            req.regularGrid,
            "mutex-linked",
            "mutex-subtract",
            0,
            15,
            `c-${contourCalls.length}`,
          ),
        ),
      ]
      return {
        ok: true,
        result: {
          schemaVersion: SCHEMA_VERSION,
          status: "ok",
          changed: true,
          noChange: false,
          areaMm2: 100.0,
          perimeterMm: 40.0,
          affectedSegmentIds: updates.map((u) => u.segmentId),
          segmentUpdates: updates,
          recomputedSlices: [3],
          overlapSummary: [],
          contentDigestSha256: sha256Hex(`content-c-${contourCalls.length}`),
          segmentationLogicalDigestSha256: sha256Hex(
            `seglog-c-${contourCalls.length}`,
          ),
        },
      }
    },
    async executeSegmentationApplyPatch(req) {
      patchCalls.push(req)
      const updates = req.targetSegments.map((seg) =>
        buildSegUpdate(
          req.outputDir,
          seg,
          req.regularGrid,
          req.patchRequest.isInverse ? "inverse-target" : "patch-target",
          req.patchRequest.isInverse ? "inverse-patch" : "apply-patch",
          req.patchRequest.isInverse ? 15 : 10,
          req.patchRequest.isInverse ? 40 : 0,
          `p-${patchCalls.length}`,
        ),
      )
      return {
        ok: true,
        result: {
          schemaVersion: SCHEMA_VERSION,
          status: "ok",
          changed: true,
          noChange: false,
          affectedSegmentIds: updates.map((u) => u.segmentId),
          segmentUpdates: updates,
          recomputedSlices: [3],
          overlapSummary: [],
          contentDigestSha256: sha256Hex(`content-p-${patchCalls.length}`),
          segmentationLogicalDigestSha256: sha256Hex(
            `seglog-p-${patchCalls.length}`,
          ),
        },
      }
    },
  }

  return { adapter, contourCalls, patchCalls }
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
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("MS-22 Core Segment Ops Store & D03 Auth-First", () => {
  it("enforces D03 assertAuthorized BEFORE idempotency replay across applyContour, applyPatch, and updateSegmentSemantics", async () => {
    const wsDir = makeTempDir("ms22-core-auth-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms22-core",
    })
    openStores.push(store)
    store.createProject({ projectId: "proj-liver", name: "Liver" })
    store.createProject({ projectId: "proj-other", name: "Other" })
    const { segRef } = seedMultiSegmentReference(store, "proj-liver")

    const { adapter, contourCalls } = makeFakeWorker()
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      {
        workerAdapter: {
          executeProbeCompute: async () => ({
            ok: false,
            error: { code: "UNSUPPORTED_OPERATION", message: "unused", retryable: false },
          }),
          ...adapter,
        },
      },
    )

    const writerFull = makePrincipal({
      allowedSegments: ["seg-1-liver", "seg-2-zone-a", "seg-3-zone-b"],
    })
    const writerOnlyA = makePrincipal({
      allowedSegments: ["seg-2-zone-a"],
    })
    const writerOtherProj = makePrincipal({
      allowedProjects: ["ws-ms22-core:proj-other"],
    })

    const created = await registry.execute({
      operationId: "draft.create",
      principal: writerFull,
      workspaceId: "ws-ms22-core",
      projectId: "proj-liver",
      idempotencyKey: "draft-1",
      input: { base: segRef, draftId: "draft-auth-1" },
    })
    expect(created.kind).toBe("sync")

    const validPolygon = [
      [-90, -40, 16],
      [-80, -40, 16],
      [-80, -30, 16],
      [-90, -30, 16],
    ]

    // 1. Unauthorized mutex neighbor rejected BEFORE worker call or head advance, with per-object diagnostic
    await expect(
      registry.execute({
        operationId: "annotation.applyContour",
        principal: writerOnlyA,
        workspaceId: "ws-ms22-core",
        projectId: "proj-liver",
        idempotencyKey: "contour-unauth-mutex",
        input: {
          draftId: "draft-auth-1",
          expectedHead: segRef,
          segmentId: "seg-2-zone-a",
          action: "fill",
          plane: "axial",
          sliceIndex: 3,
          polygonLPS: validPolygon,
          normalLPS: [0, 0, 1],
          partitionPolicy: {
            mode: "mutually-exclusive",
            mutexSegmentIds: ["seg-3-zone-b"],
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: {
        reason: "UNAUTHORIZED_NEIGHBOR_SEGMENT",
        failedObjects: [
          expect.objectContaining({
            segmentId: "seg-3-zone-b",
            reason: "UNAUTHORIZED_NEIGHBOR_SEGMENT",
          }),
        ],
      },
    })
    expect(contourCalls.length).toBe(0)
    expect(store.getDraft("draft-auth-1")?.head.revision).toBe(1)

    // 2. Authorized mutex contour succeeds atomically with linked vector annotation artifact!
    const contourRes = await registry.execute({
      operationId: "annotation.applyContour",
      principal: writerFull,
      workspaceId: "ws-ms22-core",
      projectId: "proj-liver",
      idempotencyKey: "contour-mutex-1",
      input: {
        draftId: "draft-auth-1",
        expectedHead: segRef,
        segmentId: "seg-2-zone-a",
        action: "fill",
        plane: "axial",
        sliceIndex: 3,
        polygonLPS: validPolygon,
        normalLPS: [0, 0, 1],
        partitionPolicy: {
          mode: "mutually-exclusive",
          mutexSegmentIds: ["seg-3-zone-b"],
        },
      },
    })
    expect(contourRes.kind).toBe("sync")
    const contourData = (
      contourRes as { response: { data: Record<string, unknown> } }
    ).response.data as {
      head: { id: string; revision: number }
      vectorAnnotationRef: { id: string; revision: number }
      affectedSegmentIds: string[]
      sources: Array<{ id: string; revision: number }>
    }
    expect(contourData.head.revision).toBe(2)
    expect(contourData.affectedSegmentIds).toEqual(["seg-2-zone-a", "seg-3-zone-b"])
    expect(contourData.vectorAnnotationRef).not.toBeNull()
    expect(contourData.sources).toContainEqual(contourData.vectorAnnotationRef)

    // Verify vector annotation artifact is readable & linked in source_edges
    const annRev = store.getRevision(contourData.vectorAnnotationRef)
    expect(annRev).not.toBeNull()
    expect(annRev?.kind).toBe("annotation")
    const parsedAnn = VectorContourAnnotationPayloadSchema.parse(annRev?.payload)
    expect(parsedAnn.polygonLPS).toEqual(validPolygon)
    expect(parsedAnn.resultingSegmentation).toEqual(contourData.head)

    // 3. D03 Step 1: Same idempotencyKey re-submitted by revoked principal (lacks seg-3-zone-b) MUST fail PERMISSION_DENIED, NOT replay!
    await expect(
      registry.execute({
        operationId: "annotation.applyContour",
        principal: writerOnlyA,
        workspaceId: "ws-ms22-core",
        projectId: "proj-liver",
        idempotencyKey: "contour-mutex-1",
        input: {
          draftId: "draft-auth-1",
          expectedHead: segRef,
          segmentId: "seg-2-zone-a",
          action: "fill",
          plane: "axial",
          sliceIndex: 3,
          polygonLPS: validPolygon,
          normalLPS: [0, 0, 1],
          partitionPolicy: {
            mode: "mutually-exclusive",
            mutexSegmentIds: ["seg-3-zone-b"],
          },
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 4. Cross-project draftId rejected in assertAuthorized BEFORE idempotency
    await expect(
      registry.execute({
        operationId: "segmentation.updateSegmentSemantics",
        principal: writerOtherProj,
        workspaceId: "ws-ms22-core",
        projectId: "proj-other",
        idempotencyKey: "sem-cross-proj",
        input: {
          draftId: "draft-auth-1",
          expectedHead: contourData.head,
          segmentId: "seg-2-zone-a",
          label: "Hijacked",
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 5. inverseOfPatchRevision rejected in assertAuthorized when principal lacks one of the segments in revision 2!
    await expect(
      registry.execute({
        operationId: "segmentation.applyPatch",
        principal: writerOnlyA,
        workspaceId: "ws-ms22-core",
        projectId: "proj-liver",
        idempotencyKey: "inv-unauth",
        input: {
          draftId: "draft-auth-1",
          expectedHead: contourData.head,
          inverseOfPatchRevision: 2,
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: {
        failedObjects: [expect.objectContaining({ segmentId: "seg-3-zone-b" })],
      },
    })

    // 6. Authorized inverseOfPatchRevision succeeds atomically in ONE revision!
    const invRes = await registry.execute({
      operationId: "segmentation.applyPatch",
      principal: writerFull,
      workspaceId: "ws-ms22-core",
      projectId: "proj-liver",
      idempotencyKey: "inv-auth-1",
      input: {
        draftId: "draft-auth-1",
        expectedHead: contourData.head,
        inverseOfPatchRevision: 2,
      },
    })
    expect(invRes.kind).toBe("sync")
    const invData = (
      invRes as { response: { data: Record<string, unknown> } }
    ).response.data as {
      head: { id: string; revision: number }
      affectedSegmentIds: string[]
      inverseOfPatchRevision: number
    }
    expect(invData.head.revision).toBe(3)
    expect(invData.inverseOfPatchRevision).toBe(2)
    expect(invData.affectedSegmentIds).toEqual(["seg-2-zone-a", "seg-3-zone-b"])

    expect(store.verifyWorkspace().ok).toBe(true)
    store.close()
  })

  it("preserves exact RegularGrid and mask digests when changing segment semantics, partitionGroup, display layer, and intensity source", async () => {
    const wsDir = makeTempDir("ms22-core-sem-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms22-core",
    })
    openStores.push(store)
    store.createProject({ projectId: "proj-liver", name: "Liver" })
    const { segRef, grid } = seedMultiSegmentReference(store, "proj-liver")

    // Add a second volume with a DIFFERENT grid to serve as an alternate display intensity source
    const altGrid = makeGrid("dicom-for:alt-portal-phase", [16, 16, 4])
    const altVol = store.putVolume({
      projectId: "proj-liver",
      artifactId: "vol-alt-intensity",
      name: "Alternate Portal Phase CT",
      actorId: "seed-importer",
      idempotencyKey: "seed-vol-alt",
      grid: altGrid,
      bytes: new Uint8Array(16 * 16 * 4),
    })

    const { adapter } = makeFakeWorker()
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      {
        workerAdapter: {
          executeProbeCompute: async () => ({
            ok: false,
            error: { code: "UNSUPPORTED_OPERATION", message: "unused", retryable: false },
          }),
          ...adapter,
        },
      },
    )

    const writer = makePrincipal()
    await registry.execute({
      operationId: "draft.create",
      principal: writer,
      workspaceId: "ws-ms22-core",
      projectId: "proj-liver",
      idempotencyKey: "draft-sem-1",
      input: { base: segRef, draftId: "draft-sem-1" },
    })

    const baselineSeg = store.getRevision(segRef)!
    const baselineSegRecord = (
      baselineSeg.payload as { segments: Array<Record<string, unknown>> }
    ).segments[1]
    const baselineGridDigest = sha256CanonicalJson(grid)

    const semRes = await registry.execute({
      operationId: "segmentation.updateSegmentSemantics",
      principal: writer,
      workspaceId: "ws-ms22-core",
      projectId: "proj-liver",
      idempotencyKey: "sem-upd-1",
      input: {
        draftId: "draft-sem-1",
        expectedHead: segRef,
        segmentId: "seg-2-zone-a",
        label: "Couinaud_S2",
        description: "Left lateral superior liver segment",
        codedEntry: {
          codeValue: "71133005",
          codingSchemeDesignator: "SCT",
          codeMeaning: "Couinaud hepatic segment II",
        },
        partitionGroup: "couinaud-subsegments",
        selected: true,
        intensitySourceRef: {
          id: altVol.revision.id,
          revision: altVol.revision.revision,
        },
        displayState: {
          hiddenSegmentIds: ["seg-1-liver"],
          windowWidth: 400,
          windowLevel: 40,
        },
      },
    })
    expect(semRes.kind).toBe("sync")
    const semData = (
      semRes as { response: { data: Record<string, unknown> } }
    ).response.data as {
      head: { id: string; revision: number }
      gridPreserved: boolean
      maskDigestsPreserved: boolean
      regularGrid: RegularGrid
      regularGridDigestSha256: string
      intensitySourceRef: { id: string; revision: number }
      segment: {
        label: string
        partitionGroup: string
        logicalMaskSha256: string
        objectDigestSha256: string
      }
    }

    expect(semData.head.revision).toBe(2)
    expect(semData.gridPreserved).toBe(true)
    expect(semData.maskDigestsPreserved).toBe(true)
    // Reference RegularGrid MUST remain identical to baseline, NEVER replaced by altVol's grid!
    expect(semData.regularGrid).toEqual(grid)
    expect(semData.regularGridDigestSha256).toBe(baselineGridDigest)
    expect(semData.intensitySourceRef).toEqual({
      id: altVol.revision.id,
      revision: altVol.revision.revision,
    })
    expect(semData.segment.label).toBe("Couinaud_S2")
    expect(semData.segment.partitionGroup).toBe("couinaud-subsegments")
    expect(semData.segment.logicalMaskSha256).toBe(
      baselineSegRecord.logicalMaskSha256,
    )
    expect(semData.segment.objectDigestSha256).not.toBe(
      baselineSegRecord.objectDigestSha256,
    )

    expect(store.verifyWorkspace().ok).toBe(true)
    store.close()
  })

  it("enforces D03 assertAuthorized BEFORE idempotency for partitionGroup mutex neighbors and cross-project intensitySourceRef (Blockers 1 & 2)", async () => {
    const wsDir = makeTempDir("ms22-core-b1b2-")
    const store = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-ms22-core",
    })
    openStores.push(store)
    store.createProject({ projectId: "proj-liver", name: "Liver" })
    store.createProject({ projectId: "proj-secret", name: "Secret" })
    const { segRef, grid } = seedMultiSegmentReference(store, "proj-liver")

    // Seed a volume inside proj-secret to test cross-project intensitySourceRef rejection
    const secretVol = store.putVolume({
      projectId: "proj-secret",
      artifactId: "vol-secret-1",
      name: "Secret CT",
      actorId: "seed-importer",
      idempotencyKey: "seed-secret-vol",
      grid,
      bytes: new Uint8Array(32 * 32 * 8),
    })
    const secretVolRef = {
      id: secretVol.revision.id,
      revision: secretVol.revision.revision,
    }

    const { adapter } = makeFakeWorker()
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      {
        workerAdapter: {
          executeProbeCompute: async () => ({
            ok: false,
            error: {
              code: "UNSUPPORTED_OPERATION",
              message: "unused",
              retryable: false,
            },
          }),
          ...adapter,
        },
      },
    )

    const writerFull = makePrincipal({
      allowedSegments: ["seg-1-liver", "seg-2-zone-a", "seg-3-zone-b"],
    })
    const writerOnlyA = makePrincipal({
      allowedSegments: ["seg-2-zone-a"],
    })

    await registry.execute({
      operationId: "draft.create",
      principal: writerFull,
      workspaceId: "ws-ms22-core",
      projectId: "proj-liver",
      idempotencyKey: "b1b2-draft",
      input: { base: segRef, draftId: "draft-b1b2" },
    })

    // Assign partitionGroup "couinaud-grp" to BOTH seg-2-zone-a and seg-3-zone-b
    const semA = await registry.execute({
      operationId: "segmentation.updateSegmentSemantics",
      principal: writerFull,
      workspaceId: "ws-ms22-core",
      projectId: "proj-liver",
      idempotencyKey: "b1b2-sem-a",
      input: {
        draftId: "draft-b1b2",
        expectedHead: segRef,
        segmentId: "seg-2-zone-a",
        partitionGroup: "couinaud-grp",
      },
    })
    const headAfterA = (
      semA as { response: { data: { head: { id: string; revision: number } } } }
    ).response.data.head

    const semB = await registry.execute({
      operationId: "segmentation.updateSegmentSemantics",
      principal: writerFull,
      workspaceId: "ws-ms22-core",
      projectId: "proj-liver",
      idempotencyKey: "b1b2-sem-b",
      input: {
        draftId: "draft-b1b2",
        expectedHead: headAfterA,
        segmentId: "seg-3-zone-b",
        partitionGroup: "couinaud-grp",
      },
    })
    const headAfterB = (
      semB as { response: { data: { head: { id: string; revision: number } } } }
    ).response.data.head

    const poly = [
      [-90, -40, 16],
      [-80, -40, 16],
      [-80, -30, 16],
      [-90, -30, 16],
    ]

    // 1a. Commit contour using partitionGroup (NO explicit mutexSegmentIds!)
    const contourInput = {
      draftId: "draft-b1b2",
      expectedHead: headAfterB,
      segmentId: "seg-2-zone-a",
      action: "fill",
      plane: "axial",
      sliceIndex: 3,
      polygonLPS: poly,
      normalLPS: [0, 0, 1],
      partitionPolicy: {
        mode: "mutually-exclusive",
        partitionGroup: "couinaud-grp",
      },
    }
    const cRes = await registry.execute({
      operationId: "annotation.applyContour",
      principal: writerFull,
      workspaceId: "ws-ms22-core",
      projectId: "proj-liver",
      idempotencyKey: "k-pg-contour",
      input: contourInput,
    })
    const headAfterC = (
      cRes as { response: { data: { head: { id: string; revision: number } } } }
    ).response.data.head

    // Blocker-1 Replay check on applyContour: revoked seg-3-zone-b principal reuses SAME key -> MUST fail PERMISSION_DENIED!
    await expect(
      registry.execute({
        operationId: "annotation.applyContour",
        principal: writerOnlyA,
        workspaceId: "ws-ms22-core",
        projectId: "proj-liver",
        idempotencyKey: "k-pg-contour",
        input: contourInput,
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: {
        reason: "UNAUTHORIZED_NEIGHBOR_SEGMENT",
        failedObjects: [expect.objectContaining({ segmentId: "seg-3-zone-b" })],
      },
    })

    // 1b. Commit applyPatch using partitionGroup (NO explicit mutexSegmentIds!)
    const patchInput = {
      draftId: "draft-b1b2",
      expectedHead: headAfterC,
      segmentId: "seg-2-zone-a",
      bboxIjk: [4, 16, 4, 16, 3, 4],
      expectedBeforeDigestSha256: "a".repeat(64),
      patchEncoding: "bitmap-xor",
      payloadBase64: Buffer.alloc(24).toString("base64"),
      partitionPolicy: {
        mode: "mutually-exclusive",
        partitionGroup: "couinaud-grp",
      },
    }
    await registry.execute({
      operationId: "segmentation.applyPatch",
      principal: writerFull,
      workspaceId: "ws-ms22-core",
      projectId: "proj-liver",
      idempotencyKey: "k-pg-patch",
      input: patchInput,
    })

    // Blocker-1 Replay check on applyPatch: revoked seg-3-zone-b principal reuses SAME key -> MUST fail PERMISSION_DENIED!
    await expect(
      registry.execute({
        operationId: "segmentation.applyPatch",
        principal: writerOnlyA,
        workspaceId: "ws-ms22-core",
        projectId: "proj-liver",
        idempotencyKey: "k-pg-patch",
        input: patchInput,
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: {
        reason: "UNAUTHORIZED_NEIGHBOR_SEGMENT",
        failedObjects: [expect.objectContaining({ segmentId: "seg-3-zone-b" })],
      },
    })

    // 2. Blocker-2: Cross-project intensitySourceRef rejected in assertAuthorized BEFORE idempotency lookup!
    // Even reusing an already-committed idempotencyKey ("b1b2-sem-a") MUST reject with PERMISSION_DENIED, not IDEMPOTENCY_CONFLICT!
    await expect(
      registry.execute({
        operationId: "segmentation.updateSegmentSemantics",
        principal: writerFull,
        workspaceId: "ws-ms22-core",
        projectId: "proj-liver",
        idempotencyKey: "b1b2-sem-a",
        input: {
          draftId: "draft-b1b2",
          expectedHead: headAfterC,
          segmentId: "seg-2-zone-a",
          intensitySourceRef: secretVolRef,
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "CROSS_PROJECT_INTENSITY_SOURCE" },
    })

    // Also reject cross-project displayState.intensitySourceRef on applyContour and applyPatch BEFORE idempotency!
    await expect(
      registry.execute({
        operationId: "annotation.applyContour",
        principal: writerFull,
        workspaceId: "ws-ms22-core",
        projectId: "proj-liver",
        idempotencyKey: "k-pg-contour",
        input: {
          ...contourInput,
          displayState: { intensitySourceRef: secretVolRef },
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "CROSS_PROJECT_INTENSITY_SOURCE" },
    })

    await expect(
      registry.execute({
        operationId: "segmentation.applyPatch",
        principal: writerFull,
        workspaceId: "ws-ms22-core",
        projectId: "proj-liver",
        idempotencyKey: "k-pg-patch",
        input: {
          ...patchInput,
          displayState: { intensitySourceRef: secretVolRef },
        },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "CROSS_PROJECT_INTENSITY_SOURCE" },
    })

    expect(store.verifyWorkspace().ok).toBe(true)
    store.close()
  })
})
