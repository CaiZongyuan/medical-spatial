import { createHash } from "node:crypto"
import { unlinkSync, writeFileSync } from "node:fs"
import {
  type ArtifactRef,
  MeasurementPayloadSchema,
  type RegularGrid,
  type ResearchRunManifestPayload,
  SCHEMA_VERSION,
  SPATIAL_VOLUME_ALGORITHM_ID,
  SPATIAL_VOLUME_ALGORITHM_VERSION,
  SPATIAL_VOLUME_DEFINITION,
} from "@medical-spatial/contracts"
import { sha256CanonicalJson } from "./canonical.js"
import { CORE_ENGINE_VERSION, type WorkspaceStore } from "./store.js"

/**
 * Minimal deterministic 2x2 lossless PNG bytes (public-safe, zero external dependencies).
 * Used for portable run-archive handoff fixtures shared with MS-40, MS-54, and MS-64.
 */
const PORTABLE_2X2_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR4nGP4z8DAwMDAxAAABQUBATf1zK4AAAAASUVORK5CYII="

export function createPortableObservationPngBytes(): Uint8Array {
  return new Uint8Array(Buffer.from(PORTABLE_2X2_PNG_BASE64, "base64"))
}

function makePortableGrid(frameId: string): RegularGrid {
  return {
    schemaVersion: SCHEMA_VERSION,
    spatial: {
      kind: "patient",
      frameId,
      coordinateSystem: "LPS",
      unit: "mm",
    },
    dimensionsXYZ: [16, 16, 8],
    voxelToWorld: [
      1, 0, 0, -8,
      0, 1, 0, -8,
      0, 0, 2, -8,
      0, 0, 0, 1,
    ],
    storageOrder: "x-fastest",
    dtype: "int16",
  }
}

export interface CompleteRunArchiveFixtureResult {
  readonly projectId: string
  readonly runId: string
  readonly volumeRef: ArtifactRef
  readonly segmentationRef: ArtifactRef
  readonly measurementRef: ArtifactRef
  readonly reviewId: string
  readonly observationId: string
  readonly observationSourceAssetId: string
  readonly pinnedObservationAssetId: string
  readonly manifestV1Ref: ArtifactRef
  readonly manifestV2Ref: ArtifactRef
  readonly manifestV1: ResearchRunManifestPayload
  readonly manifestV2: ResearchRunManifestPayload
}

/**
 * Seeds a complete, portable MS-39 Research Run archive fixture into a WorkspaceStore:
 * - Volume + Segmentation + Derived Observation PNG + Deterministic Measurement + Pending Review
 * - Archive manifest @1 (sequenceRange 1..5, review pending, observation PNG promoted & retention-protected)
 * - Late human review approval -> appends monotonic review.verdict_linked (seq=6) & publishes manifest @2 (1..6)
 * - Safe for downstream handoff to MS-40, MS-54, and MS-64 with zero local paths or secrets.
 */
