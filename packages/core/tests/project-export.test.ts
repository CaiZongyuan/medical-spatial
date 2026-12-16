import { createHash } from "node:crypto"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type AuthPrincipal,
  PROJECT_PACKAGE_FORMAT_ID,
  PROJECT_PACKAGE_MANIFEST_PATH,
  ProjectExportOutputSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
  scanPaxTarStream,
  verifyProjectBundleManifest,
} from "@medical-spatial/contracts"
import { afterEach, describe, expect, it } from "vitest"
import {
  OperationRegistry,
  type PaxTarSink,
  PaxTarStreamWriter,
  type ProjectExportFaultHooks,
  WorkspaceStore,
  assetDiskPath,
  createNodeSha256Hasher,
  registerDefaultCoreOperations,
  verifyProjectBundle,
} from "../src/index.js"

const tempDirs: string[] = []
const openStores: WorkspaceStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeOwnerPrincipal(
  workspaceId: string,
  projectId: string,
): AuthPrincipal {
  return {
    schemaVersion: SCHEMA_VERSION,
    actorId: "researcher-owner",
    actorType: "human",
    principalKind: "cli",
    allowedWorkspaces: [workspaceId],
    allowedProjects: [projectId],
    permissions: [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.PROJECT_READ,
      SERVICE_PERMISSIONS.PROJECT_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      SERVICE_PERMISSIONS.ARTIFACT_EXPORT,
      SERVICE_PERMISSIONS.ASSET_READ,
      SERVICE_PERMISSIONS.COMMENT_READ,
      SERVICE_PERMISSIONS.COMMENT_WRITE,
      SERVICE_PERMISSIONS.COMMENT_DISPATCH,
      SERVICE_PERMISSIONS.REVIEW_APPROVE,
      SERVICE_PERMISSIONS.REVIEW_REJECT,
    ],
  }
}

function sampleGrid() {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient" as const,
      frameId: "frame-lps-001",
      dicomFrameOfReferenceUID: "1.2.840.10008.99.1.1",
      coordinateSystem: "LPS" as const,
      unit: "mm" as const,
    },
    dimensionsXYZ: [4, 4, 2] as [number, number, number],
    voxelToWorld: [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest" as const,
    dtype: "int16" as const,
  }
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
 * Populates a rich medical research project covering every entity class required
 * by MS-54 AC1 & AC2: study, volume, segmentation with parent & restore lineage,
 * duplicate-content asset for SHA-256 dedup, mesh, measurement, entry scene,
 * draft, validation report, approved review + events + approved_head, spatial
 * comment + observation image asset + reply, archived research run, PLUS
 * sensitive/transient records (active job, unarchived run, active comment grant,
 * local paths, secrets) that MUST be stripped during export.
 */
