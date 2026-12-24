import { createHash } from "node:crypto"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type AuthPrincipal,
  PROJECT_PACKAGE_MANIFEST_PATH,
  ProjectExportOutputSchema,
  ProjectImportOutputSchema,
  ProjectInspectImportProvenanceOutputSchema,
  ProjectInspectOutputSchema,
  type RegularGrid,
  ReviewApproveOutputSchema,
  ReviewGetApprovedHeadOutputSchema,
  ReviewSubmitAsIsOutputSchema,
  RunReplayOutputSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SceneInspectOutputSchema,
  type SegmentationPayload,
  computeManifestDigestSha256,
  containsLocalFilesystemPath,
  scanPaxTarStream,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  CURRENT_STORE_SCHEMA_VERSION,
  CoreStoreError,
  OperationRegistry,
  PaxTarStreamWriter,
  type ProjectImportFaultHooks,
  WorkspaceStore,
  computeSegmentationContentHash,
  createFilePaxTarSink,
  createNodeSha256Hasher,
  registerDefaultCoreOperations,
} from "../src/index.js"

const tempDirs: string[] = []
const openStores: WorkspaceStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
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

const FULL_HUMAN_PERMISSIONS = [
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

function makeHumanPrincipal(
  workspaceId: string,
  actorId = "researcher-owner",
  overrides?: Partial<AuthPrincipal>,
): AuthPrincipal {
  return {
    schemaVersion: SCHEMA_VERSION,
    actorId,
    actorType: "human",
    principalKind: "cli",
    allowedWorkspaces: [workspaceId],
    allowedProjects: [`${workspaceId}:*`],
    permissions: FULL_HUMAN_PERMISSIONS,
    ...overrides,
  }
}

function makeSampleGrid(frameId = "frame-lps-ms55"): RegularGrid {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId,
      dicomFrameOfReferenceUID: "1.2.840.10008.99.55.1",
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

/**
 * Builds a realistic, internally self-consistent SegmentationPayload whose
 * per-slice digests, logicalMaskSha256, objectDigestSha256, contentDigestSha256,
 * bounding box, and volumeMm3 pass `review.validateCandidate` AND `review.submitAsIs`!
 */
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
  const slice0 = sha256Text(`slice-0-${params.sliceTag}`)
  const slice1 = sha256Text(`slice-1-${params.sliceTag}`)
  const sliceDigests = [slice0, slice1]

  // Compute exact Python-canonical digests via computeSegmentationContentHash!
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
        volumeMm3: Number((params.voxelCount * 2).toFixed(6)), // det(voxelToWorld) = 1*1*2 = 2 mm^3
        volumeMl: Number(((params.voxelCount * 2) / 1000).toFixed(6)),
        bboxIjk: [0, 2, 0, 2, 0, 2], // maxBoxVoxels = 8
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

async function seedAndExportWorkspaceA(params: {
  readonly wsDirA: string
  readonly workspaceIdA: string
  readonly projectIdA: string
  readonly exportId: string
  readonly projectName?: string
}) {
  const storeA = WorkspaceStore.open({
    workspaceDir: params.wsDirA,
    workspaceId: params.workspaceIdA,
  })
  openStores.push(storeA)

  const registryA = registerDefaultCoreOperations(
    new OperationRegistry({ resolveStore: () => storeA }),
  )
  const ownerA = makeHumanPrincipal(params.workspaceIdA, "dr-alice-source")
  const reviewerA = makeHumanPrincipal(params.workspaceIdA, "dr-reviewer-source")

  storeA.createProject({
    projectId: params.projectIdA,
    name: params.projectName ?? "HCC Liver Resection Study",
  })

  const grid = makeSampleGrid("frame-lps-ms55")

  // 1. Study + CT Volume
  const study = storeA.putArtifact({
    projectId: params.projectIdA,
    artifactId: "study-ct-a",
    kind: "study",
    name: "Arterial Phase CT Study",
    actorId: ownerA.actorId,
    idempotencyKey: "a-study-1",
    operationName: "study.import",
    bytes: Buffer.from("RAW-DICOM-SLICE-BYTES-A", "utf8"),
    mediaType: "application/dicom",
    assetRole: "raw-dicom-slice",
    spatial: grid.spatial,
    payload: {
      schemaVersion: SCHEMA_VERSION,
      kind: "study",
      studyInstanceUid: "1.2.840.113619.2.55.100",
      seriesInstanceUid: "1.2.840.113619.2.55.101",
      frameOfReferenceUid: grid.spatial.dicomFrameOfReferenceUID,
      modality: "CT",
      license: "CC-BY-4.0",
      sourceCollection: "HCC-TACE-Seg",
    },
  })

  const volBytes = new Uint8Array(4 * 4 * 2 * 2)
  volBytes.fill(7)
  const volume = storeA.putVolume({
    projectId: params.projectIdA,
    artifactId: "vol-ct-a",
    name: "CT Arterial Volume",
    actorId: ownerA.actorId,
    idempotencyKey: "a-vol-1",
    grid,
    bytes: volBytes,
    sources: [{ id: study.revision.id, revision: study.revision.revision }],
    metadata: { license: "CC-BY-4.0" },
  })
  const volRef = { id: volume.revision.id, revision: volume.revision.revision }

  // 2. Segmentation v1 -> v2 (approved in Workspace A!)
  const ckptV1Bytes = Buffer.from("ZSTD-MASK-CHECKPOINT-V1-BINARY-PAYLOAD", "utf8")
  const ckptV1Pre = storeA.putArtifact({
    projectId: params.projectIdA,
    artifactId: "seg-liver-a",
    kind: "segmentation",
    name: "Liver Segmentation",
    actorId: ownerA.actorId,
    idempotencyKey: "a-seg-v1",
    operationName: "segmentation.import",
    bytes: ckptV1Bytes,
    mediaType: "application/zstd",
    assetRole: "mask-checkpoint",
    spatial: grid.spatial,
    sources: [volRef],
    payload: { placeholder: true },
  })
  const segV1Payload = buildValidatedSegPayload({
    grid,
    targetVolume: volRef,
    checkpointAsset: ckptV1Pre.revision.assets[0],
    voxelCount: 6,
    sliceTag: "v1-initial",
  })

  // Revision 2 with full valid SegmentationPayload (source-approved revision!)
  const ckptV2Bytes = Buffer.from("ZSTD-MASK-CHECKPOINT-V2-APPROVED-PAYLOAD", "utf8")
  // Pre-register asset SHA via a temp revision or compute exact payload referencing v1's asset or fresh asset
  const segV2 = storeA.putArtifact({
    projectId: params.projectIdA,
    artifactId: "seg-liver-a",
    kind: "segmentation",
    name: "Liver Segmentation",
    actorId: ownerA.actorId,
    idempotencyKey: "a-seg-v2-seed",
    operationName: "annotation.applyStroke",
    bytes: ckptV2Bytes,
    mediaType: "application/zstd",
    assetRole: "mask-checkpoint",
    parentRevision: 1,
    spatial: grid.spatial,
    sources: [volRef, { id: "seg-liver-a", revision: 1 }],
    payload: buildValidatedSegPayload({
      grid,
      targetVolume: volRef,
      checkpointAsset: ckptV1Pre.revision.assets[0],
      voxelCount: 6,
      sliceTag: "v2-pre",
    }) as unknown as Record<string, unknown>,
  })

  // Revision 3 referencing segV2's exact checkpoint asset with exact validated digests!
  const segV3Payload = buildValidatedSegPayload({
    grid,
    targetVolume: volRef,
    checkpointAsset: segV2.revision.assets[0],
    voxelCount: 8,
    sliceTag: "v3-approved-r11-equiv",
  })
  const segV3 = storeA.putArtifact({
    projectId: params.projectIdA,
    artifactId: "seg-liver-a",
    kind: "segmentation",
    name: "Liver Segmentation",
    actorId: ownerA.actorId,
    idempotencyKey: "a-seg-v3-approved",
    operationName: "annotation.applyStroke",
    bytes: ckptV2Bytes,
    mediaType: "application/zstd",
    assetRole: "mask-checkpoint",
    parentRevision: 2,
    spatial: grid.spatial,
    sources: [volRef, { id: "seg-liver-a", revision: 2 }],
    payload: segV3Payload as unknown as Record<string, unknown>,
  })
  const segApprovedRef = { id: segV3.revision.id, revision: segV3.revision.revision }

  // Validate, submit, and human-approve segV3 in Workspace A!
  const valRes = await registryA.execute({
    operationId: "review.validateCandidate",
    principal: ownerA,
    workspaceId: params.workspaceIdA,
    projectId: params.projectIdA,
    input: { candidate: segApprovedRef },
  })
  expect(valRes.kind).toBe("sync")
  const valData = (valRes as { response: { data: { validationId: string; contentHash: string; passed: boolean } } }).response.data
  expect(valData.passed).toBe(true)

  const draftA = storeA.createDraft({
    projectId: params.projectIdA,
    base: segApprovedRef,
    actorId: ownerA.actorId,
    idempotencyKey: "a-draft-for-approve",
    inputHash: sha256Text("a-draft-for-approve"),
  })
  const submitA = await registryA.execute({
    operationId: "draft.submitReview",
    principal: ownerA,
    workspaceId: params.workspaceIdA,
    projectId: params.projectIdA,
    idempotencyKey: "a-submit-review-1",
    input: {
      draftId: draftA.draft.draftId,
      expectedCandidate: segApprovedRef,
      validationId: valData.validationId,
      note: "Source clinical-research candidate ready for approval",
    },
  })
  expect(submitA.kind).toBe("sync")
  const reviewIdA = (submitA as { response: { data: { reviewId: string } } }).response.data.reviewId

  const approveA = await registryA.execute({
    operationId: "review.approve",
    principal: reviewerA,
    workspaceId: params.workspaceIdA,
    projectId: params.projectIdA,
    idempotencyKey: "a-approve-review-1",
    input: {
      reviewId: reviewIdA,
      expectedCandidate: segApprovedRef,
      expectedBaseApproved: null,
      expectedContentHash: valData.contentHash,
      validationId: valData.validationId,
      reason: "Approved in Workspace A after boundary verification",
    },
  })
  expect(approveA.kind).toBe("sync")
  expect(storeA.getApprovedHead("seg-liver-a")).toEqual(segApprovedRef)

  // 3. Measurement derived from segApprovedRef
  const meas = storeA.putArtifact({
    projectId: params.projectIdA,
    artifactId: "meas-liver-a",
    kind: "measurement",
    name: "Liver Volume Measurement",
    actorId: ownerA.actorId,
    idempotencyKey: "a-meas-1",
    operationName: "spatial.volume",
    bytes: Buffer.from(JSON.stringify({ volumeMm3: 16.0 }), "utf8"),
    mediaType: "application/json",
    assetRole: "measurement-json",
    spatial: grid.spatial,
    sources: [segApprovedRef],
    payload: {
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementKind: "volume",
      sourceSegmentation: segApprovedRef,
      segments: [
        {
          segmentId: "seg-liver",
          segmentNumber: 1,
          label: "Liver",
          voxelCount: 8,
          volumeMm3: 16.0,
          volumeMl: 0.016,
          bboxIjk: [0, 2, 0, 2, 0, 2],
        },
      ],
    },
  })
  const measRef = { id: meas.revision.id, revision: meas.revision.revision }

  // 4. Entry Scene saved via scene.save
  const sceneRes = await registryA.execute({
    operationId: "scene.save",
    principal: ownerA,
    workspaceId: params.workspaceIdA,
    projectId: params.projectIdA,
    idempotencyKey: "a-scene-save-1",
    input: {
      artifactId: "scene-entry-a",
      name: "Liver Review Entry Scene",
      volumeRef: volRef,
      segmentationRef: segApprovedRef,
      measurementRefs: [measRef],
      viewport: {
        layout: "mpr",
        windowWidth: 350,
        windowLevel: 40,
        crosshairVoxel: [1, 1, 1],
        selectedSegmentId: "seg-liver",
        segmentAppearance: [
          { segmentId: "seg-liver", visible: true, opacity: 0.65 },
        ],
      },
    },
  })
  expect(sceneRes.kind).toBe("sync")
  const sceneRefA = storeA.getProjectEntrySceneRef(params.projectIdA)!

  // 5. Spatial Comment with LPS anchor + observation image asset + reply + active comment grant (must be stripped!)
  const obsPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
  const obsArtifact = storeA.putArtifact({
    projectId: params.projectIdA,
    artifactId: "obs-slice-a",
    kind: "annotation",
    name: "Observation Slice PNG",
    actorId: ownerA.actorId,
    idempotencyKey: "a-obs-1",
    operationName: "image.slice",
    bytes: obsPngBytes,
    mediaType: "image/png",
    assetRole: "observation-image",
    spatial: grid.spatial,
    sources: [volRef],
    payload: { schemaVersion: SCHEMA_VERSION, kind: "annotation", note: "slice z=1" },
  })

  const commentRes = await registryA.execute({
    operationId: "comment.create",
    principal: ownerA,
    workspaceId: params.workspaceIdA,
    projectId: params.projectIdA,
    idempotencyKey: "a-comment-1",
    input: {
      volume: volRef,
      target: segApprovedRef,
      segmentIds: ["seg-liver"],
      frameId: grid.spatial.frameId,
      anchor: {
        kind: "point",
        pointLPS: [-9.0, -19.0, 2.0],
      },
      observation: {
        observationId: "obs-a-001",
        imageAssetId: obsArtifact.revision.assets[0].assetId,
        plane: "axial",
        sliceIndex: 1,
        widthPx: 4,
        heightPx: 4,
        originLPS: [-10, -20, 2],
        stepULPS: [1, 0, 0],
        stepVLPS: [0, 1, 0],
        frameId: grid.spatial.frameId,
        windowWidth: 350,
        windowLevel: 40,
      },
      message: "Verify dome boundary near segment VIII",
    },
  })
  expect(commentRes.kind).toBe("sync")
  const commentIdA = (commentRes as { response: { data: { comment: { commentId: string } } } }).response.data.comment.commentId

  // Dispatch an active comment grant in A (must NOT be reactivated in B!)
  await registryA.execute({
    operationId: "comment.send",
    principal: ownerA,
    workspaceId: params.workspaceIdA,
    projectId: params.projectIdA,
    idempotencyKey: "a-comment-send-1",
    input: {
      commentId: commentIdA,
      intent: "ask",
      targetSessionId: "sess-host-a-live",
    },
  })

  // 6. Archived Research Run (with pinned observation evidence & static script metadata!)
  const runCreate = await registryA.execute({
    operationId: "run.create",
    principal: ownerA,
    workspaceId: params.workspaceIdA,
    projectId: params.projectIdA,
    idempotencyKey: "a-run-create-1",
    input: {
      runId: "run-liver-a",
      title: "Liver Volumetric QA Run",
      question: "Confirm approved liver volume and HU distribution",
      commentId: commentIdA,
      inputRevisions: [
        { role: "volume", artifact: volRef },
        { role: "segmentation", artifact: segApprovedRef, segmentIds: ["seg-liver"] },
      ],
    },
  })
  expect(runCreate.kind).toBe("sync")

  await registryA.execute({
    operationId: "run.recordStep",
    principal: ownerA,
    workspaceId: params.workspaceIdA,
    projectId: params.projectIdA,
    idempotencyKey: "a-run-step-1",
    input: {
      runId: "run-liver-a",
      stepId: "step-hu-stats",
      operationId: "spatial.volume",
      stepStatus: "succeeded",
      params: {
        scriptLanguage: "python",
        codeSnippet: "def calc_volume(mask): return int(mask.sum()) * 2.0",
        environmentSummary: "python-3.12.9-locked",
      },
      inputs: [segApprovedRef],
      outputs: [measRef],
      observationRef: {
        observationId: "obs-run-001",
        operationId: "image.slice",
        assetId: obsArtifact.revision.assets[0].assetId,
        sha256: obsArtifact.revision.assets[0].sha256,
        byteLength: obsArtifact.revision.assets[0].byteLength,
        mediaType: "image/png",
        inputRefs: [volRef],
        params: { plane: "axial", index: 1 },
        segmentIds: ["seg-liver"],
      },
    },
  })

  await registryA.execute({
    operationId: "run.complete",
    principal: ownerA,
    workspaceId: params.workspaceIdA,
    projectId: params.projectIdA,
    idempotencyKey: "a-run-complete-1",
    input: {
      runId: "run-liver-a",
      status: "completed",
      terminalReason: "Completed volumetric QA",
    },
  })

  const runArchive = await registryA.execute({
    operationId: "run.archive",
    principal: ownerA,
    workspaceId: params.workspaceIdA,
    projectId: params.projectIdA,
    idempotencyKey: "a-run-archive-1",
    input: {
      runId: "run-liver-a",
      reason: "Archive for offline project handoff",
    },
  })
  expect(runArchive.kind).toBe("sync")

  // 7. Export self-contained .msproj.tar bundle via MS-54 `project.export`
  const exportRes = await registryA.execute({
    operationId: "project.export",
    principal: ownerA,
    workspaceId: params.workspaceIdA,
    projectId: params.projectIdA,
    idempotencyKey: `export-${params.exportId}`,
    input: { exportId: params.exportId },
  })
  expect(exportRes.kind).toBe("job")
  await registryA.waitForAllJobs()
  const exportJob = storeA.getJob((exportRes as { job: { jobId: string } }).job.jobId)!
  expect(exportJob.status).toBe("succeeded")
  const exportOut = ProjectExportOutputSchema.parse(exportJob.result)
  const bundleDiskPath = storeA.getAssetDiskPath(
    exportOut.packageAsset.assetId,
  )!.diskPath
  const bundleBytes = new Uint8Array(readFileSync(bundleDiskPath))

  return {
    storeA,
    registryA,
    ownerA,
    volRef,
    segApprovedRef,
    segApprovedLogicalSha256: segV3Payload.segments[0].logicalMaskSha256,
    segApprovedContentHash: valData.contentHash,
    measRef,
    sceneRefA,
    commentIdA,
    exportOut,
    bundleDiskPath,
    bundleBytes,
    segV1Payload,
  }
}

async function rebuildTamperedTar(
  sourceBundleBytes: Uint8Array,
  mutate: (params: {
    manifest: Record<string, unknown>
    entries: Map<string, Uint8Array>
    recomputeDigest: boolean
  }) => { recomputeDigest?: boolean; skipPaths?: Set<string>; extraEntries?: Map<string, Uint8Array> } | void,
): Promise<Uint8Array> {
  const entries = new Map<string, Uint8Array>()
  const scan = await scanPaxTarStream([sourceBundleBytes], {
    createSha256: createNodeSha256Hasher,
    retainEntries: true,
    captureContentPaths: new Set([PROJECT_PACKAGE_MANIFEST_PATH]),
  })
  // Re-scan capturing ALL entry bytes
  const allPaths = new Set(scan.entries.map((e) => e.path))
  const fullScan = await scanPaxTarStream([sourceBundleBytes], {
    createSha256: createNodeSha256Hasher,
    retainEntries: true,
    captureContentPaths: allPaths,
  })
  for (const e of fullScan.entries) {
    if (e.contentBytes) {
      entries.set(e.path, new Uint8Array(e.contentBytes))
    }
  }
  const manifest = JSON.parse(
    Buffer.from(entries.get(PROJECT_PACKAGE_MANIFEST_PATH)!).toString("utf8"),
  ) as Record<string, unknown>

  const hookRes = mutate({ manifest, entries, recomputeDigest: false }) ?? {}
  if (hookRes.recomputeDigest) {
    manifest.manifestDigestSha256 = computeManifestDigestSha256(
      manifest,
      createNodeSha256Hasher,
    )
  }
  entries.set(
    PROJECT_PACKAGE_MANIFEST_PATH,
    new Uint8Array(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8")),
  )

  const outDir = makeTempDir("ms55-tamper-")
  const outPath = join(outDir, "tampered.msproj.tar")
  const writer = new PaxTarStreamWriter({
    sink: createFilePaxTarSink(outPath),
  })
  const skip = hookRes.skipPaths ?? new Set<string>()
  for (const [path, bytes] of entries.entries()) {
    if (skip.has(path)) continue
    await writer.addBufferEntry({ path, bytes })
  }
  if (hookRes.extraEntries) {
    for (const [path, bytes] of hookRes.extraEntries.entries()) {
      await writer.addBufferEntry({ path, bytes })
    }
  }
  await writer.finalize()
  return new Uint8Array(readFileSync(outPath))
}

describe("MS-55 (PROJ-02.b): Offline Project Bundle Import, Local Identity Remapping & Independent Local Approval", () => {
  it("migrates a live pre-existing SQLite v9 workspace DB to v10 (v10_project_import_provenance) and passes verifyWorkspace()", () => {
    const wsDir = makeTempDir("ms55-mig-v9-v10-")
    const v9 = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-v9-live",
      targetSchemaVersion: 9,
    })
    expect(v9.getWorkspaceInfo().sqlite.schemaUserVersion).toBe(9)
    v9.createProject({ projectId: "proj-existing-v9", name: "Existing v9 Project" })
    v9.putArtifact({
      projectId: "proj-existing-v9",
      artifactId: "art-v9-1",
      kind: "measurement",
      name: "v9 measurement",
      actorId: "actor-v9",
      idempotencyKey: "k-v9-1",
      operationName: "measure.put",
      bytes: Buffer.from("v9-bytes", "utf8"),
      mediaType: "application/octet-stream",
      payload: { value: 99 },
    })
    v9.close()

    const v10 = WorkspaceStore.open({
      workspaceDir: wsDir,
      workspaceId: "ws-v9-live",
    })
    openStores.push(v10)

    expect(CURRENT_STORE_SCHEMA_VERSION).toBe(12)
    const info = v10.getWorkspaceInfo()
    expect(info.sqlite.schemaUserVersion).toBe(12)
    expect(info.appliedMigrations.map((m) => m.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ])
    expect(info.appliedMigrations[9]?.name).toBe("v10_project_import_provenance")

    // Pre-existing v9 project & data remain 100% intact
    expect(v10.getProject("proj-existing-v9")?.name).toBe("Existing v9 Project")
    expect(v10.getProjectImportProvenance("proj-existing-v9")).toBeNull()

    const verify = v10.verifyWorkspace()
    expect(verify.ok).toBe(true)
    expect(verify.schemaUserVersion).toBe(12)
    expect(verify.sqliteIntegrityOk).toBe(true)
    expect(verify.foreignKeysOk).toBe(true)
    expect(verify.missingAssetCount).toBe(0)
    expect(verify.corruptAssetCount).toBe(0)
  })

  it("AC1 & AC2: imports offline into empty Workspace B with fresh local IDs, local approvedHead === null, as-is local human approval, static-only run replay, complete isolation from A, and multi-hop A -> B -> C lineage", async () => {
    const wsDirA = makeTempDir("ms55-ws-a-")
    const wsDirB = makeTempDir("ms55-ws-b-")
    const wsDirC = makeTempDir("ms55-ws-c-")
    const bundleDropDir = makeTempDir("ms55-bundles-")

    const seededA = await seedAndExportWorkspaceA({
      wsDirA,
      workspaceIdA: "ws-host-a",
      projectIdA: "proj-liver-a",
      exportId: "exp-handoff-001",
    })
    const exportedBundlePath = join(bundleDropDir, "handoff.msproj.tar")
    writeFileSync(exportedBundlePath, seededA.bundleBytes)

    // Stop / close Workspace A completely to prove 100% offline import in Workspace B!
    seededA.storeA.close()

    // --- Open brand-new empty Workspace B ---
    const storeB = WorkspaceStore.open({
      workspaceDir: wsDirB,
      workspaceId: "ws-host-b",
    })
    openStores.push(storeB)
    const registryB = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => storeB }),
      { allowedImportRoots: [bundleDropDir] },
    )
    const researcherB = makeHumanPrincipal("ws-host-b", "dr-bob-local")
    const reviewerB = makeHumanPrincipal("ws-host-b", "dr-carol-reviewer")
    const agentB: AuthPrincipal = {
      schemaVersion: SCHEMA_VERSION,
      actorId: "agent-assistant-b",
      actorType: "agent",
      principalKind: "cli",
      allowedWorkspaces: ["ws-host-b"],
      allowedProjects: ["ws-host-b:*"],
      permissions: FULL_HUMAN_PERMISSIONS,
    }

    const importBRes = await registryB.execute({
      operationId: "project.import",
      principal: researcherB,
      workspaceId: "ws-host-b",
      idempotencyKey: "imp-b-001",
      input: {
        source: { kind: "bundlePath", bundlePath: exportedBundlePath },
      },
    })
    expect(importBRes.kind).toBe("sync")
    const importOutB = ProjectImportOutputSchema.parse(
      (importBRes as { response: { data: unknown } }).response.data,
    )

    // Fresh local projectId & zero leaked local paths
    expect(importOutB.projectId).not.toBe("proj-liver-a")
    expect(importOutB.sourceWorkspaceId).toBe("ws-host-a")
    expect(importOutB.sourceProjectId).toBe("proj-liver-a")
    expect(importOutB.sourceSnapshotId).toBe(seededA.exportOut.exportSnapshotId)
    expect(importOutB.manifestDigestSha256).toBe(
      seededA.exportOut.manifestDigestSha256,
    )
    expect(importOutB.scriptStaticOnly).toBe(true)
    expect(importOutB.scriptExecutions).toBe(0)
    expect(importOutB.entrySceneRef).not.toBeNull()
    expect(importOutB.entrySceneRef!.id).not.toBe(seededA.sceneRefA.id)
    expect(importOutB.sourceProvenanceChain).toHaveLength(1)
    expect(importOutB.sourceProvenanceChain[0].sourceProjectId).toBe("proj-liver-a")
    expect(hasAnyLocalPath(importOutB)).toBe(false)

    // Verify source approved r3 is mapped as local reference ONLY (approvedHead === null!)
    expect(importOutB.sourceReferenceRevisions).toHaveLength(1)
    const srcRef = importOutB.sourceReferenceRevisions[0]
    expect(srcRef.sourceArtifactId).toBe("seg-liver-a")
    expect(srcRef.sourceRevision).toBe(3)
    expect(srcRef.localArtifactId).not.toBe("seg-liver-a")
    expect(srcRef.localRevision).toBe(3)
    expect(srcRef.sourceApprovedOnly).toBe(true)
    expect(srcRef.localApprovedHead).toBeNull()
    expect(srcRef.localApprovalStatus).toBe("source_approved_local_pending")
    expect(srcRef.statusBadge).toBe("来源已批准 · 本地待认可")

    // Verify approved_heads & comment_grants tables are completely empty in Workspace B!
    expect(storeB.getApprovedHead(srcRef.localArtifactId)).toBeNull()
    const headQueryBefore = await registryB.execute({
      operationId: "review.getApprovedHead",
      principal: researcherB,
      workspaceId: "ws-host-b",
      projectId: importOutB.projectId,
      input: { artifactId: srcRef.localArtifactId },
    })
    const headBefore = ReviewGetApprovedHeadOutputSchema.parse(
      (headQueryBefore as { response: { data: unknown } }).response.data,
    )
    expect(headBefore.approvedHead).toBeNull()
    expect(headBefore.status).toBe("unapproved-reference")
    expect(headBefore.localApprovalStatus).toBe("source_approved_local_pending")
    expect(headBefore.sourceApprovedReference?.approvedBy).toBe("dr-reviewer-source")

    // Verify project.inspect & project.inspectImportProvenance surface complete lineage
    const inspectProjRes = await registryB.execute({
      operationId: "project.inspect",
      principal: researcherB,
      workspaceId: "ws-host-b",
      projectId: importOutB.projectId,
      input: {},
    })
    const inspectProj = ProjectInspectOutputSchema.parse(
      (inspectProjRes as { response: { data: unknown } }).response.data,
    )
    expect(inspectProj.entrySceneRef).toEqual(importOutB.entrySceneRef)
    expect(inspectProj.importProvenance?.sourceProjectId).toBe("proj-liver-a")
    expect(inspectProj.importProvenance?.sourceReviews).toHaveLength(1)
    expect(inspectProj.importProvenance?.sourceReviews[0].readOnlySourceProvenance).toBe(true)
    expect(inspectProj.importProvenance?.sourceReviews[0].decidedBy).toBe("dr-reviewer-source")

    const provRes = await registryB.execute({
      operationId: "project.inspectImportProvenance",
      principal: researcherB,
      workspaceId: "ws-host-b",
      projectId: importOutB.projectId,
      input: {},
    })
    const provOut = ProjectInspectImportProvenanceOutputSchema.parse(
      (provRes as { response: { data: unknown } }).response.data,
    )
    expect(provOut.imported).toBe(true)
    expect(provOut.provenance?.sourceReviews).toHaveLength(1)

    // Verify entry Scene opens cleanly with intact pinned medical digests!
    const sceneInspectRes = await registryB.execute({
      operationId: "scene.inspect",
      principal: researcherB,
      workspaceId: "ws-host-b",
      projectId: importOutB.projectId,
      input: { scene: importOutB.entrySceneRef! },
    })
    const sceneOut = SceneInspectOutputSchema.parse(
      (sceneInspectRes as { response: { data: unknown } }).response.data,
    )
    expect(sceneOut.medicalDigestUnchanged).toBe(true)
    expect(sceneOut.viewport.crosshairVoxel).toEqual([1, 1, 1])
    expect(sceneOut.segmentationRef).toEqual({
      id: srcRef.localArtifactId,
      revision: srcRef.localRevision,
    })

    // Verify spatial comment LPS anchor & observation image asset + ZERO reactivated comment grants!
    const commentsB = storeB.listComments({ projectId: importOutB.projectId })
    expect(commentsB).toHaveLength(1)
    expect(commentsB[0].commentId).not.toBe(seededA.commentIdA)
    expect(commentsB[0].anchor).toMatchObject({
      kind: "point",
      pointLPS: [-9.0, -19.0, 2.0],
    })
    expect(commentsB[0].observation?.imageAssetId).toBeTruthy()
    expect(
      existsSync(
        storeB.getAssetDiskPath(commentsB[0].observation!.imageAssetId!)!.diskPath,
      ),
    ).toBe(true)
    const activeDeliveriesB = storeB.listCommentDeliveries({
      projectId: importOutB.projectId,
    })
    expect(activeDeliveriesB).toHaveLength(0)

    // Verify mask logical SHA-256 matches Workspace A bit-for-bit!
    const localSegRev = storeB.getRevision({
      id: srcRef.localArtifactId,
      revision: srcRef.localRevision,
    })!
    const localSegPayload = localSegRev.payload as unknown as SegmentationPayload
    expect(localSegPayload.segments[0].logicalMaskSha256).toBe(
      seededA.segApprovedLogicalSha256,
    )
    expect(localSegPayload.approvedHead).toBeNull()

    // Verify archived Research Run replays strictly read-only with scriptExecutions === 0!
    const runsB = storeB.listResearchRuns({ projectId: importOutB.projectId }).items
    expect(runsB).toHaveLength(1)
    expect(runsB[0].runId).not.toBe("run-liver-a")
    const replayRes = await registryB.execute({
      operationId: "run.replay",
      principal: researcherB,
      workspaceId: "ws-host-b",
      projectId: importOutB.projectId,
      input: { runId: runsB[0].runId },
    })
    const replayOut = RunReplayOutputSchema.parse(
      (replayRes as { response: { data: unknown } }).response.data,
    )
    expect(replayOut.replayStatus).toBe("complete")
    expect(replayOut.sideEffects.scriptExecutions).toBe(0)
    expect(replayOut.sideEffects.modelCalls).toBe(0)
    expect(replayOut.sideEffects.jobsCreated).toBe(0)
    expect(replayOut.sideEffects.writeReceiptsCreated).toBe(0)

    // Verify GC protects imported archived run & comment observation evidence assets!
    const gcReport = storeB.gc({ dryRun: false })
    expect(gcReport.orphanAssetsRemovedCount).toBe(0)
    expect(storeB.verifyWorkspace().ok).toBe(true)

    // --- AC2: As-Is Submission & Independent Local Human Approval (Agent Forbidden!) ---
    const asIsRes = await registryB.execute({
      operationId: "review.submitAsIs",
      principal: researcherB,
      workspaceId: "ws-host-b",
      projectId: importOutB.projectId,
      idempotencyKey: "b-submit-asis-1",
      input: {
        candidate: { id: srcRef.localArtifactId, revision: srcRef.localRevision },
        note: "Submit imported reference segmentation as-is for local approval",
      },
    })
    const asIsOut = ReviewSubmitAsIsOutputSchema.parse(
      (asIsRes as { response: { data: unknown } }).response.data,
    )
    expect(asIsOut.comparisonBaseline).toEqual({
      id: srcRef.localArtifactId,
      revision: srcRef.localRevision,
    })
    expect(asIsOut.review.summary.isEmptyDiff).toBe(true)
    expect(asIsOut.currentApprovedHead).toBeNull()

    // Agent MUST be rejected from approving!
    await expect(
      registryB.execute({
        operationId: "review.approve",
        principal: agentB,
        workspaceId: "ws-host-b",
        projectId: importOutB.projectId,
        idempotencyKey: "b-agent-approve-forbidden",
        input: {
          reviewId: asIsOut.reviewId,
          expectedCandidate: asIsOut.candidate,
          expectedBaseApproved: null,
          expectedContentHash: asIsOut.review.contentHash,
          validationId: asIsOut.validationId,
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // Local human reviewer approves -> advances ONLY Workspace B's local approvedHead!
    const approveBRes = await registryB.execute({
      operationId: "review.approve",
      principal: reviewerB,
      workspaceId: "ws-host-b",
      projectId: importOutB.projectId,
      idempotencyKey: "b-human-approve-1",
      input: {
        reviewId: asIsOut.reviewId,
        expectedCandidate: asIsOut.candidate,
        expectedBaseApproved: null,
        expectedContentHash: asIsOut.review.contentHash,
        validationId: asIsOut.validationId,
        reason: "Locally approved in Workspace B",
      },
    })
    const approveBOut = ReviewApproveOutputSchema.parse(
      (approveBRes as { response: { data: unknown } }).response.data,
    )
    expect(approveBOut.approvedHead).toEqual(asIsOut.candidate)
    expect(approveBOut.previousApprovedHead).toBeNull()

    // Verify review.getApprovedHead reflects local approval now!
    const headAfterRes = await registryB.execute({
      operationId: "review.getApprovedHead",
      principal: researcherB,
      workspaceId: "ws-host-b",
      projectId: importOutB.projectId,
      input: { artifactId: srcRef.localArtifactId },
    })
    const headAfter = ReviewGetApprovedHeadOutputSchema.parse(
      (headAfterRes as { response: { data: unknown } }).response.data,
    )
    expect(headAfter.status).toBe("approved")
    expect(headAfter.localApprovalStatus).toBe("local_approved")

    // --- Multi-Hop A -> B -> C Provenance Chain Verification ---
    const exportBRes = await registryB.execute({
      operationId: "project.export",
      principal: researcherB,
      workspaceId: "ws-host-b",
      projectId: importOutB.projectId,
      idempotencyKey: "exp-b-to-c-001",
      input: { exportId: "exp-b-to-c" },
    })
    await registryB.waitForAllJobs()
    const exportBJob = storeB.getJob(
      (exportBRes as { job: { jobId: string } }).job.jobId,
    )!
    expect(exportBJob.status).toBe("succeeded")
    const exportBOut = ProjectExportOutputSchema.parse(exportBJob.result)
    const bundleBBytes = readFileSync(
      storeB.getAssetDiskPath(exportBOut.packageAsset.assetId)!.diskPath,
    )

    const storeC = WorkspaceStore.open({
      workspaceDir: wsDirC,
      workspaceId: "ws-host-c",
    })
    openStores.push(storeC)
    const registryC = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => storeC }),
    )
    const researcherC = makeHumanPrincipal("ws-host-c", "dr-dave-c")

    const importCRes = await registryC.execute({
      operationId: "project.import",
      principal: researcherC,
      workspaceId: "ws-host-c",
      idempotencyKey: "imp-c-001",
      input: {
        source: {
          kind: "bundleBase64",
          bundleBase64: bundleBBytes.toString("base64"),
        },
      },
    })
    const importOutC = ProjectImportOutputSchema.parse(
      (importCRes as { response: { data: unknown } }).response.data,
    )
    expect(importOutC.sourceProvenanceChain).toHaveLength(2)
    expect(importOutC.sourceProvenanceChain[0].sourceWorkspaceId).toBe("ws-host-a")
    expect(importOutC.sourceProvenanceChain[0].sourceProjectId).toBe("proj-liver-a")
    expect(importOutC.sourceProvenanceChain[1].sourceWorkspaceId).toBe("ws-host-b")
    expect(importOutC.sourceProvenanceChain[1].sourceProjectId).toBe(
      importOutB.projectId,
    )
    // And in Workspace C, local approvedHead starts as null AGAIN!
    expect(
      storeC.getApprovedHead(
        importOutC.sourceReferenceRevisions[0].localArtifactId,
      ),
    ).toBeNull()

    // Re-open Workspace A and confirm ZERO impact from B or C!
    const storeAReopened = WorkspaceStore.open({
      workspaceDir: wsDirA,
      workspaceId: "ws-host-a",
    })
    openStores.push(storeAReopened)
    expect(storeAReopened.getApprovedHead("seg-liver-a")).toEqual(
      seededA.segApprovedRef,
    )
    expect(storeAReopened.listProjects()).toHaveLength(1)
  })

  it("AC3: enforces idempotency replay, duplicate source detection (prompt vs create_new_copy preserving local edits), name conflict warning, and unauthorized cross-project privacy isolation", async () => {
    const wsDirA = makeTempDir("ms55-dup-a-")
    const wsDirB = makeTempDir("ms55-dup-b-")

    const seededA = await seedAndExportWorkspaceA({
      wsDirA,
      workspaceIdA: "ws-src-a",
      projectIdA: "proj-dup-a",
      exportId: "exp-dup-1",
      projectName: "Shared Liver Case",
    })
    const bundle1B64 = Buffer.from(seededA.bundleBytes).toString("base64")

    // Also export a second distinct snapshot (different manifest digest!) with the SAME projectName
    seededA.storeA.putArtifact({
      projectId: "proj-dup-a",
      artifactId: "note-extra-a",
      kind: "annotation",
      name: "Extra Annotation",
      actorId: seededA.ownerA.actorId,
      idempotencyKey: "a-extra-ann",
      operationName: "annotation.createPoint",
      bytes: Buffer.from("extra-note", "utf8"),
      mediaType: "application/json",
      payload: { schemaVersion: SCHEMA_VERSION, note: "snapshot-2-diff" },
    })
    const exp2Res = await seededA.registryA.execute({
      operationId: "project.export",
      principal: seededA.ownerA,
      workspaceId: "ws-src-a",
      projectId: "proj-dup-a",
      idempotencyKey: "export-exp-dup-2",
      input: { exportId: "exp-dup-2" },
    })
    await seededA.registryA.waitForAllJobs()
    const exp2Out = ProjectExportOutputSchema.parse(
      seededA.storeA.getJob((exp2Res as { job: { jobId: string } }).job.jobId)!
        .result,
    )
    const bundle2B64 = readFileSync(
      seededA.storeA.getAssetDiskPath(exp2Out.packageAsset.assetId)!.diskPath,
    ).toString("base64")
    seededA.storeA.close()

    const storeB = WorkspaceStore.open({
      workspaceDir: wsDirB,
      workspaceId: "ws-dst-b",
    })
    openStores.push(storeB)
    const registryB = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => storeB }),
    )
    const ownerB = makeHumanPrincipal("ws-dst-b", "owner-b")

    // 1. Initial import
    const first = await registryB.execute({
      operationId: "project.import",
      principal: ownerB,
      workspaceId: "ws-dst-b",
      idempotencyKey: "k-imp-same-1",
      input: { source: { kind: "bundleBase64", bundleBase64: bundle1B64 } },
    })
    expect(first.kind).toBe("sync")
    const firstOut = ProjectImportOutputSchema.parse(
      (first as { response: { data: unknown } }).response.data,
    )
    expect((first as { response: { replayed?: boolean } }).response.replayed).toBe(
      false,
    )
    expect(firstOut.nameConflict).toBe(false)

    // 2. Same-request retry (same idempotencyKey + same bundle) -> exact same local project, replayed: true!
    const retry = await registryB.execute({
      operationId: "project.import",
      principal: ownerB,
      workspaceId: "ws-dst-b",
      idempotencyKey: "k-imp-same-1",
      input: { source: { kind: "bundleBase64", bundleBase64: bundle1B64 } },
    })
    expect((retry as { response: { replayed?: boolean } }).response.replayed).toBe(
      true,
    )
    const retryOut = ProjectImportOutputSchema.parse(
      (retry as { response: { data: unknown } }).response.data,
    )
    expect(retryOut.projectId).toBe(firstOut.projectId)

    // 3. Same idempotencyKey + DIFFERENT bundle -> IDEMPOTENCY_CONFLICT!
    await expect(
      registryB.execute({
        operationId: "project.import",
        principal: ownerB,
        workspaceId: "ws-dst-b",
        idempotencyKey: "k-imp-same-1",
        input: { source: { kind: "bundleBase64", bundleBase64: bundle2B64 } },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })

    // 4. Modify copy 1 locally (add a local annotation)
    storeB.putArtifact({
      projectId: firstOut.projectId,
      artifactId: "local-edit-marker",
      kind: "annotation",
      name: "Local Edit Marker",
      actorId: ownerB.actorId,
      idempotencyKey: "k-local-edit-1",
      operationName: "annotation.createPoint",
      bytes: Buffer.from("LOCAL-EDIT-MUST-SURVIVE", "utf8"),
      mediaType: "text/plain",
      payload: { marker: "preserved" },
    })

    // 5. New request (different idempotencyKey) importing SAME source snapshot -> default "prompt" returns DUPLICATE_IMPORT_SOURCE!
    let dupErr: CoreStoreError | null = null
    try {
      await registryB.execute({
        operationId: "project.import",
        principal: ownerB,
        workspaceId: "ws-dst-b",
        idempotencyKey: "k-imp-dup-prompt",
        input: { source: { kind: "bundleBase64", bundleBase64: bundle1B64 } },
      })
    } catch (err) {
      dupErr = err as CoreStoreError
    }
    expect(dupErr).toBeInstanceOf(CoreStoreError)
    expect(dupErr!.code).toBe("DUPLICATE_IMPORT_SOURCE")
    expect(dupErr!.details?.duplicateDetected).toBe(true)
    expect(dupErr!.details?.existingProjectId).toBe(firstOut.projectId)
    expect(dupErr!.details?.actionOptions).toEqual([
      "open_existing",
      "create_new_copy",
    ])
    // Copy 1 local edit untouched!
    expect(storeB.getArtifact("local-edit-marker")?.projectId).toBe(
      firstOut.projectId,
    )

    // 6. Unauthorized cross-project principal (scoped ONLY to proj-isolated-user) must NOT see copy 1 in duplicate check!
    const scopedPrincipal = makeHumanPrincipal("ws-dst-b", "scoped-user", {
      allowedProjects: ["proj-isolated-user"],
    })
    const scopedRes = await registryB.execute({
      operationId: "project.import",
      principal: scopedPrincipal,
      workspaceId: "ws-dst-b",
      idempotencyKey: "k-imp-scoped-1",
      input: {
        projectId: "proj-isolated-user",
        source: { kind: "bundleBase64", bundleBase64: bundle1B64 },
      },
    })
    const scopedOut = ProjectImportOutputSchema.parse(
      (scopedRes as { response: { data: unknown } }).response.data,
    )
    expect(scopedOut.projectId).toBe("proj-isolated-user")
    expect(scopedOut.nameConflict).toBe(false)

    // 7. Explicit `duplicateStrategy: "create_new_copy"` -> creates independent second copy while keeping copy 1 intact!
    const copy2Res = await registryB.execute({
      operationId: "project.import",
      principal: ownerB,
      workspaceId: "ws-dst-b",
      idempotencyKey: "k-imp-new-copy",
      input: {
        source: { kind: "bundleBase64", bundleBase64: bundle1B64 },
        duplicateStrategy: "create_new_copy",
      },
    })
    const copy2Out = ProjectImportOutputSchema.parse(
      (copy2Res as { response: { data: unknown } }).response.data,
    )
    expect(copy2Out.projectId).not.toBe(firstOut.projectId)
    expect(copy2Out.sourceReferenceRevisions[0].localArtifactId).not.toBe(
      firstOut.sourceReferenceRevisions[0].localArtifactId,
    )
    // Copy 1 local edit STILL 100% intact!
    expect(storeB.getArtifact("local-edit-marker")?.projectId).toBe(
      firstOut.projectId,
    )

    // 8. Different source snapshot with SAME projectName -> succeeds with nameConflict: true warning!
    const diffSnapRes = await registryB.execute({
      operationId: "project.import",
      principal: ownerB,
      workspaceId: "ws-dst-b",
      idempotencyKey: "k-imp-diff-snap-same-name",
      input: { source: { kind: "bundleBase64", bundleBase64: bundle2B64 } },
    })
    const diffSnapOut = ProjectImportOutputSchema.parse(
      (diffSnapRes as { response: { data: unknown } }).response.data,
    )
    expect(diffSnapOut.nameConflict).toBe(true)
    expect(diffSnapOut.conflictingProjectIds).toContain(firstOut.projectId)
    expect(diffSnapOut.warnings.length).toBeGreaterThan(0)
    expect(storeB.verifyWorkspace().ok).toBe(true)
  })

  it("AC3: fails closed with ZERO partial project rows and ZERO lingering staging dirs across all 5 failure modes, then recovers cleanly", async () => {
    const wsDirA = makeTempDir("ms55-fault-a-")
    const wsDirB = makeTempDir("ms55-fault-b-")

    const seededA = await seedAndExportWorkspaceA({
      wsDirA,
      workspaceIdA: "ws-fault-a",
      projectIdA: "proj-fault-a",
      exportId: "exp-fault-1",
    })
    const validBundleBytes = seededA.bundleBytes
    seededA.storeA.close()

    let activeFaults: ProjectImportFaultHooks | undefined
    const storeB = WorkspaceStore.open({
      workspaceDir: wsDirB,
      workspaceId: "ws-fault-b",
    })
    openStores.push(storeB)
    const registryB = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => storeB }),
      { getProjectImportFaultHooks: () => activeFaults },
    )
    const ownerB = makeHumanPrincipal("ws-fault-b", "owner-fault-b")

    const assertZeroResidual = () => {
      expect(storeB.listProjects()).toHaveLength(0)
      const stagingEntries = existsSync(storeB.paths.stagingRootDir)
        ? readdirSync(storeB.paths.stagingRootDir)
        : []
      expect(stagingEntries).toHaveLength(0)
      const verify = storeB.verifyWorkspace()
      expect(verify.ok).toBe(true)
      expect(verify.orphanAssetCount).toBe(0)
      expect(verify.staleStagingCount).toBe(0)
    }

    // Failure 1a: Missing referenced archive asset (deleted from TAR)
    const missingAssetTar = await rebuildTamperedTar(validBundleBytes, ({ entries }) => {
      const firstAssetPath = [...entries.keys()].find((p) => p.startsWith("assets/"))!
      return { skipPaths: new Set([firstAssetPath]) }
    })
    await expect(
      registryB.execute({
        operationId: "project.import",
        principal: ownerB,
        workspaceId: "ws-fault-b",
        idempotencyKey: "k-fail-missing-asset",
        input: {
          source: {
            kind: "bundleBase64",
            bundleBase64: Buffer.from(missingAssetTar).toString("base64"),
          },
        },
      }),
    ).rejects.toMatchObject({ code: "CORRUPT_ASSET" })
    assertZeroResidual()

    // Failure 1b: Missing patch asset reference inside segmentation payload
    const missingPatchTar = await rebuildTamperedTar(validBundleBytes, ({ manifest }) => {
      const revs = manifest.revisions as Array<Record<string, unknown>>
      const segRev = revs.find((r) => r.kind === "segmentation")!
      const payload = segRev.payload as Record<string, unknown>
      payload.patchAssetId = "asset-missing-patch-999"
      return { recomputeDigest: true }
    })
    await expect(
      registryB.execute({
        operationId: "project.import",
        principal: ownerB,
        workspaceId: "ws-fault-b",
        idempotencyKey: "k-fail-missing-patch",
        input: {
          source: {
            kind: "bundleBase64",
            bundleBase64: Buffer.from(missingPatchTar).toString("base64"),
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "CORRUPT_ASSET",
      details: { reason: "MISSING_REPLAY_DEPENDENCY" },
    })
    assertZeroResidual()

    // Failure 2: Corrupted asset byte (SHA-256 mismatch)
    const corruptByteTar = await rebuildTamperedTar(validBundleBytes, ({ entries }) => {
      const firstAssetPath = [...entries.keys()].find((p) => p.startsWith("assets/"))!
      const buf = new Uint8Array(entries.get(firstAssetPath)!)
      buf[0] ^= 0xff
      entries.set(firstAssetPath, buf)
    })
    await expect(
      registryB.execute({
        operationId: "project.import",
        principal: ownerB,
        workspaceId: "ws-fault-b",
        idempotencyKey: "k-fail-corrupt-byte",
        input: {
          source: {
            kind: "bundleBase64",
            bundleBase64: Buffer.from(corruptByteTar).toString("base64"),
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "CORRUPT_ASSET",
      details: { reason: "ASSET_SHA256_MISMATCH" },
    })
    assertZeroResidual()

    // Failure 3: Size & entry limits exceeded (LIMIT_EXCEEDED)
    await expect(
      registryB.execute({
        operationId: "project.import",
        principal: ownerB,
        workspaceId: "ws-fault-b",
        idempotencyKey: "k-fail-max-bytes",
        input: {
          source: {
            kind: "bundleBase64",
            bundleBase64: Buffer.from(validBundleBytes).toString("base64"),
          },
          maxImportBytes: 128,
        },
      }),
    ).rejects.toMatchObject({
      code: "LIMIT_EXCEEDED",
      details: { reason: "IMPORT_LIMIT_EXCEEDED" },
    })
    assertZeroResidual()

    await expect(
      registryB.execute({
        operationId: "project.import",
        principal: ownerB,
        workspaceId: "ws-fault-b",
        idempotencyKey: "k-fail-max-entries",
        input: {
          source: {
            kind: "bundleBase64",
            bundleBase64: Buffer.from(validBundleBytes).toString("base64"),
          },
          maxImportEntries: 1,
        },
      }),
    ).rejects.toMatchObject({
      code: "LIMIT_EXCEEDED",
      details: { reason: "IMPORT_LIMIT_EXCEEDED" },
    })
    assertZeroResidual()

    // Failure 4: Cyclic revision / source DAG (CYCLIC_DEPENDENCY)
    const cyclicTar = await rebuildTamperedTar(validBundleBytes, ({ manifest }) => {
      const revs = manifest.revisions as Array<Record<string, unknown>>
      const r0 = revs[0]
      const r1 = revs[1]
      r0.parentRevisionPkgRef = r1.pkgRef
      r1.parentRevisionPkgRef = r0.pkgRef
      return { recomputeDigest: true }
    })
    await expect(
      registryB.execute({
        operationId: "project.import",
        principal: ownerB,
        workspaceId: "ws-fault-b",
        idempotencyKey: "k-fail-cycle",
        input: {
          source: {
            kind: "bundleBase64",
            bundleBase64: Buffer.from(cyclicTar).toString("base64"),
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "CORRUPT_ASSET",
      details: { reason: "CYCLIC_DEPENDENCY" },
    })
    assertZeroResidual()

    // Failure 5: Mid-import faults (staging, after-extract, before-db-commit, after-project-insert, before-sqlite-commit)
    for (const [label, hook] of [
      ["staging", { failDuringStaging: true }],
      ["after-extract", { failAfterExtract: true }],
      ["before-db-commit", { failBeforeDbCommit: true }],
      ["after-project-insert", { failAfterProjectInsert: true }],
      ["before-sqlite-commit", { storeFaults: { failAfterRename: true } }],
    ] as Array<[string, ProjectImportFaultHooks]>) {
      activeFaults = hook
      await expect(
        registryB.execute({
          operationId: "project.import",
          principal: ownerB,
          workspaceId: "ws-fault-b",
          idempotencyKey: `k-fail-mid-${label}`,
          input: {
            source: {
              kind: "bundleBase64",
              bundleBase64: Buffer.from(validBundleBytes).toString("base64"),
            },
          },
        }),
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" })
      activeFaults = undefined
      assertZeroResidual()
    }

    // Recovery: clean retry with valid bundle succeeds 100%!
    const recovered = await registryB.execute({
      operationId: "project.import",
      principal: ownerB,
      workspaceId: "ws-fault-b",
      idempotencyKey: "k-recover-clean",
      input: {
        source: {
          kind: "bundleBase64",
          bundleBase64: Buffer.from(validBundleBytes).toString("base64"),
        },
      },
    })
    const recoveredOut = ProjectImportOutputSchema.parse(
      (recovered as { response: { data: unknown } }).response.data,
    )
    expect(storeB.listProjects()).toHaveLength(1)
    expect(storeB.getProject(recoveredOut.projectId)?.name).toBe(
      "HCC Liver Resection Study",
    )
    expect(storeB.verifyWorkspace().ok).toBe(true)
  })

  it("B1 regressions: review.submitAsIs rejects locally modified revisions and already-locally-approved segmentations with 409, fails closed without historyWorkerAdapter, and leaves zero orphan open drafts on failure", async () => {
    const wsDirA = makeTempDir("ms55-b1-a-")
    const seededA = await seedAndExportWorkspaceA({
      wsDirA,
      workspaceIdA: "ws-b1-a",
      projectIdA: "proj-b1-a",
      exportId: "exp-b1-a",
    })
    const bundleBase64 = Buffer.from(seededA.bundleBytes).toString("base64")

    const wsDirB = makeTempDir("ms55-b1-b-")
    const storeB = WorkspaceStore.open({
      workspaceDir: wsDirB,
      workspaceId: "ws-b1-b",
    })
    openStores.push(storeB)
    // Deliberately NO historyWorkerAdapter configured!
    const registryB = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => storeB }),
    )

    const ownerB = makeHumanPrincipal("ws-b1-b", "researcher-b1")
    const reviewerB = makeHumanPrincipal("ws-b1-b", "reviewer-b1")

    // 1. Import bundle into Workspace B (source approved r3 -> local reference r3, approvedHead = null)
    const impRes = await registryB.execute({
      operationId: "project.import",
      principal: ownerB,
      workspaceId: "ws-b1-b",
      idempotencyKey: "b1-imp-1",
      input: { source: { kind: "bundleBase64", bundleBase64 } },
    })
    const impOut = ProjectImportOutputSchema.parse(
      (impRes as { response: { data: unknown } }).response.data,
    )
    const projB = impOut.projectId
    const srcRef = impOut.sourceReferenceRevisions[0]
    const localSegRef = { id: srcRef.localArtifactId, revision: srcRef.localRevision }
    const origRev = storeB.getRevision(localSegRef)!
    const origPayload = origRev.payload as unknown as SegmentationPayload
    const origCkptAsset = origRev.assets[0]

    // 2. Create a locally modified revision r4 derived from imported reference r3 via a draft
    const editDraft = storeB.createDraft({
      projectId: projB,
      base: localSegRef,
      draftId: "draft-edit-check",
      actorId: ownerB.actorId,
      idempotencyKey: "b1-create-edit-draft",
      inputHash: sha256Text("b1-create-edit-draft"),
    })
    const editedPayload = buildValidatedSegPayload({
      grid: origPayload.regularGrid,
      targetVolume: origPayload.targetVolume,
      checkpointAsset: origCkptAsset,
      voxelCount: 7,
      sliceTag: "local-edit-r4",
    })
    const r4Commit = storeB.commitDraftRevision({
      projectId: projB,
      draftId: editDraft.draft.draftId,
      expectedHead: localSegRef,
      actorId: ownerB.actorId,
      operationName: "annotation.applyStroke",
      operationVersion: "1.0.0",
      idempotencyKey: "b1-edit-r4",
      inputHash: sha256Text("b1-edit-r4"),
      stagingOpId: "b1-stage-r4",
      stagedFiles: [],
      inheritedAssetBindings: [
        {
          role: "mask-checkpoint",
          assetId: origCkptAsset.assetId,
          mediaType: origCkptAsset.mediaType,
        },
      ],
      sources: [
        { ref: origPayload.targetVolume, relation: "targetVolume" },
        { ref: localSegRef, relation: "parent" },
      ],
      spatial: origPayload.regularGrid.spatial,
      artifactName: "Liver Segmentation",
      buildRevisionPayloadAndOutput: () => ({
        payload: editedPayload as unknown as Record<string, unknown>,
        output: { ok: true },
        eventPayload: {},
      }),
    })
    const editedRef = {
      id: r4Commit.revision.id,
      revision: r4Commit.revision.revision,
    }
    expect(editedRef.revision).toBe(localSegRef.revision + 1)

    const draftsBeforeEdited = storeB.listDrafts({ projectId: projB }).length

    // 2a. review.submitAsIs on locally modified r4 MUST fail closed with 409 REVISION_CONFLICT & ZERO new drafts!
    await expect(
      registryB.execute({
        operationId: "review.submitAsIs",
        principal: ownerB,
        workspaceId: "ws-b1-b",
        projectId: projB,
        idempotencyKey: "b1-asis-edited-r4",
        input: {
          candidate: editedRef,
          draftId: "draft-must-not-exist-r4",
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({
        reason: "CANDIDATE_NOT_IMPORTED_REFERENCE",
        expectedReferenceRevision: localSegRef.revision,
      }),
    })
    expect(storeB.listDrafts({ projectId: projB })).toHaveLength(draftsBeforeEdited)
    expect(storeB.getDraft("draft-must-not-exist-r4")).toBeNull()

    // 2b. Submitting locally modified r4 via draft.submitReview without historyWorkerAdapter MUST fail closed (WORKER_UNAVAILABLE, never silent isEmptyDiff: true!)
    const valR4 = await registryB.execute({
      operationId: "review.validateCandidate",
      principal: ownerB,
      workspaceId: "ws-b1-b",
      projectId: projB,
      input: { candidate: editedRef },
    })
    const valR4Data = (valR4 as { response: { data: { validationId: string } } })
      .response.data
    await expect(
      registryB.execute({
        operationId: "draft.submitReview",
        principal: ownerB,
        workspaceId: "ws-b1-b",
        projectId: projB,
        idempotencyKey: "b1-submit-no-worker",
        input: {
          draftId: editDraft.draft.draftId,
          expectedCandidate: editedRef,
          validationId: valR4Data.validationId,
        },
      }),
    ).rejects.toMatchObject({
      code: "WORKER_UNAVAILABLE",
    })

    // 3. Submit unmodified imported reference r3 as-is succeeds cleanly, and conflicting reviewId rollback leaves ZERO orphan draft!
    const validAsIs = await registryB.execute({
      operationId: "review.submitAsIs",
      principal: ownerB,
      workspaceId: "ws-b1-b",
      projectId: projB,
      idempotencyKey: "b1-asis-valid-r3",
      input: {
        candidate: localSegRef,
        reviewId: "rev-b1-first",
        draftId: "draft-b1-first",
      },
    })
    const validAsIsOut = ReviewSubmitAsIsOutputSchema.parse(
      (validAsIs as { response: { data: unknown } }).response.data,
    )
    expect(validAsIsOut.reviewId).toBe("rev-b1-first")
    expect(validAsIsOut.draft.status).toBe("submitted")

    // Atomic rollback check: duplicate reviewId fails cleanly and MUST NOT leave draft-b1-orphan!
    await expect(
      registryB.execute({
        operationId: "review.submitAsIs",
        principal: ownerB,
        workspaceId: "ws-b1-b",
        projectId: projB,
        idempotencyKey: "b1-asis-dup-review-id",
        input: {
          candidate: localSegRef,
          reviewId: "rev-b1-first",
          draftId: "draft-b1-orphan",
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
    })
    expect(storeB.getDraft("draft-b1-orphan")).toBeNull()

    // 4. Approve r3 locally -> approvedHead !== null -> review.submitAsIs MUST fail closed with 409 ALREADY_LOCALLY_APPROVED & ZERO new draft!
    await registryB.execute({
      operationId: "review.approve",
      principal: reviewerB,
      workspaceId: "ws-b1-b",
      projectId: projB,
      idempotencyKey: "b1-approve-r3",
      input: {
        reviewId: validAsIsOut.reviewId,
        expectedCandidate: localSegRef,
        expectedBaseApproved: null,
        expectedContentHash: validAsIsOut.review.contentHash,
        validationId: validAsIsOut.validationId,
        reason: "Local human approval for B1 test",
      },
    })
    expect(storeB.getApprovedHead(localSegRef.id)).toEqual(localSegRef)

    await expect(
      registryB.execute({
        operationId: "review.submitAsIs",
        principal: ownerB,
        workspaceId: "ws-b1-b",
        projectId: projB,
        idempotencyKey: "b1-asis-after-approved",
        input: {
          candidate: localSegRef,
          draftId: "draft-after-approved-must-not-exist",
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({
        reason: "ALREADY_LOCALLY_APPROVED",
      }),
    })
    expect(storeB.getDraft("draft-after-approved-must-not-exist")).toBeNull()

    // 5. Native (non-imported) project: locally modified seg@2 (parentRevision: 1) MUST fail closed with CANDIDATE_IS_LOCALLY_MODIFIED!
    storeB.createProject({ projectId: "proj-native-b1", name: "Native B1" })
    const nativeGrid = makeSampleGrid("frame-native-b1")
    const nativeVolBytes = new Uint8Array(4 * 4 * 2 * 2)
    nativeVolBytes.fill(3)
    const nativeVol = storeB.putVolume({
      projectId: "proj-native-b1",
      artifactId: "vol-native",
      name: "Native CT",
      actorId: ownerB.actorId,
      idempotencyKey: "b1-native-vol-1",
      grid: nativeGrid,
      bytes: nativeVolBytes,
    })
    const nativeVolRef = { id: nativeVol.revision.id, revision: nativeVol.revision.revision }
    const nativeSeg1Pre = storeB.putArtifact({
      projectId: "proj-native-b1",
      artifactId: "seg-native",
      kind: "segmentation",
      name: "Native Seg",
      actorId: ownerB.actorId,
      idempotencyKey: "b1-native-seg-1",
      operationName: "nifti.importMask",
      bytes: Buffer.from("ZSTD-NATIVE-SEG-1", "utf8"),
      mediaType: "application/zstd",
      assetRole: "mask-checkpoint",
      spatial: nativeGrid.spatial,
      sources: [nativeVolRef],
      payload: { placeholder: true },
    })
    const nativeSeg2Payload = buildValidatedSegPayload({
      grid: nativeGrid,
      targetVolume: nativeVolRef,
      checkpointAsset: nativeSeg1Pre.revision.assets[0],
      voxelCount: 5,
      sliceTag: "native-seg-2",
    })
    storeB.putArtifact({
      projectId: "proj-native-b1",
      artifactId: "seg-native",
      kind: "segmentation",
      name: "Native Seg",
      actorId: ownerB.actorId,
      idempotencyKey: "b1-native-seg-2",
      operationName: "annotation.applyStroke",
      bytes: Buffer.from("ZSTD-NATIVE-SEG-1", "utf8"),
      mediaType: "application/zstd",
      assetRole: "mask-checkpoint",
      parentRevision: 1,
      spatial: nativeGrid.spatial,
      sources: [nativeVolRef],
      payload: nativeSeg2Payload as unknown as Record<string, unknown>,
    })
    await expect(
      registryB.execute({
        operationId: "review.submitAsIs",
        principal: ownerB,
        workspaceId: "ws-b1-b",
        projectId: "proj-native-b1",
        idempotencyKey: "b1-native-edited-r2",
        input: {
          candidate: { id: "seg-native", revision: 2 },
          draftId: "draft-native-must-not-exist",
        },
      }),
    ).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      details: expect.objectContaining({
        reason: "CANDIDATE_IS_LOCALLY_MODIFIED",
      }),
    })
    expect(storeB.getDraft("draft-native-must-not-exist")).toBeNull()
  })
})