export function seedCompleteRunArchiveFixture(params: {
  readonly store: WorkspaceStore
  readonly projectId?: string
  readonly runId?: string
  readonly suffix?: string
}): CompleteRunArchiveFixtureResult {
  const { store } = params
  const suffix = params.suffix ?? "fixture-complete"
  const projectId = params.projectId ?? `proj-${suffix}`
  const runId = params.runId ?? `run-${suffix}`

  if (!store.getProject(projectId)) {
    store.createProject({
      projectId,
      name: `Portable Archive Fixture ${suffix}`,
    })
  }

  const grid = makePortableGrid(`frame-${suffix}`)
  const volPut = store.putVolume({
    projectId,
    artifactId: `vol-${suffix}`,
    name: `CT ${suffix}`,
    actorId: "clinician-fixture",
    idempotencyKey: `k-vol-${suffix}`,
    grid,
    bytes: new Uint8Array(16 * 16 * 8 * 2),
  })
  const volumeRef: ArtifactRef = {
    id: volPut.revision.id,
    revision: volPut.revision.revision,
  }

  const segGrid: RegularGrid = { ...grid, dtype: "uint8" }
  const [nx, ny, nz] = segGrid.dimensionsXYZ
  const emptySliceToken = createHash("sha256")
    .update(`empty-slice\0${ny}x${nx}`, "ascii")
    .digest("hex")
  const emptySliceDigests = Array.from({ length: nz }, () => emptySliceToken)
  const emptyLogicalMaskSha256 = sha256CanonicalJson({
    dimensionsXYZ: [nx, ny, nz],
    sliceDigests: emptySliceDigests,
    version: 1,
  })
  const dummyMask = new TextEncoder().encode(`MASK-${suffix}`)
  const dummySha = emptyLogicalMaskSha256
  const makeSegEntry = (segId: string, num: number, label: string) => ({
    segmentId: segId,
    segmentNumber: num,
    label,
    voxelCount: 0,
    volumeMm3: 0,
    volumeMl: 0,
    bboxIjk: null,
    nonEmptySlices: [],
    nonEmptySliceCount: 0,
    sliceDigestsSha256: emptySliceDigests,
    logicalMaskSha256: emptyLogicalMaskSha256,
    objectDigestSha256: emptyLogicalMaskSha256,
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
      logicalMaskSha256: emptyLogicalMaskSha256,
      payloadByteLength: 0,
      indexByteLength: 0,
      chunks: [],
    },
    checkpointAssetId: null,
    checkpointAsset: null,
    referencedFrameCount: 0,
    zeroFilledSliceCount: nz,
    sourceFrameCount: nz,
    sourceSopReferences: [],
  })

  const segPut = store.putArtifact({
    projectId,
    artifactId: `seg-${suffix}`,
    kind: "segmentation",
    name: `Seg ${suffix}`,
    actorId: "clinician-fixture",
    idempotencyKey: `k-seg-${suffix}`,
    operationName: "segmentation.import",
    mediaType: "application/octet-stream",
    assetRole: "mask-checkpoint",
    bytes: dummyMask,
    sources: [volumeRef],
    spatial: grid.spatial,
    payload: {
      schemaVersion: SCHEMA_VERSION,
      kind: "segmentation",
      targetVolume: volumeRef,
      grid: segGrid,
      regularGrid: segGrid,
      overlapPolicy: "allow-overlap",
      approvedHead: null,
      referenceStatus: "unapproved-reference",
      sourceSeg: null,
      segmentCount: 1,
      segments: [makeSegEntry("seg-tumor", 1, "Tumor")],
      overlapSummary: [],
      contentDigestSha256: dummySha,
      segmentationLogicalDigestSha256: dummySha,
    },
  })
  const segmentationRef: ArtifactRef = {
    id: segPut.revision.id,
    revision: segPut.revision.revision,
  }

  // Deterministic volume measurement artifact
  const measPayload = MeasurementPayloadSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    kind: "measurement",
    measurementKind: "spatial.volume",
    sourceSegmentation: segmentationRef,
    sourceSegmentationContentSha256: segPut.revision.contentSha256,
    sourceSegmentationLogicalDigestSha256: dummySha,
    grid: segGrid,
    algorithmId: SPATIAL_VOLUME_ALGORITHM_ID,
    algorithmVersion: SPATIAL_VOLUME_ALGORITHM_VERSION,
    definition: SPATIAL_VOLUME_DEFINITION,
    toleranceMm3: 1e-6,
    overlapPolicy: "independent-per-segment",
    affineDeterminant: 2,
    voxelVolumeMm3: 2,
    segments: [
      {
        segmentId: "seg-tumor",
        segmentNumber: 1,
        label: "Tumor",
        voxelCount: 0,
        voxelVolumeMm3: 2,
        affineDeterminant: 2,
        volumeMm3: 0,
        volumeMl: 0,
        bboxIjk: null,
        isEmpty: true,
        sourceCheckpointAssetId: null,
        sourceLogicalMaskSha256: emptyLogicalMaskSha256,
      },
    ],
    totalMeasuredSegments: 1,
    computedAt: new Date().toISOString(),
  })
  const measBytes = new TextEncoder().encode(JSON.stringify(measPayload))
  const measPut = store.putArtifact({
    projectId,
    artifactId: `meas-${suffix}`,
    kind: "measurement",
    name: `Volume ${suffix}`,
    actorId: "agent-fixture",
    idempotencyKey: `k-meas-${suffix}`,
    operationName: "spatial.volume",
    mediaType: "application/json",
    assetRole: "measurement-report",
    bytes: measBytes,
    sources: [segmentationRef],
    spatial: grid.spatial,
    payload: measPayload,
  })
  const measurementRef: ArtifactRef = {
    id: measPut.revision.id,
    revision: measPut.revision.revision,
  }

  // Ephemeral derived observation PNG in cache/derived (will be promoted to CAS on run.archive)
  const pngBytes = createPortableObservationPngBytes()
  const pngSha = createHash("sha256").update(pngBytes).digest("hex")
  const tmpPngPath = `${store.paths.cacheDerivedDir}/portable-${suffix}.png`
  writeFileSync(tmpPngPath, pngBytes)
  const obsAsset = store.putDerivedObservationAsset({
    projectId,
    sourcePath: tmpPngPath,
    expectedSha256: pngSha,
    expectedByteLength: pngBytes.byteLength,
    mediaType: "image/png",
  })
  try {
    unlinkSync(tmpPngPath)
  } catch {
    // ignore
  }

  // Create draft + validation + pending review request
  const draft = store.createDraft({
    projectId,
    base: segmentationRef,
    actorId: "agent-fixture",
    draftId: `draft-${suffix}`,
    idempotencyKey: `k-draft-${suffix}`,
    inputHash: dummySha,
    operationVersion: "1.0.0",
  })
  const valId = `val-${suffix}`
  store.saveValidationReport({
    schemaVersion: SCHEMA_VERSION,
    validationId: valId,
    workspaceId: store.workspaceId,
    projectId,
    candidate: segmentationRef,
    draftId: draft.draft.draftId,
    contentHash: dummySha,
    passed: true,
    checks: [
      {
        checkId: "chk-1",
        kind: "spatial-grid",
        passed: true,
        message: "Verified",
      },
    ],
    verifiedAt: new Date().toISOString(),
    engineVersion: CORE_ENGINE_VERSION,
  })
  const revSub = store.submitReviewRequest({
    projectId,
    draftId: draft.draft.draftId,
    expectedCandidate: segmentationRef,
    validationId: valId,
    contentHash: dummySha,
    comparisonBaseline: segmentationRef,
    summary: {
      changedSegmentCount: 0,
      totalSegmentCount: 1,
      totalAddedVoxels: 0,
      totalRemovedVoxels: 0,
      netDeltaVoxels: 0,
      netVolumeDeltaMm3: 0,
      netVolumeDeltaMl: 0,
      changedSlices: [],
      isEmptyDiff: true,
    },
    perSegmentDiffs: [
      {
        segmentId: "seg-tumor",
        segmentNumber: 1,
        label: "Tumor",
        unchanged: true,
        addedVoxels: 0,
        removedVoxels: 0,
        netDeltaVoxels: 0,
        voxelCountBefore: 0,
        voxelCountAfter: 0,
        volumeBeforeMm3: 0,
        volumeAfterMm3: 0,
        volumeDeltaMm3: 0,
        volumeDeltaMl: 0,
        changedSlices: [],
        changedBboxIjk: null,
        beforeDigestSha256: dummySha,
        afterDigestSha256: dummySha,
        beforeObjectDigestSha256: dummySha,
        afterObjectDigestSha256: dummySha,
        perSliceDiffs: [],
      },
    ],
    reviewId: `rev-${suffix}`,
    actorId: "agent-fixture",
    idempotencyKey: `k-rev-${suffix}`,
    inputHash: dummySha,
    operationVersion: "1.0.0",
  })

  // Create run, record observation + measurement + review link, complete run
  store.createResearchRun({
    projectId,
    runId,
    title: `Fixture Run ${suffix}`,
    question: "Verify tumor boundary and archive reproducible evidence.",
    initiatorActorId: "agent-fixture",
    initiatorActorType: "agent",
    inputRevisions: [
      {
        role: "volume",
        artifact: volumeRef,
        kind: "volume",
        contentSha256: volPut.revision.contentSha256,
        segmentIds: [],
      },
      {
        role: "segmentation",
        artifact: segmentationRef,
        kind: "segmentation",
        contentSha256: segPut.revision.contentSha256,
        segmentIds: ["seg-tumor"],
      },
    ],
    commentId: null,
    deliveryId: null,
    commentGrantId: null,
    budget: {
      maxSteps: 50,
      maxObservations: 20,
      maxJobs: 10,
      maxDurationMs: 600_000,
    },
    idempotencyKey: `k-run-create-${suffix}`,
    inputHash: dummySha,
    buildOutput: ({ run }) => ({ runId: run.runId }),
  })

  const observationId = `obs-${suffix}`
  store.recordResearchRunStep({
    projectId,
    runId,
    actorId: "agent-fixture",
    stepId: "step-obs-1",
    parentStepId: "step-init",
    eventKind: "observation.recorded",
    operationId: "image.slice",
    operationVersion: "1.0.0",
    stepStatus: "succeeded",
    params: { plane: "axial", sliceIndex: 3 },
    inputs: [volumeRef],
    outputs: [],
    receiptOperationId: null,
    jobId: null,
    reviewId: null,
    observationRef: {
      observationId,
      imageAssetId: obsAsset.assetId,
      plane: "axial",
      sliceIndex: 3,
      label: "Axial slice 3 tumor view",
      segmentIds: ["seg-tumor"],
      spatialMapping: {
        frameId: `frame-${suffix}`,
        plane: "axial",
        sliceIndex: 3,
        pixelConvention: "zero-based pixel center",
        originLPS: [-8, -8, -2],
        stepULPS: [1, 0, 0],
        stepVLPS: [0, 1, 0],
        actualVoxelBounds: { xRange: [0, 16], yRange: [0, 16], zRange: [3, 4] },
        requestedVoxelBounds: {
          xRange: [0, 16],
          yRange: [0, 16],
          zRange: [3, 4],
        },
        clipped: false,
        missingFrameFlag: false,
        windowWidth: 400,
        windowLevel: 40,
        transformsApplied: {
          rotateDeg: 0,
          flipHorizontal: false,
          flipVertical: false,
          scaleFactor: 1,
        },
      },
    },
    durationMs: 12,
    errorCode: null,
    errorMessage: null,
    idempotencyKey: `k-step-obs-${suffix}`,
    inputHash: dummySha,
    buildOutput: ({ event }) => ({ seq: event.seq }),
  })

  store.recordResearchRunStep({
    projectId,
    runId,
    actorId: "agent-fixture",
    stepId: "step-vol-1",
    parentStepId: "step-obs-1",
    eventKind: "step.recorded",
    operationId: "spatial.volume",
    operationVersion: "1.0.0",
    stepStatus: "succeeded",
    params: { segmentation: segmentationRef, segmentIds: ["seg-tumor"] },
    inputs: [segmentationRef],
    outputs: [measurementRef],
    receiptOperationId: measPut.receipt.operationId,
    jobId: null,
    reviewId: null,
    observationRef: null,
    durationMs: 25,
    errorCode: null,
    errorMessage: null,
    idempotencyKey: `k-step-vol-${suffix}`,
    inputHash: dummySha,
    buildOutput: ({ event }) => ({ seq: event.seq }),
  })

  store.recordResearchRunStep({
    projectId,
    runId,
    actorId: "agent-fixture",
    stepId: "step-review-1",
    parentStepId: "step-vol-1",
    eventKind: "review.linked",
    operationId: "draft.submitReview",
    operationVersion: "1.0.0",
    stepStatus: "succeeded",
    params: { reviewId: revSub.review.reviewId },
    inputs: [segmentationRef],
    outputs: [],
    receiptOperationId: revSub.receipt.operationId,
    jobId: null,
    reviewId: revSub.review.reviewId,
    observationRef: null,
    durationMs: 5,
    errorCode: null,
    errorMessage: null,
    idempotencyKey: `k-step-rev-${suffix}`,
    inputHash: dummySha,
    buildOutput: ({ event }) => ({ seq: event.seq }),
  })

  store.completeResearchRun({
    projectId,
    runId,
    actorId: "agent-fixture",
    status: "completed",
    terminalReason: "Completed tumor measurement and submitted review.",
    idempotencyKey: `k-complete-${suffix}`,
    inputHash: dummySha,
    buildOutput: ({ run }) => ({ runId: run.runId }),
  })

  // Archive @1 (sequenceRange 1..5, review pending)
  const arch1 = store.archiveResearchRun({
    projectId,
    runId,
    actorId: "clinician-fixture",
    reason: "Initial archive prior to human review verdict.",
    idempotencyKey: `k-arch1-${suffix}`,
    inputHash: dummySha,
    buildOutput: (a) => ({
      manifestRef: a.manifestRef,
      manifestSha256: a.manifestSha256,
      manifest: a.manifest,
      pinnedAssetCount: a.pinnedAssetCount,
      retentionPinIds: [...a.retentionPinIds],
    }),
  })

  // Late human verdict -> automatically appends seq=6 & creates immutable manifest @2
  store.approveReviewRequest({
    projectId,
    reviewId: revSub.review.reviewId,
    expectedCandidate: segmentationRef,
    expectedBaseApproved: null,
    expectedContentHash: dummySha,
    liveContentHash: dummySha,
    explicitSelfReview: false,
    validationId: valId,
    actorId: "clinician-reviewer",
    actorType: "human",
    reason: "Approved after independent slice verification.",
    idempotencyKey: `k-approve-${suffix}`,
    inputHash: dummySha,
  })

  const archives = store.listResearchRunArchiveRevisions(runId)
  const manifestV2Ref = archives[archives.length - 1]!.manifestRef
  const v2Rev = store.getRevision(manifestV2Ref)!
  const manifestV2 = v2Rev.payload as ResearchRunManifestPayload
  const pinnedObservationAssetId =
    arch1.manifest.observationEvidence[0]!.pinnedAsset!.assetId

  return {
    projectId,
    runId,
    volumeRef,
    segmentationRef,
    measurementRef,
    reviewId: revSub.review.reviewId,
    observationId,
    observationSourceAssetId: obsAsset.assetId,
    pinnedObservationAssetId,
    manifestV1Ref: arch1.manifestRef,
    manifestV2Ref,
    manifestV1: arch1.manifest,
    manifestV2,
  }
}