function populateRichProject(store: WorkspaceStore, projectId: string) {
  store.createProject({ projectId, name: "Liver Resection Study A" })

  const studyBytes = Buffer.from("DICOM-RAW-SLICE-HEADER-AND-PIXELS-001", "utf8")
  const study = store.putArtifact({
    projectId,
    artifactId: "study-liver-01",
    kind: "study",
    name: "Abdominal CT Study",
    actorId: "researcher-owner",
    idempotencyKey: "k-study-1",
    operationName: "study.import",
    bytes: studyBytes,
    mediaType: "application/dicom",
    assetRole: "raw-dicom-slice",
    spatial: sampleGrid().spatial,
    payload: {
      schemaVersion: SCHEMA_VERSION,
      kind: "study",
      studyInstanceUid: "1.2.840.113619.2.55.3.1001",
      seriesInstanceUid: "1.2.840.113619.2.55.3.1002",
      frameOfReferenceUid: "1.2.840.10008.99.1.1",
      modality: "CT",
      license: "CC-BY-4.0",
      licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
      attribution: "TCIA Public Phantom Dataset",
      sourceCollection: "HCC-TACE-Seg",
      // Deliberately inject local path & secrets to test strict redaction!
      debugLocalDir: "C:\\Users\\alice\\private\\dicom-raw",
      apiKey: "sk-live-secret-token-1234567890123456",
      authorization: "Bearer ms_tok_supersecret_999999",
    },
  })

  const volBytes = new Uint8Array(4 * 4 * 2 * 2) // 64 bytes int16
  volBytes.fill(42)
  const volume = store.putVolume({
    projectId,
    artifactId: "vol-ct-01",
    name: "CT Arterial Phase",
    actorId: "researcher-owner",
    idempotencyKey: "k-vol-1",
    grid: sampleGrid(),
    bytes: volBytes,
    sources: [{ id: study.revision.id, revision: study.revision.revision }],
    metadata: {
      license: "CC-BY-4.0",
      sourceDataset: "phantom-liver-ct",
      leakedPosixPath: "/Users/alice/workspace/core.sqlite",
      sessionId: "sess-live-host-1234",
      deliveryAddress: "http://127.0.0.1:49999/webhook",
    },
  })

  // Segmentation v1 -> v2 (parent=1) -> v3 (parent=2, restoredFrom=1)
  // v3 reuses v1 bytes to verify SHA-256 content deduplication!
  const segV1Bytes = Buffer.from("SEG-MASK-V1-BINARY-CHECKPOINT-DATA", "utf8")
  const segV1 = store.putArtifact({
    projectId,
    artifactId: "seg-liver-01",
    kind: "segmentation",
    name: "Liver & Tumor Segmentation",
    actorId: "researcher-owner",
    idempotencyKey: "k-seg-1",
    operationName: "segmentation.import",
    bytes: segV1Bytes,
    mediaType: "application/octet-stream",
    assetRole: "mask-checkpoint",
    spatial: sampleGrid().spatial,
    sources: [{ id: volume.revision.id, revision: volume.revision.revision }],
    payload: {
      schemaVersion: SCHEMA_VERSION,
      kind: "segmentation",
      volumeRef: { id: volume.revision.id, revision: volume.revision.revision },
      sourceFormat: "dicom-seg",
    },
  })

  const segV2Bytes = Buffer.from("SEG-MASK-V2-EDITED-PATCH-CHECKPOINT", "utf8")
  const segV2 = store.putArtifact({
    projectId,
    artifactId: "seg-liver-01",
    kind: "segmentation",
    name: "Liver & Tumor Segmentation",
    actorId: "researcher-owner",
    idempotencyKey: "k-seg-2",
    operationName: "annotation.applyStroke",
    bytes: segV2Bytes,
    mediaType: "application/octet-stream",
    assetRole: "mask-checkpoint",
    parentRevision: 1,
    spatial: sampleGrid().spatial,
    sources: [
      { id: volume.revision.id, revision: volume.revision.revision },
      { id: segV1.revision.id, revision: segV1.revision.revision },
    ],
    payload: {
      schemaVersion: SCHEMA_VERSION,
      kind: "segmentation",
      volumeRef: { id: volume.revision.id, revision: volume.revision.revision },
      patchNote: "Refined Couinaud segment IV boundary",
    },
  })

  // Restored revision v3 (parent=2, restoredFrom=seg-liver-01@1, identical bytes as v1!)
  const segV3 = store.putArtifact({
    projectId,
    artifactId: "seg-liver-01",
    kind: "segmentation",
    name: "Liver & Tumor Segmentation",
    actorId: "researcher-owner",
    idempotencyKey: "k-seg-3",
    operationName: "history.restore",
    bytes: segV1Bytes,
    mediaType: "application/octet-stream",
    assetRole: "mask-checkpoint",
    parentRevision: 2,
    restoredFrom: { id: segV1.revision.id, revision: segV1.revision.revision },
    spatial: sampleGrid().spatial,
    sources: [
      { id: volume.revision.id, revision: volume.revision.revision },
      { id: segV2.revision.id, revision: segV2.revision.revision },
    ],
    payload: {
      schemaVersion: SCHEMA_VERSION,
      kind: "segmentation",
      volumeRef: { id: volume.revision.id, revision: volume.revision.revision },
      restoreReason: "Revert accidental boundary over-expansion",
    },
  })

  // Formal Mesh & Measurement derived from segV2
  const mesh = store.putArtifact({
    projectId,
    artifactId: "mesh-liver-01",
    kind: "mesh",
    name: "Liver Formal Surface",
    actorId: "researcher-owner",
    idempotencyKey: "k-mesh-1",
    operationName: "spatial.reconstruct",
    bytes: Buffer.from("<VTKFile type='PolyData'/>", "utf8"),
    mediaType: "application/vnd.vtk.vtp+xml",
    assetRole: "surface-vtp",
    spatial: sampleGrid().spatial,
    sources: [{ id: segV2.revision.id, revision: segV2.revision.revision }],
    payload: {
      schemaVersion: SCHEMA_VERSION,
      kind: "mesh",
      segmentId: "seg-liver",
      sourceSegmentation: { id: segV2.revision.id, revision: segV2.revision.revision },
    },
  })

  const measurement = store.putArtifact({
    projectId,
    artifactId: "meas-vol-01",
    kind: "measurement",
    name: "Liver Volume Measurement",
    actorId: "researcher-owner",
    idempotencyKey: "k-meas-1",
    operationName: "spatial.volume",
    bytes: Buffer.from(JSON.stringify({ volumeMl: 1412.5 }), "utf8"),
    mediaType: "application/json",
    assetRole: "measurement-json",
    spatial: sampleGrid().spatial,
    sources: [{ id: segV2.revision.id, revision: segV2.revision.revision }],
    payload: {
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      sourceSegmentation: { id: segV2.revision.id, revision: segV2.revision.revision },
      volumeMl: 1412.5,
    },
  })

  // Entry Scene referencing volume, segmentation, mesh
  const scene = store.putArtifact({
    projectId,
    artifactId: "scene-entry-01",
    kind: "scene",
    name: "Primary Axial + 3D Review Scene",
    actorId: "researcher-owner",
    idempotencyKey: "k-scene-1",
    operationName: "scene.save",
    bytes: Buffer.from(JSON.stringify({ layout: "mpr-3d" }), "utf8"),
    mediaType: "application/json",
    assetRole: "scene-json",
    spatial: sampleGrid().spatial,
    sources: [
      { id: volume.revision.id, revision: volume.revision.revision },
      { id: segV2.revision.id, revision: segV2.revision.revision },
      { id: mesh.revision.id, revision: mesh.revision.revision },
    ],
    payload: {
      schemaVersion: SCHEMA_VERSION,
      kind: "scene",
      layout: "mpr-3d",
      viewports: [
        {
          volumeRef: { id: volume.revision.id, revision: volume.revision.revision },
          segmentationRef: { id: segV2.revision.id, revision: segV2.revision.revision },
          meshes: [{ id: mesh.revision.id, revision: mesh.revision.revision }],
        },
      ],
    },
  })

  // Draft + ValidationReport + ReviewRequest + Approval (approvedHead = seg-liver-01@2)
  const draft = store.createDraft({
    projectId,
    draftId: "draft-01",
    base: { id: segV1.revision.id, revision: segV1.revision.revision },
    actorId: "researcher-owner",
    idempotencyKey: "k-draft-1",
    inputHash: createHash("sha256").update("draft-1").digest("hex"),
  })
  // Advance draft head to segV2 via direct SQL update so review submission binds segV2
  const dbAccess = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
  dbAccess
    .prepare("UPDATE drafts SET head_revision = 2 WHERE draft_id = ?")
    .run(draft.draft.draftId)

  const validationId = "val-01"
  const candidateContentHash = segV2.revision.contentSha256
  store.saveValidationReport({
    schemaVersion: SCHEMA_VERSION,
    validationId,
    workspaceId: store.workspaceId,
    projectId,
    candidate: { id: segV2.revision.id, revision: segV2.revision.revision },
    contentHash: candidateContentHash,
    passed: true,
    verifiedAt: "2026-12-16T00:00:00.000Z",
    engineVersion: "0.1.0",
    checks: [
      {
        checkId: "chk-grid-01",
        kind: "spatial-grid",
        passed: true,
        message: "Grid matches reference CT.",
      },
    ],
  })

  const submittedReview = store.submitReviewRequest({
    projectId,
    draftId: draft.draft.draftId,
    expectedCandidate: { id: segV2.revision.id, revision: segV2.revision.revision },
    validationId,
    contentHash: candidateContentHash,
    comparisonBaseline: { id: segV1.revision.id, revision: segV1.revision.revision },
    summary: {
      changedSegmentCount: 1,
      totalSegmentCount: 1,
      totalAddedVoxels: 120,
      totalRemovedVoxels: 15,
      netDeltaVoxels: 105,
      netVolumeDeltaMm3: 105,
      netVolumeDeltaMl: 0.105,
      changedSlices: [0, 1],
      isEmptyDiff: false,
    },
    perSegmentDiffs: [
      {
        segmentId: "seg-liver",
        segmentNumber: 1,
        label: "Liver",
        unchanged: false,
        addedVoxels: 120,
        removedVoxels: 15,
        netDeltaVoxels: 105,
        voxelCountBefore: 1000,
        voxelCountAfter: 1105,
        volumeBeforeMm3: 1000,
        volumeAfterMm3: 1105,
        volumeDeltaMm3: 105,
        volumeDeltaMl: 0.105,
        changedSlices: [0, 1],
        changedBboxIjk: [0, 4, 0, 4, 0, 2],
        beforeDigestSha256: segV1.revision.contentSha256,
        afterDigestSha256: segV2.revision.contentSha256,
        beforeObjectDigestSha256: segV1.revision.contentSha256,
        afterObjectDigestSha256: segV2.revision.contentSha256,
      },
    ],
    reviewId: "rev-01",
    note: "Ready for clinician review",
    actorId: "researcher-owner",
    idempotencyKey: "k-review-submit-1",
    inputHash: createHash("sha256").update("review-submit-1").digest("hex"),
  })

  store.approveReviewRequest({
    projectId,
    reviewId: submittedReview.review.reviewId,
    expectedCandidate: { id: segV2.revision.id, revision: segV2.revision.revision },
    expectedBaseApproved: null,
    expectedContentHash: candidateContentHash,
    liveContentHash: candidateContentHash,
    validationId,
    explicitSelfReview: false,
    reason: "Verified hepatic vein margin",
    actorId: "clinician-reviewer",
    actorType: "human",
    idempotencyKey: "k-review-approve-1",
    inputHash: createHash("sha256").update("review-approve-1").digest("hex"),
  })

  // Spatial Comment + Observation Image Asset + Comment Grant (MUST BE STRIPPED) + Reply
  const obsBytes = Buffer.from("PNG-OBSERVATION-SLICE-BYTES-001", "utf8")
  const obsSrcPath = join(makeTempDir("ms54-obs-"), "obs.png")
  writeFileSync(obsSrcPath, obsBytes)
  const obsAsset = store.putDerivedObservationAsset({
    projectId,
    sourcePath: obsSrcPath,
    expectedSha256: createHash("sha256").update(obsBytes).digest("hex"),
    expectedByteLength: obsBytes.byteLength,
    mediaType: "image/png",
  })

  const comment = store.createComment({
    projectId,
    commentId: "cmt-01",
    volume: { id: volume.revision.id, revision: volume.revision.revision },
    target: { id: segV2.revision.id, revision: segV2.revision.revision },
    segmentIds: ["seg-liver"],
    frameId: "frame-lps-001",
    anchor: {
      kind: "point",
      pointLPS: [1.5, 2.0, 0.5],
      voxelIjk: [1, 2, 0],
      continuousVoxelIjk: [1.5, 2.0, 0.5],
      sliceIndex: 0,
      plane: "axial",
      matchedVoxelCount: 1,
      voxelSetSha256: createHash("sha256").update("1,2,0").digest("hex"),
    },
    observation: {
      observationId: "obs-01",
      imageAssetId: obsAsset.assetId,
      plane: "axial",
      sliceIndex: 0,
      widthPx: 4,
      heightPx: 4,
      pixelConvention: "zero-based pixel center",
      originLPS: [0, 0, 0],
      stepULPS: [1, 0, 0],
      stepVLPS: [0, 1, 0],
      frameId: "frame-lps-001",
    },
    message: "Check right portal vein bifurcation on slice 0",
    actorId: "researcher-owner",
    idempotencyKey: "k-cmt-1",
    inputHash: createHash("sha256").update("cmt-1").digest("hex"),
    buildOutput: (c) => ({ comment: c }),
  })

  const grant = store.createCommentGrant({
    projectId,
    commentId: comment.comment.commentId,
    grantId: "grant-live-01",
    deliveryId: "deliv-live-01",
    intent: "ask",
    targetSessionId: "sess-agent-live-9876",
    target: { id: segV2.revision.id, revision: segV2.revision.revision },
    baseApprovedAtGrant: { id: segV2.revision.id, revision: segV2.revision.revision },
    allowedSegments: ["seg-liver"],
    roiIjk: null,
    roiBoundsLPS: null,
    roiPolygon: null,
    allowedOperations: ["obs.imageSlice", "comment.reply"],
    allowMaskWrite: false,
    allowDraftCreate: false,
    allowSubmitReview: false,
    actorId: "researcher-owner",
    idempotencyKey: "k-grant-1",
    inputHash: createHash("sha256").update("grant-1").digest("hex"),
    buildOutput: (c, g, d) => ({ comment: c, grant: g, delivery: d }),
  })

  store.createCommentReply({
    projectId,
    commentId: comment.comment.commentId,
    replyId: "reply-01",
    grantId: grant.grant.grantId,
    deliveryId: grant.grant.deliveryId,
    sessionId: "sess-agent-live-9876",
    message: "Portal vein boundary is well separated from the lesion.",
    observationIds: ["obs-01"],
    evidenceRefs: [
      {
        kind: "observation",
        observationId: "obs-01",
        assetId: obsAsset.assetId,
      },
    ],
    candidate: { id: segV2.revision.id, revision: segV2.revision.revision },
    reviewId: submittedReview.review.reviewId,
    noChangeNeeded: true,
    actorId: "agent-assistant",
    idempotencyKey: "k-reply-1",
    inputHash: createHash("sha256").update("reply-1").digest("hex"),
    buildOutput: (r) => ({ reply: r }),
  })

  // Archived Research Run (MUST BE EXPORTED) + Unarchived Running Research Run (MUST BE STRIPPED)
  const completedRun = store.createResearchRun({
    projectId,
    runId: "run-archived-01",
    title: "Automated Volumetry Verification Run",
    question: "Confirm total liver volume across arterial CT",
    initiatorActorId: "researcher-owner",
    initiatorActorType: "human",
    inputRevisions: [
      {
        role: "input-volume",
        artifact: { id: volume.revision.id, revision: volume.revision.revision },
        kind: "volume",
        contentSha256: volume.revision.contentSha256,
        segmentIds: [],
      },
    ],
    commentId: comment.comment.commentId,
    deliveryId: null,
    commentGrantId: null,
    budget: { maxSteps: 20, maxObservations: 10, maxJobs: 5, maxDurationMs: 60_000 },
    idempotencyKey: "k-run-1",
    inputHash: createHash("sha256").update("run-1").digest("hex"),
    buildOutput: (r) => ({ run: r }),
  })
  store.recordResearchRunStep({
    projectId,
    runId: completedRun.run.runId,
    eventKind: "observation.recorded",
    stepId: "step-obs-1",
    parentStepId: null,
    operationId: "obs.imageSlice",
    operationVersion: "1.0.0",
    stepStatus: "succeeded",
    actorId: "agent-assistant",
    params: { plane: "axial", sliceIndex: 0 },
    inputs: [],
    outputs: [],
    receiptOperationId: null,
    jobId: null,
    reviewId: null,
    observationRef: {
      observationId: "obs-01",
      imageAssetId: obsAsset.assetId,
      plane: "axial",
      sliceIndex: 0,
      widthPx: 4,
      heightPx: 4,
      segmentIds: ["seg-liver"],
    },
    durationMs: 12,
    errorCode: null,
    errorMessage: null,
    idempotencyKey: "k-run-step-1",
    inputHash: createHash("sha256").update("run-step-1").digest("hex"),
    buildOutput: (e) => ({ event: e }),
  })
  store.completeResearchRun({
    projectId,
    runId: completedRun.run.runId,
    status: "completed",
    terminalReason: "Volumetry archived",
    actorId: "researcher-owner",
    idempotencyKey: "k-run-complete-1",
    inputHash: createHash("sha256").update("run-complete-1").digest("hex"),
    buildOutput: (r) => ({ run: r }),
  })
  const archivedRun = store.archiveResearchRun({
    projectId,
    runId: completedRun.run.runId,
    actorId: "researcher-owner",
    reason: "Archive evidence before project handoff",
    idempotencyKey: "k-run-archive-1",
    inputHash: createHash("sha256").update("run-archive-1").digest("hex"),
    buildOutput: (a) => ({ manifestRef: a.manifestRef, manifestSha256: a.manifestSha256 }),
  })

  // Unarchived in-flight run (MUST BE STRIPPED!)
  store.createResearchRun({
    projectId,
    runId: "run-inflight-02",
    title: "In-Flight Exploratory Run",
    question: null,
    initiatorActorId: "agent-assistant",
    initiatorActorType: "agent",
    inputRevisions: [],
    commentId: null,
    deliveryId: null,
    commentGrantId: null,
    budget: { maxSteps: 10, maxObservations: 5, maxJobs: 2, maxDurationMs: 30_000 },
    idempotencyKey: "k-run-2",
    inputHash: createHash("sha256").update("run-2").digest("hex"),
    buildOutput: (r) => ({ run: r }),
  })

  // Active in-flight job (MUST BE STRIPPED!)
  store.registerJob({
    jobId: "job-inflight-01",
    projectId,
    operationName: "spatial.reconstruct",
    status: "running",
  })

  return {
    study,
    volume,
    segV1,
    segV2,
    segV3,
    mesh,
    measurement,
    scene,
    submittedReview,
    comment,
    obsAsset,
    archivedRun,
  }
}