export interface DegradedRunArchiveFixtureResult {
  readonly projectId: string
  readonly runId: string
  readonly manifestRef: ArtifactRef
  readonly missingEvidenceAssetId: string
  readonly corruptEvidenceAssetId: string
  readonly unauthorizedSegmentAssetId: string
  readonly unauthorizedSegmentObservationId: string
}

/**
 * Seeds a portable degraded archive fixture exercising all 3 explicit missing-evidence
 * diagnostics (EVIDENCE_MISSING, EVIDENCE_DIGEST_MISMATCH, PERMISSION_REVOKED) with zero
 * silent substitution.
 */
export function seedDegradedRunArchiveFixture(params: {
  readonly store: WorkspaceStore
  readonly projectId?: string
  readonly runId?: string
  readonly suffix?: string
}): DegradedRunArchiveFixtureResult {
  const { store } = params
  const suffix = params.suffix ?? "fixture-degraded"
  const projectId = params.projectId ?? `proj-${suffix}`
  const runId = params.runId ?? `run-${suffix}`

  if (!store.getProject(projectId)) {
    store.createProject({
      projectId,
      name: `Degraded Archive Fixture ${suffix}`,
    })
  }

  const grid = makePortableGrid(`frame-${suffix}`)
  const volPut = store.putVolume({
    projectId,
    artifactId: `vol-${suffix}`,
    name: `CT ${suffix}`,
    actorId: "clinician-fixture",
    idempotencyKey: `k-vol-${suffix}`,
    grid,
    bytes: new Uint8Array(16 * 16 * 8 * 2),
  })
  const volumeRef: ArtifactRef = {
    id: volPut.revision.id,
    revision: volPut.revision.revision,
  }

  const makeObsAsset = (tag: string, payloadBytes: Uint8Array) => {
    const sha = createHash("sha256").update(payloadBytes).digest("hex")
    const tmp = `${store.paths.cacheDerivedDir}/${suffix}-${tag}.png`
    writeFileSync(tmp, payloadBytes)
    const asset = store.putDerivedObservationAsset({
      projectId,
      sourcePath: tmp,
      expectedSha256: sha,
      expectedByteLength: payloadBytes.byteLength,
      mediaType: "image/png",
    })
    try {
      unlinkSync(tmp)
    } catch {
      // ignore
    }
    return asset
  }

  const basePng = createPortableObservationPngBytes()
  const missingObsAsset = makeObsAsset(
    "missing",
    new Uint8Array([...basePng, 0x01, 0x02]),
  )
  const corruptObsAsset = makeObsAsset(
    "corrupt",
    new Uint8Array([...basePng, 0x03, 0x04]),
  )
  const revokedObsAsset = makeObsAsset(
    "revoked",
    new Uint8Array([...basePng, 0x05, 0x06]),
  )
  const hashDummy = createHash("sha256").update(suffix).digest("hex")

  store.createResearchRun({
    projectId,
    runId,
    title: `Degraded Evidence Fixture ${suffix}`,
    question: "Exercise missing, corrupt, and permission-revoked replay diagnostics.",
    initiatorActorId: "agent-fixture",
    initiatorActorType: "agent",
    inputRevisions: [
      {
        role: "volume",
        artifact: volumeRef,
        kind: "volume",
        contentSha256: volPut.revision.contentSha256,
        segmentIds: [],
      },
    ],
    commentId: null,
    deliveryId: null,
    commentGrantId: null,
    budget: {
      maxSteps: 50,
      maxObservations: 20,
      maxJobs: 10,
      maxDurationMs: 600_000,
    },
    idempotencyKey: `k-run-create-${suffix}`,
    inputHash: hashDummy,
    buildOutput: ({ run }) => ({ runId: run.runId }),
  })

  const obsSteps = [
    {
      stepId: "step-obs-missing",
      obsId: `obs-missing-${suffix}`,
      assetId: missingObsAsset.assetId,
      segIds: ["seg-tumor"],
    },
    {
      stepId: "step-obs-corrupt",
      obsId: `obs-corrupt-${suffix}`,
      assetId: corruptObsAsset.assetId,
      segIds: ["seg-tumor"],
    },
    {
      stepId: "step-obs-revoked",
      obsId: `obs-revoked-${suffix}`,
      assetId: revokedObsAsset.assetId,
      segIds: ["seg-restricted-liver"],
    },
  ]
  for (const s of obsSteps) {
    store.recordResearchRunStep({
      projectId,
      runId,
      actorId: "agent-fixture",
      stepId: s.stepId,
      parentStepId: "step-init",
      eventKind: "observation.recorded",
      operationId: "image.slice",
      operationVersion: "1.0.0",
      stepStatus: "succeeded",
      params: { plane: "axial", sliceIndex: 2 },
      inputs: [volumeRef],
      outputs: [],
      receiptOperationId: null,
      jobId: null,
      reviewId: null,
      observationRef: {
        observationId: s.obsId,
        imageAssetId: s.assetId,
        plane: "axial",
        sliceIndex: 2,
        segmentIds: s.segIds,
      },
      durationMs: 10,
      errorCode: null,
      errorMessage: null,
      idempotencyKey: `k-${s.stepId}-${suffix}`,
      inputHash: hashDummy,
      buildOutput: ({ event }) => ({ seq: event.seq }),
    })
  }

  store.completeResearchRun({
    projectId,
    runId,
    actorId: "agent-fixture",
    status: "completed",
    terminalReason: "Completed degraded diagnostic seed.",
    idempotencyKey: `k-complete-${suffix}`,
    inputHash: hashDummy,
    buildOutput: ({ run }) => ({ runId: run.runId }),
  })

  const arch = store.archiveResearchRun({
    projectId,
    runId,
    actorId: "clinician-fixture",
    reason: "Archive before simulating missing & corrupt disk assets.",
    idempotencyKey: `k-arch-${suffix}`,
    inputHash: hashDummy,
    buildOutput: (a) => ({
      manifestRef: a.manifestRef,
      manifestSha256: a.manifestSha256,
      manifest: a.manifest,
      pinnedAssetCount: a.pinnedAssetCount,
      retentionPinIds: [...a.retentionPinIds],
    }),
  })

  const missingAssetId = arch.manifest.observationEvidence[0]!.pinnedAsset!.assetId
  const corruptAssetId = arch.manifest.observationEvidence[1]!.pinnedAsset!.assetId
  const unauthorizedAssetId =
    arch.manifest.observationEvidence[2]!.pinnedAsset!.assetId

  // Simulate missing file on disk & tampered bytes on disk
  const missingDisk = store.getAssetDiskPath(missingAssetId)!
  unlinkSync(missingDisk.diskPath)
  const corruptDisk = store.getAssetDiskPath(corruptAssetId)!
  writeFileSync(corruptDisk.diskPath, new TextEncoder().encode("TAMPERED-BYTES"))

  return {
    projectId,
    runId,
    manifestRef: arch.manifestRef,
    missingEvidenceAssetId: missingAssetId,
    corruptEvidenceAssetId: corruptAssetId,
    unauthorizedSegmentAssetId: unauthorizedAssetId,
    unauthorizedSegmentObservationId: obsSteps[2]!.obsId,
  }
}