/**
 * In-memory push/pull async byte pipe connecting PaxTarStreamWriter directly to
 * scanPaxTarStream with backpressure so multi-GiB & 66k-entry tests execute with
 * O(1) RAM and ZERO disk footprint!
 */
function createStreamingPipe(maxBufferedChunks = 4): {
  sink: PaxTarSink
  iterable: AsyncIterable<Uint8Array>
} {
  const queue: Uint8Array[] = []
  let ended = false
  let error: unknown = null
  let pullResolve: (() => void) | null = null
  let pushResolve: (() => void) | null = null

  const wakePull = (): void => {
    if (pullResolve) {
      const r = pullResolve
      pullResolve = null
      r()
    }
  }
  const wakePush = (): void => {
    if (pushResolve) {
      const r = pushResolve
      pushResolve = null
      r()
    }
  }

  const sink: PaxTarSink = {
    async write(chunk: Uint8Array): Promise<void> {
      while (queue.length >= maxBufferedChunks && !ended) {
        await new Promise<void>((res) => {
          pushResolve = res
        })
      }
      if (ended) throw new Error("Pipe closed")
      // Copy small header blocks; for large reused caller buffers pass a fresh view/slice if needed
      queue.push(chunk)
      wakePull()
    },
    finish(): void {
      ended = true
      wakePull()
    },
    abort(): void {
      ended = true
      error = new Error("Aborted")
      wakePull()
      wakePush()
    },
  }

  const iterable: AsyncIterable<Uint8Array> = {
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (queue.length > 0) {
          const next = queue.shift()!
          wakePush()
          yield next
          continue
        }
        if (error) throw error
        if (ended) return
        await new Promise<void>((res) => {
          pullResolve = res
        })
      }
    },
  }

  return { sink, iterable }
}

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()?.close()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe("MS-54 (PROJ-02.a): Portable Project Snapshot, Streaming Export & Offline Verification", () => {
  it("AC1+AC2: exports full project closure with SHA-256 deduplication, strict redaction, licenses, and passes offline verification (and detects tampering)", async () => {
    const wsDir = makeTempDir("ms54-rich-")
    const store = WorkspaceStore.open({ workspaceDir: wsDir, workspaceId: "ws-ms54-rich" })
    openStores.push(store)

    const projectId = "proj-liver-01"
    const seeded = populateRichProject(store, projectId)
    const principal = makeOwnerPrincipal(store.workspaceId, projectId)

    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
    )

    const execRes = await registry.execute({
      operationId: "project.export",
      principal,
      workspaceId: store.workspaceId,
      projectId,
      idempotencyKey: "export-rich-001",
      input: { exportId: "exp-rich-001" },
    })
    expect(execRes.kind).toBe("job")
    if (execRes.kind !== "job") throw new Error("expected async job")
    await registry.waitForAllJobs()

    const job = store.getJob(execRes.response.jobId)
    expect(job?.status).toBe("succeeded")
    const output = ProjectExportOutputSchema.parse(job?.result)
    expect(output.format).toBe(PROJECT_PACKAGE_FORMAT_ID)
    expect(output.entrySceneRef).toEqual({
      id: seeded.scene.revision.id,
      revision: seeded.scene.revision.revision,
    })
    expect(output.entryScenePkgRef).toMatch(/^pkg:revision:/)

    // Verify redaction summary recorded stripped active job, unarchived run, delivery grant, local paths & secrets
    expect(output.redactionSummary.strippedActiveJobCount).toBeGreaterThanOrEqual(1)
    expect(output.redactionSummary.strippedUnarchivedRunCount).toBe(1)
    expect(output.redactionSummary.strippedDeliveryGrantCount).toBe(1)
    expect(output.redactionSummary.strippedSensitiveFieldCount).toBeGreaterThanOrEqual(4)
    expect(output.redactionSummary.strippedLocalPathCount).toBeGreaterThanOrEqual(2)

    // Verify zero local filesystem paths anywhere in public output
    expect(hasAnyLocalPath(output)).toBe(false)

    // Offline verification directly on the published .msproj.tar archive (no server needed!)
    const pkgLocation = store.getAssetDiskPath(output.packageAsset.assetId)
    expect(pkgLocation).not.toBeNull()
    const verified = await verifyProjectBundle(pkgLocation!.diskPath)
    expect(verified.report.ok).toBe(true)
    expect(verified.report.issues).toEqual([])
    expect(verified.report.archiveSha256).toBe(output.packageAsset.sha256)
    expect(verified.report.archiveByteLength).toBe(output.packageAsset.byteLength)
    expect(verified.report.manifestDigestSha256).toBe(output.manifestDigestSha256)

    const manifest = verified.manifest!
    expect(manifest.schemaVersion).toBe(1)
    expect(manifest.entryScenePkgRef).toBe(output.entryScenePkgRef)
    expect(manifest.artifacts.length).toBeGreaterThanOrEqual(7) // study, vol, seg, mesh, meas, scene, run-archive
    expect(manifest.revisions.length).toBeGreaterThanOrEqual(9) // incl. seg v1, v2, v3 (restoredFrom v1)
    expect(manifest.drafts.length).toBe(1)
    expect(manifest.sourceReviews.length).toBe(1)
    expect(manifest.sourceReviews[0].readOnlySourceProvenance).toBe(true)
    expect(manifest.sourceReviewEvents.length).toBeGreaterThanOrEqual(2) // submitted + approved
    expect(manifest.sourceApprovedHeads.length).toBe(1)
    expect(manifest.sourceApprovedHeads[0].sourceApprovedOnly).toBe(true)
    expect(manifest.comments.length).toBe(1)
    expect(manifest.comments[0].observationImageAssetPkgRef).toMatch(/^pkg:asset:/)
    expect(manifest.commentReplies.length).toBe(1)
    // Only the ARCHIVED run is included; in-flight unarchived run was stripped!
    expect(manifest.archivedResearchRuns.length).toBe(1)
    expect(manifest.archivedResearchRuns[0].sourceRunId).toBe("run-archived-01")
    expect(manifest.archivedResearchRuns[0].scriptStaticOnly).toBe(true)

    // Verify restore lineage & parent lineage resolved via pkgRef
    const segV3Entry = manifest.revisions.find(
      (r) => r.sourceArtifactId === "seg-liver-01" && r.sourceRevision === 3,
    )!
    const segV2Entry = manifest.revisions.find(
      (r) => r.sourceArtifactId === "seg-liver-01" && r.sourceRevision === 2,
    )!
    const segV1Entry = manifest.revisions.find(
      (r) => r.sourceArtifactId === "seg-liver-01" && r.sourceRevision === 1,
    )!
    expect(segV3Entry.parentRevisionPkgRef).toBe(segV2Entry.pkgRef)
    expect(segV3Entry.restoredFromPkgRef).toBe(segV1Entry.pkgRef)

    // Verify SHA-256 asset deduplication: segV1 and segV3 share the exact same single asset entry!
    const segV1AssetSha = segV1Entry.assetBindings[0].sha256
    const dedupAsset = manifest.assets.find((a) => a.sha256 === segV1AssetSha)!
    expect(dedupAsset.referencedBy).toContain(segV1Entry.pkgRef)
    expect(dedupAsset.referencedBy).toContain(segV3Entry.pkgRef)
    expect(manifest.assets.filter((a) => a.sha256 === segV1AssetSha)).toHaveLength(1)

    // Verify license & DICOM provenance preserved!
    const studyLic = manifest.licensesAndProvenance.find(
      (l) => l.sourceArtifactId === "study-liver-01",
    )!
    expect(studyLic.license).toBe("CC-BY-4.0")
    expect(studyLic.sourceCollection).toBe("HCC-TACE-Seg")
    expect(studyLic.studyInstanceUid).toBe("1.2.840.113619.2.55.3.1001")

    // Verify zero local paths or secrets anywhere in serialized manifest.json
    const manifestJsonText = JSON.stringify(manifest)
    expect(manifestJsonText).not.toContain("C:\\Users")
    expect(manifestJsonText).not.toContain("/Users/alice")
    expect(manifestJsonText).not.toContain("sk-live-secret")
    expect(manifestJsonText).not.toContain("ms_tok_supersecret")
    expect(manifestJsonText).not.toContain("sess-agent-live-9876")
    expect(manifestJsonText).not.toContain("sess-live-host-1234")
    expect(manifestJsonText).not.toContain("run-inflight-02")
    expect(manifestJsonText).not.toContain("job-inflight-01")

    // Verify temporary export retention pins were released cleanly
    const dbCheck = (store as unknown as { db: { prepare: (sql: string) => { get: (...args: unknown[]) => { cnt: number } } } }).db
    const lingeringPins = dbCheck
      .prepare("SELECT COUNT(*) AS cnt FROM asset_retention_pins WHERE retention_policy LIKE 'export-snapshot:%'")
      .get()
    expect(lingeringPins.cnt).toBe(0)

    // Negative offline verifier checks:
    // (a) Tamper with an asset byte in a copy of the archive -> ASSET_SHA256_MISMATCH
    const tamperedPath = join(makeTempDir("ms54-tamper-"), "tampered.msproj.tar")
    const rawTar = Buffer.from(readFileSync(pkgLocation!.diskPath))
    const payloadOffset = rawTar.indexOf(Buffer.from("DICOM-RAW-SLICE", "utf8"))
    expect(payloadOffset).toBeGreaterThan(0)
    rawTar[payloadOffset] ^= 0xff
    writeFileSync(tamperedPath, rawTar)
    const tamperedVerify = await verifyProjectBundle(tamperedPath)
    expect(tamperedVerify.report.ok).toBe(false)
    expect(
      tamperedVerify.report.issues.some(
        (i) => i.code === "ASSET_SHA256_MISMATCH",
      ),
    ).toBe(true)

    // (b) Tamper manifest object directly -> dangling ref, cycle, leaked path, secret, unsupported schemaVersion
    const archiveFiles = [
      {
        path: PROJECT_PACKAGE_MANIFEST_PATH,
        sha256: output.manifestAsset.sha256,
        byteLength: output.manifestAsset.byteLength,
      },
      ...manifest.assets.map((a) => ({
        path: a.archivePath,
        sha256: a.sha256,
        byteLength: a.byteLength,
      })),
    ]
    const badManifest = structuredClone(manifest) as unknown as Record<string, unknown>
    badManifest.entryScenePkgRef = "pkg:revision:999999"
    const badReport = verifyProjectBundleManifest({
      rawManifest: badManifest,
      archiveFiles,
      archiveSha256: output.packageAsset.sha256,
      archiveByteLength: output.packageAsset.byteLength,
      createSha256: createNodeSha256Hasher,
    })
    expect(badReport.ok).toBe(false)
    expect(badReport.issues.some((i) => i.code === "MANIFEST_DIGEST_MISMATCH")).toBe(true)
    expect(badReport.issues.some((i) => i.code === "DANGLING_PKG_REF")).toBe(true)

    // (c) Cyclic revision graph detection
    const cyclicManifest = structuredClone(manifest)
    cyclicManifest.revisions[0].parentRevisionPkgRef = cyclicManifest.revisions[0].pkgRef
    const cyclicReport = verifyProjectBundleManifest({
      rawManifest: cyclicManifest,
      archiveFiles,
      archiveSha256: output.packageAsset.sha256,
      archiveByteLength: output.packageAsset.byteLength,
      createSha256: createNodeSha256Hasher,
    })
    expect(cyclicReport.ok).toBe(false)
    expect(cyclicReport.issues.some((i) => i.code === "REVISION_GRAPH_CYCLE")).toBe(true)

    // (d) Leaked local path + secret + in-flight job detection
    const leakedManifest = structuredClone(manifest) as unknown as Record<string, unknown>
    leakedManifest.leakedNote = "D:\\Users\\secret\\patient.dcm"
    leakedManifest.apiKey = "sk-leaked-12345678901234567890"
    leakedManifest.activeJob = { jobId: "job-999", status: "running" }
    const leakedReport = verifyProjectBundleManifest({
      rawManifest: leakedManifest,
      archiveFiles,
      archiveSha256: output.packageAsset.sha256,
      archiveByteLength: output.packageAsset.byteLength,
      createSha256: createNodeSha256Hasher,
    })
    expect(leakedReport.ok).toBe(false)
    expect(leakedReport.issues.some((i) => i.code === "LOCAL_PATH_LEAKED")).toBe(true)
    expect(leakedReport.issues.some((i) => i.code === "REDACTED_FIELD_LEAKED")).toBe(true)
    expect(leakedReport.issues.some((i) => i.code === "INFLIGHT_JOB_LEAKED")).toBe(true)

    // (e) Unsupported schemaVersion rejection
    const futureManifest = { ...structuredClone(manifest), schemaVersion: 99 }
    const futureReport = verifyProjectBundleManifest({
      rawManifest: futureManifest,
      archiveFiles,
      archiveSha256: output.packageAsset.sha256,
      archiveByteLength: output.packageAsset.byteLength,
      createSha256: createNodeSha256Hasher,
    })
    expect(futureReport.ok).toBe(false)
    expect(futureReport.issues.some((i) => i.code === "UNSUPPORTED_SCHEMA_VERSION")).toBe(true)
  })

  it("AC2: isolates concurrent edits into next snapshot (snapshot1 vs snapshot2 diff) AND protects active snapshot assets from concurrent store.gc()", async () => {
    const wsDir = makeTempDir("ms54-conc-")
    const store = WorkspaceStore.open({ workspaceDir: wsDir, workspaceId: "ws-ms54-conc" })
    openStores.push(store)

    const projectId = "proj-conc-01"
    const seeded = populateRichProject(store, projectId)
    const principal = makeOwnerPrincipal(store.workspaceId, projectId)

    let gcProtectedByRetentionDuringExport = 0
    let gcOrphansRemovedDuringExport = 0
    let pinnedCountObserved = 0
    let concurrentMutationDone = false

    let activeFaultHooks: ProjectExportFaultHooks | undefined = {
      onSnapshotFrozen: async ({ pinnedAssetIds }) => {
        pinnedCountObserved = pinnedAssetIds.length

        // 1. Drop an unreferenced orphan file into CAS to verify gc() really runs
        const orphanSha = createHash("sha256").update("true-orphan-bytes").digest("hex")
        const orphanPath = assetDiskPath(store.paths.rootDir, orphanSha)
        const orphanDir = join(orphanPath, "..")
        const { mkdirSync } = await import("node:fs")
        mkdirSync(orphanDir, { recursive: true })
        writeFileSync(orphanPath, Buffer.from("true-orphan-bytes"))

        // 2. Run concurrent store.gc() while export snapshot1 is actively pinned!
        const gcReport = store.gc({ dryRun: false })
        gcProtectedByRetentionDuringExport = gcReport.protectedByRetentionPinsCount
        gcOrphansRemovedDuringExport = gcReport.orphanAssetsRemovedCount

        // 3. Another client concurrently edits the project AFTER snapshot1 froze!
        store.putArtifact({
          projectId,
          artifactId: "seg-liver-01",
          kind: "segmentation",
          name: "Liver & Tumor Segmentation",
          actorId: "collaborator-b",
          idempotencyKey: "k-conc-seg-4",
          operationName: "annotation.applyStroke",
          bytes: Buffer.from("SEG-MASK-V4-CONCURRENT-EDIT-DURING-EXPORT", "utf8"),
          mediaType: "application/octet-stream",
          assetRole: "mask-checkpoint",
          parentRevision: 3,
          spatial: sampleGrid().spatial,
          sources: [{ id: seeded.volume.revision.id, revision: seeded.volume.revision.revision }],
          payload: {
            schemaVersion: SCHEMA_VERSION,
            kind: "segmentation",
            volumeRef: { id: seeded.volume.revision.id, revision: seeded.volume.revision.revision },
            note: "Concurrent edit during snapshot1 export",
          },
        })

        store.putArtifact({
          projectId,
          artifactId: "scene-entry-01",
          kind: "scene",
          name: "Updated Entry Scene v2",
          actorId: "collaborator-b",
          idempotencyKey: "k-conc-scene-2",
          operationName: "scene.save",
          bytes: Buffer.from(JSON.stringify({ layout: "quad-view-v2" }), "utf8"),
          mediaType: "application/json",
          assetRole: "scene-json",
          parentRevision: 1,
          spatial: sampleGrid().spatial,
          sources: [
            { id: seeded.volume.revision.id, revision: seeded.volume.revision.revision },
            { id: "seg-liver-01", revision: 4 },
          ],
          payload: {
            schemaVersion: SCHEMA_VERSION,
            kind: "scene",
            layout: "quad-view-v2",
          },
        })

        store.createComment({
          projectId,
          commentId: "cmt-conc-02",
          volume: { id: seeded.volume.revision.id, revision: seeded.volume.revision.revision },
          target: { id: "seg-liver-01", revision: 4 },
          segmentIds: ["seg-liver"],
          frameId: "frame-lps-001",
          anchor: {
            kind: "point",
            pointLPS: [3.0, 3.0, 1.0],
            voxelIjk: [3, 3, 1],
            continuousVoxelIjk: [3.0, 3.0, 1.0],
            sliceIndex: 1,
            plane: "axial",
            matchedVoxelCount: 1,
            voxelSetSha256: createHash("sha256").update("3,3,1").digest("hex"),
          },
          observation: null,
          message: "Concurrent comment added after snapshot1 froze",
          actorId: "collaborator-b",
          idempotencyKey: "k-conc-cmt-2",
          inputHash: createHash("sha256").update("conc-cmt-2").digest("hex"),
          buildOutput: (c) => ({ comment: c }),
        })

        concurrentMutationDone = true
      },
    }

    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      { getProjectExportFaultHooks: () => activeFaultHooks },
    )

    // Execute Snapshot 1
    const snap1Exec = await registry.execute({
      operationId: "project.export",
      principal,
      workspaceId: store.workspaceId,
      projectId,
      idempotencyKey: "export-snap-1",
      input: { exportId: "exp-snap-1" },
    })
    expect(snap1Exec.kind).toBe("job")
    if (snap1Exec.kind !== "job") throw new Error("expected async job")
    await registry.waitForAllJobs()
    const snap1Job = store.getJob(snap1Exec.response.jobId)!
    expect(snap1Job.status).toBe("succeeded")
    expect(concurrentMutationDone).toBe(true)
    expect(pinnedCountObserved).toBeGreaterThan(0)
    expect(gcProtectedByRetentionDuringExport).toBeGreaterThanOrEqual(pinnedCountObserved)
    expect(gcOrphansRemovedDuringExport).toBe(1)

    const snap1Out = ProjectExportOutputSchema.parse(snap1Job.result)
    const snap1Verified = await verifyProjectBundle(
      store.getAssetDiskPath(snap1Out.packageAsset.assetId)!.diskPath,
    )
    expect(snap1Verified.report.ok).toBe(true)

    // Execute Snapshot 2 (without pause hook)
    activeFaultHooks = undefined
    const snap2Exec = await registry.execute({
      operationId: "project.export",
      principal,
      workspaceId: store.workspaceId,
      projectId,
      idempotencyKey: "export-snap-2",
      input: { exportId: "exp-snap-2" },
    })
    expect(snap2Exec.kind).toBe("job")
    if (snap2Exec.kind !== "job") throw new Error("expected async job")
    await registry.waitForAllJobs()
    const snap2Job = store.getJob(snap2Exec.response.jobId)!
    expect(snap2Job.status).toBe("succeeded")
    const snap2Out = ProjectExportOutputSchema.parse(snap2Job.result)
    const snap2Verified = await verifyProjectBundle(
      store.getAssetDiskPath(snap2Out.packageAsset.assetId)!.diskPath,
    )
    expect(snap2Verified.report.ok).toBe(true)

    // Snapshot1 vs Snapshot2 ref diff!
    const snap1Revs = new Set(
      snap1Verified.manifest!.revisions.map((r) => `${r.sourceArtifactId}@${r.sourceRevision}`),
    )
    const snap2Revs = new Set(
      snap2Verified.manifest!.revisions.map((r) => `${r.sourceArtifactId}@${r.sourceRevision}`),
    )
    const addedInSnap2 = [...snap2Revs].filter((ref) => !snap1Revs.has(ref)).sort()

    // Snapshot1 MUST NOT contain the concurrent edits!
    expect(snap1Revs.has("seg-liver-01@4")).toBe(false)
    expect(snap1Revs.has("scene-entry-01@2")).toBe(false)
    expect(snap1Out.entrySceneRef).toEqual({ id: "scene-entry-01", revision: 1 })
    expect(snap1Verified.manifest!.comments.map((c) => c.sourceCommentId)).toEqual(["cmt-01"])

    // Snapshot2 MUST contain ALL of snapshot1 PLUS the concurrent edits!
    expect(addedInSnap2).toEqual(["scene-entry-01@2", "seg-liver-01@4"])
    expect(snap2Out.entrySceneRef).toEqual({ id: "scene-entry-01", revision: 2 })
    expect(snap2Verified.manifest!.comments.map((c) => c.sourceCommentId)).toEqual([
      "cmt-01",
      "cmt-conc-02",
    ])
  })

  it("AC3: fails closed with 0 residual files on missing dependency, maxOutputBytes / disk capacity limit, mid-stream ENOSPC, and mid-stream abort", async () => {
    const wsDir = makeTempDir("ms54-fail-")
    const store = WorkspaceStore.open({ workspaceDir: wsDir, workspaceId: "ws-ms54-fail" })
    openStores.push(store)

    const projectId = "proj-fail-01"
    const seeded = populateRichProject(store, projectId)
    const principal = makeOwnerPrincipal(store.workspaceId, projectId)

    let faults: ProjectExportFaultHooks | undefined
    const registry = registerDefaultCoreOperations(
      new OperationRegistry({ resolveStore: () => store }),
      { getProjectExportFaultHooks: () => faults },
    )

    const assertZeroResidualArtifacts = (exportId: string): void => {
      const exportsEntries = readdirSync(store.paths.exportsDir).filter(
        (name) => name !== "_index",
      )
      expect(exportsEntries).toEqual([])
      expect(store.getProjectExportRecord(exportId)).toBeNull()
      const stagingEntries = readdirSync(store.paths.stagingRootDir)
      expect(stagingEntries).toEqual([])
      const dbCheck = (store as unknown as { db: { prepare: (sql: string) => { get: () => { cnt: number } } } }).db
      const pins = dbCheck
        .prepare("SELECT COUNT(*) AS cnt FROM asset_retention_pins WHERE retention_policy LIKE 'export-snapshot:%'")
        .get()
      expect(pins.cnt).toBe(0)
    }

    // 1. Capacity limit via maxOutputBytes
    const capRes = await registry.execute({
      operationId: "project.export",
      principal,
      workspaceId: store.workspaceId,
      projectId,
      idempotencyKey: "fail-cap-1",
      input: { exportId: "exp-fail-cap", maxOutputBytes: 256 },
    })
    if (capRes.kind !== "job") throw new Error("expected async job")
    await registry.waitForAllJobs()
    const capJob = store.getJob(capRes.response.jobId)!
    expect(capJob.status).toBe("failed")
    expect(capJob.error?.code).toBe("INSUFFICIENT_EXPORT_CAPACITY")
    expect(Number(capJob.error?.details?.requiredBytes)).toBeGreaterThan(256)
    expect(Number(capJob.error?.details?.availableBytes)).toBe(256)
    assertZeroResidualArtifacts("exp-fail-cap")

    // 2. Disk capacity limit via availableDiskBytesOverride
    faults = { availableDiskBytesOverride: 64 }
    const diskRes = await registry.execute({
      operationId: "project.export",
      principal,
      workspaceId: store.workspaceId,
      projectId,
      idempotencyKey: "fail-disk-1",
      input: { exportId: "exp-fail-disk" },
    })
    if (diskRes.kind !== "job") throw new Error("expected async job")
    await registry.waitForAllJobs()
    const diskJob = store.getJob(diskRes.response.jobId)!
    expect(diskJob.status).toBe("failed")
    expect(diskJob.error?.code).toBe("INSUFFICIENT_EXPORT_CAPACITY")
    assertZeroResidualArtifacts("exp-fail-disk")

    // 3. Mid-stream ENOSPC after 512 bytes
    faults = { simulateEnospc: true, enospcAfterBytes: 512 }
    const enospcRes = await registry.execute({
      operationId: "project.export",
      principal,
      workspaceId: store.workspaceId,
      projectId,
      idempotencyKey: "fail-enospc-1",
      input: { exportId: "exp-fail-enospc" },
    })
    if (enospcRes.kind !== "job") throw new Error("expected async job")
    await registry.waitForAllJobs()
    const enospcJob = store.getJob(enospcRes.response.jobId)!
    expect(enospcJob.status).toBe("failed")
    expect(enospcJob.error?.code).toBe("INSUFFICIENT_EXPORT_CAPACITY")
    assertZeroResidualArtifacts("exp-fail-enospc")

    // 4. Mid-stream abort after 512 bytes
    faults = { abortAfterBytes: 512 }
    const abortRes = await registry.execute({
      operationId: "project.export",
      principal,
      workspaceId: store.workspaceId,
      projectId,
      idempotencyKey: "fail-abort-1",
      input: { exportId: "exp-fail-abort" },
    })
    if (abortRes.kind !== "job") throw new Error("expected async job")
    await registry.waitForAllJobs()
    const abortJob = store.getJob(abortRes.response.jobId)!
    expect(abortJob.status).toBe("failed")
    expect(abortJob.error?.code).toBe("CANCELLED")
    assertZeroResidualArtifacts("exp-fail-abort")

    // 5. Missing dependency (delete an immutable asset on disk) -> MISSING_EXPORT_DEPENDENCY
    faults = undefined
    const missingAssetDisk = assetDiskPath(
      store.paths.rootDir,
      seeded.mesh.revision.assets[0].sha256,
    )
    expect(existsSync(missingAssetDisk)).toBe(true)
    unlinkSync(missingAssetDisk)

    const missingRes = await registry.execute({
      operationId: "project.export",
      principal,
      workspaceId: store.workspaceId,
      projectId,
      idempotencyKey: "fail-missing-1",
      input: { exportId: "exp-fail-missing" },
    })
    if (missingRes.kind !== "job") throw new Error("expected async job")
    await registry.waitForAllJobs()
    const missingJob = store.getJob(missingRes.response.jobId)!
    expect(missingJob.status).toBe("failed")
    expect(missingJob.error?.code).toBe("MISSING_EXPORT_DEPENDENCY")
    assertZeroResidualArtifacts("exp-fail-missing")

    // 6. Startup crash hygiene: orphaned export-snapshot:* retention pins swept cleanly on recovery
    store.captureProjectExportSnapshot({ projectId, exportId: "exp-crashed-01" })
    const dbCheck = (store as unknown as { db: { prepare: (sql: string) => { get: () => { cnt: number } } } }).db
    expect(
      dbCheck
        .prepare("SELECT COUNT(*) AS cnt FROM asset_retention_pins WHERE retention_policy = 'export-snapshot:exp-crashed-01'")
        .get().cnt,
    ).toBeGreaterThan(0)
    store.recoverInterruptedJobs()
    expect(
      dbCheck
        .prepare("SELECT COUNT(*) AS cnt FROM asset_retention_pins WHERE retention_policy LIKE 'export-snapshot:%'")
        .get().cnt,
    ).toBe(0)
  })

  it(
    "AC3+AC4 Scale (> 4 GiB): streams a 4.2 GiB synthetic payload through PAX TAR writer & reader in O(1) memory with exact SHA-256 parity and capacity guard",
    async () => {
      // 4.2 GiB = 4,509,715,660 bytes (strictly > 0x1_0000_0000 4 GiB ZIP limit)
      const TARGET_BYTES = 4_509_715_660
      const CHUNK_BYTES = 4 * 1024 * 1024 // 4 MiB reusable buffer -> O(1) RAM!
      const reusableChunk = Buffer.alloc(CHUNK_BYTES, 0x5a)
      // Mix deterministic non-uniform pattern into start/end of buffer
      reusableChunk.write("MS54-4.2GIB-STREAM-PAYLOAD-VERIFY", 0, "ascii")

      async function* generate4Point2GiB(): AsyncGenerator<Uint8Array> {
        let remaining = TARGET_BYTES
        while (remaining > 0) {
          const take = Math.min(CHUNK_BYTES, remaining)
          remaining -= take
          yield take === CHUNK_BYTES
            ? reusableChunk
            : reusableChunk.subarray(0, take)
        }
      }

      const rssBeforeMb = process.memoryUsage().rss / (1024 * 1024)
      let peakRssMb = rssBeforeMb

      const { sink, iterable } = createStreamingPipe(2)
      const writer = new PaxTarStreamWriter({
        sink,
        defaultMtimeSeconds: 1_765_872_000,
      })

      let scannedEntry: {
        path: string
        byteLength: number
        sha256: string
        usedPaxSize: boolean
      } | null = null

      const scanPromise = scanPaxTarStream(iterable, {
        createSha256: createNodeSha256Hasher,
        retainEntries: false,
        onEntry: (entry) => {
          scannedEntry = {
            path: entry.path,
            byteLength: entry.byteLength,
            sha256: entry.sha256,
            usedPaxSize: entry.usedPaxSize,
          }
          const nowRss = process.memoryUsage().rss / (1024 * 1024)
          if (nowRss > peakRssMb) peakRssMb = nowRss
        },
      })

      const t0 = performance.now()
      const writeEntry = await writer.addStreamEntry({
        path: "assets/sha256/00/00/synthetic-4point2-gib-volume.bin",
        byteLength: TARGET_BYTES,
        stream: generate4Point2GiB(),
      })
      const finalized = await writer.finalize()
      const scanned = await scanPromise
      const elapsedMs = Math.round(performance.now() - t0)
      const rssAfterMb = process.memoryUsage().rss / (1024 * 1024)
      peakRssMb = Math.max(peakRssMb, rssAfterMb)
      const rssDeltaMb = peakRssMb - rssBeforeMb

      expect(writeEntry.usedPaxHeader).toBe(true)
      expect(writeEntry.byteLength).toBe(TARGET_BYTES)
      expect(scanned.ok).toBe(true)
      expect(scanned.issues).toEqual([])
      expect(scanned.entryCount).toBe(1)
      expect(scanned.archiveSha256).toBe(finalized.archiveSha256)
      expect(scanned.archiveByteLength).toBe(finalized.totalBytesWritten)
      expect(scannedEntry).not.toBeNull()
      expect(scannedEntry!.usedPaxSize).toBe(true)
      expect(scannedEntry!.byteLength).toBe(TARGET_BYTES)
      expect(scannedEntry!.sha256).toBe(writeEntry.sha256)
      // Streaming RSS delta must stay tightly bounded (far below 4.2 GiB!)
      expect(rssDeltaMb).toBeLessThan(200)

      // Also verify capacity limit fails fast on a > 4 GiB payload without streaming all 4.2 GiB!
      const capWriter = new PaxTarStreamWriter({
        sink: { write() {} },
        maxOutputBytes: 16 * 1024 * 1024, // 16 MiB cap
      })
      await expect(
        capWriter.addStreamEntry({
          path: "assets/sha256/00/00/over-budget.bin",
          byteLength: TARGET_BYTES,
          stream: generate4Point2GiB(),
        }),
      ).rejects.toMatchObject({ code: "INSUFFICIENT_EXPORT_CAPACITY" })

      // Record timing for diagnostics
      expect(elapsedMs).toBeGreaterThanOrEqual(0)
    },
    120_000,
  )

  it(
    "AC3+AC4 Scale (> 65,535 entries): streams 66,000 distinct entries through PAX TAR writer & reader with zero 16-bit overflow and bounded RSS",
    async () => {
      const ENTRY_COUNT = 66_000 // Exceeds standard ZIP 65,535 16-bit entry limit!
      const rssBeforeMb = process.memoryUsage().rss / (1024 * 1024)
      let peakRssMb = rssBeforeMb

      const { sink, iterable } = createStreamingPipe(16)
      const writer = new PaxTarStreamWriter({
        sink,
        defaultMtimeSeconds: 1_765_872_000,
      })

      let firstPath = ""
      let lastPath = ""
      let observedCount = 0

      const scanPromise = scanPaxTarStream(iterable, {
        createSha256: createNodeSha256Hasher,
        retainEntries: false,
        onEntry: (entry) => {
          observedCount += 1
          if (observedCount === 1) firstPath = entry.path
          lastPath = entry.path
          if (observedCount % 10_000 === 0) {
            const nowRss = process.memoryUsage().rss / (1024 * 1024)
            if (nowRss > peakRssMb) peakRssMb = nowRss
          }
        },
      })

      const payload = Buffer.from("slice-meta", "utf8")
      for (let i = 0; i < ENTRY_COUNT; i += 1) {
        const idx = String(i).padStart(6, "0")
        await writer.addBufferEntry({
          path: `assets/slices/s-${idx}.bin`,
          bytes: payload,
        })
      }
      const finalized = await writer.finalize()
      const scanned = await scanPromise
      const rssDeltaMb = Math.max(peakRssMb, process.memoryUsage().rss / (1024 * 1024)) - rssBeforeMb

      expect(finalized.entryCount).toBe(ENTRY_COUNT)
      expect(scanned.ok).toBe(true)
      expect(scanned.issues).toEqual([])
      expect(scanned.entryCount).toBe(ENTRY_COUNT)
      expect(observedCount).toBe(ENTRY_COUNT)
      expect(firstPath).toBe("assets/slices/s-000000.bin")
      expect(lastPath).toBe("assets/slices/s-065999.bin")
      expect(scanned.archiveSha256).toBe(finalized.archiveSha256)
      expect(scanned.archiveByteLength).toBe(finalized.totalBytesWritten)
      expect(rssDeltaMb).toBeLessThan(200)
    },
    120_000,
  )
})
