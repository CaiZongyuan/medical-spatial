import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  type AuthPrincipal,
  MeasurementPayloadSchema,
  type RegularGrid,
  RunArchiveOutputSchema,
  RunRecomputeOutputSchema,
  RunReplayOutputSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SPATIAL_VOLUME_ALGORITHM_ID,
  SPATIAL_VOLUME_ALGORITHM_VERSION,
  SPATIAL_VOLUME_DEFINITION,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  CORE_ENGINE_VERSION,
  CoreStoreError,
  OperationRegistry,
  WorkspaceStore,
  assertRevisionSegmentsAuthorizedForPrincipal,
  createPortableObservationPngBytes,
  registerDefaultCoreOperations,
  seedCompleteRunArchiveFixture,
  seedDegradedRunArchiveFixture,
} from "../src/index.js"
import { CURRENT_STORE_SCHEMA_VERSION } from "../src/migrations.js"

const tempDirs: string[] = []
const openStores: WorkspaceStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makePrincipal(
  actorId: string,
  permissions: string[],
  overrides?: Partial<AuthPrincipal>,
): AuthPrincipal {
  return {
    schemaVersion: SCHEMA_VERSION,
    actorId,
    actorType: "human",
    principalKind: "cli",
    allowedWorkspaces: ["ws-ms39"],
    allowedProjects: ["ws-ms39:*"],
    permissions,
    ...overrides,
  }
}

const ALL_PERMS = [
  SERVICE_PERMISSIONS.WORKSPACE_READ,
  SERVICE_PERMISSIONS.WORKSPACE_WRITE,
  SERVICE_PERMISSIONS.PROJECT_READ,
  SERVICE_PERMISSIONS.PROJECT_WRITE,
  SERVICE_PERMISSIONS.ARTIFACT_READ,
  SERVICE_PERMISSIONS.ARTIFACT_WRITE,
  SERVICE_PERMISSIONS.ASSET_READ,
  SERVICE_PERMISSIONS.EVENTS_READ,
  SERVICE_PERMISSIONS.COMMENT_READ,
  SERVICE_PERMISSIONS.COMMENT_WRITE,
  SERVICE_PERMISSIONS.COMMENT_DISPATCH,
  SERVICE_PERMISSIONS.REVIEW_APPROVE,
  SERVICE_PERMISSIONS.REVIEW_REJECT,
]

function makeGrid(frameId = "frame-ms39"): RegularGrid {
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

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()?.close()
    } catch {
      // ignore close errors during cleanup
    }
  }
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  }
})

describe("MS-39 (RUN-01.b): Research Run Evidence Archive, Read-Only Replay & Independent Recompute", () => {
  it("AC1: migrates v7 -> v8 cleanly, archives evidence with retention protection, and preserves archived assets after ephemeral cache clear & GC", async () => {
    const rootDir = makeTempDir("ms39-v7-v8-")

    // 1. Open at v7 first and seed a real v7 research run
    const v7Store = WorkspaceStore.open({
      workspaceDir: rootDir,
      workspaceId: "ws-ms39",
      targetSchemaVersion: 7,
    })
    openStores.push(v7Store)
    expect(v7Store.getWorkspaceInfo().sqlite.schemaUserVersion).toBe(7)
    v7Store.createProject({ projectId: "proj-a", name: "Case A" })
    const grid = makeGrid("frame-v7")
    const volPut = v7Store.putVolume({
      projectId: "proj-a",
      artifactId: "vol-v7",
      name: "CT v7",
      actorId: "clinician-1",
      idempotencyKey: "k-vol-v7",
      grid,
      bytes: new Uint8Array(16 * 16 * 8 * 2),
    })
    const volRef = { id: volPut.revision.id, revision: volPut.revision.revision }
    const hashDummy = createHash("sha256").update("v7-run").digest("hex")
    v7Store.createResearchRun({
      projectId: "proj-a",
      runId: "run-v7-migrated",
      title: "Pre-migration v7 run",
      question: "Verify v7 -> v8 upgrade",
      initiatorActorId: "agent-v7",
      initiatorActorType: "agent",
      inputRevisions: [
        {
          role: "volume",
          artifact: volRef,
          kind: "volume",
          contentSha256: volPut.revision.contentSha256,
          segmentIds: [],
        },
      ],
      commentId: null,
      deliveryId: null,
      commentGrantId: null,
      budget: {
        maxSteps: 20,
        maxObservations: 10,
        maxJobs: 5,
        maxDurationMs: 300_000,
      },
      idempotencyKey: "k-v7-create",
      inputHash: hashDummy,
      buildOutput: ({ run }) => ({ runId: run.runId }),
    })
    v7Store.close()

    // 2. Re-open at current v8 -> automatic forward migration v7 -> v8
    const store = WorkspaceStore.open({
      workspaceDir: rootDir,
      workspaceId: "ws-ms39",
    })
    openStores.push(store)
    expect(CURRENT_STORE_SCHEMA_VERSION).toBe(12)
    expect(store.getWorkspaceInfo().sqlite.schemaUserVersion).toBe(12)
    expect(store.verifyWorkspace().ok).toBe(true)

    const migratedRun = store.getResearchRun("run-v7-migrated")
    expect(migratedRun).not.toBeNull()
    expect(migratedRun!.derivedFromRunId).toBeNull()
    expect(migratedRun!.latestArchiveRef).toBeNull()

    // 3. Create two ephemeral derived observation PNGs in cache/derived:
    //    one linked to the archived run, one unarchived ephemeral control
    const pngBytes = createPortableObservationPngBytes()
    const pngSha = createHash("sha256").update(pngBytes).digest("hex")
    const tmpArchivedPng = join(store.paths.cacheDerivedDir, "obs-archived.png")
    writeFileSync(tmpArchivedPng, pngBytes)
    const archivedObsAsset = store.putDerivedObservationAsset({
      projectId: "proj-a",
      sourcePath: tmpArchivedPng,
      expectedSha256: pngSha,
      expectedByteLength: pngBytes.byteLength,
      mediaType: "image/png",
    })
    unlinkSync(tmpArchivedPng)

    const ephemeralBytes = new Uint8Array([...pngBytes, 0xaa, 0xbb])
    const ephemeralSha = createHash("sha256").update(ephemeralBytes).digest("hex")
    const tmpEphemeralPng = join(store.paths.cacheDerivedDir, "obs-ephemeral.png")
    writeFileSync(tmpEphemeralPng, ephemeralBytes)
    const unarchivedObsAsset = store.putDerivedObservationAsset({
      projectId: "proj-a",
      sourcePath: tmpEphemeralPng,
      expectedSha256: ephemeralSha,
      expectedByteLength: ephemeralBytes.byteLength,
      mediaType: "image/png",
    })
    unlinkSync(tmpEphemeralPng)

    const registry = new OperationRegistry({
      resolveStore: () => store,
    })
    registerDefaultCoreOperations(registry)
    const clinician = makePrincipal("clinician-1", ALL_PERMS)

    // Record step 2 (asset-backed observation) + step 3 (recipe-only observation) + complete
    await registry.execute({
      operationId: "run.recordStep",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-a",
      idempotencyKey: "k-step-obs-img",
      input: {
        runId: "run-v7-migrated",
        stepId: "step-obs-img",
        parentStepId: "step-init",
        eventKind: "observation.recorded",
        operationId: "image.slice",
        operationVersion: "1.0.0",
        stepStatus: "succeeded",
        params: { plane: "axial", sliceIndex: 2 },
        inputs: [volRef],
        observationRef: {
          observationId: "obs-img-1",
          imageAssetId: archivedObsAsset.assetId,
          plane: "axial",
          sliceIndex: 2,
          label: "Axial z=2 PNG",
          spatialMapping: {
            frameId: "frame-v7",
            plane: "axial",
            sliceIndex: 2,
            pixelConvention: "zero-based pixel center",
            originLPS: [-8, -8, -4],
            stepULPS: [1, 0, 0],
            stepVLPS: [0, 1, 0],
            clipped: true,
            missingFrameFlag: false,
            windowWidth: 400,
            windowLevel: 40,
          },
        },
        durationMs: 18,
      },
    })

    await registry.execute({
      operationId: "run.recordStep",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-a",
      idempotencyKey: "k-step-obs-recipe",
      input: {
        runId: "run-v7-migrated",
        stepId: "step-obs-recipe",
        parentStepId: "step-obs-img",
        eventKind: "observation.recorded",
        operationId: "image.sample",
        operationVersion: "1.0.0",
        stepStatus: "succeeded",
        params: { voxelsIjk: [[4, 4, 2]] },
        inputs: [volRef],
        observationRef: {
          observationId: "obs-recipe-1",
          plane: "axial",
          sliceIndex: 2,
          label: "Deterministic sample recipe",
        },
        durationMs: 4,
      },
    })

    await registry.execute({
      operationId: "run.complete",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-a",
      idempotencyKey: "k-complete-v7",
      input: {
        runId: "run-v7-migrated",
        status: "completed",
        terminalReason: "Ready for archiving.",
      },
    })

    // 4. Archive via run.archive -> immutable kind='research-run' Artifact revision @1
    const archExec = await registry.execute({
      operationId: "run.archive",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-a",
      idempotencyKey: "k-archive-1",
      input: {
        runId: "run-v7-migrated",
        reason: "Initial immutable evidence archive",
        environmentVersion: "node-24/sqlite-v8-test",
      },
    })
    expect(archExec.kind).toBe("sync")
    if (archExec.kind !== "sync") throw new Error("Expected sync response")
    const archived = RunArchiveOutputSchema.parse(archExec.response.data)

    expect(archived.manifestRef).toEqual({
      id: "run-archive-run-v7-migrated",
      revision: 1,
    })
    expect(archived.manifest.kind).toBe("research-run")
    expect(archived.manifest.sequenceRange).toEqual({
      fromSequence: 1,
      toSequence: 4,
    })
    expect(archived.manifest.observationEvidence).toHaveLength(2)

    const imgEv = archived.manifest.observationEvidence[0]!
    expect(imgEv.pinMode).toBe("pinned_asset")
    expect(imgEv.pinnedAsset).not.toBeNull()
    expect(imgEv.pinnedAsset!.sha256).toBe(pngSha)
    expect(imgEv.pinnedAsset!.byteLength).toBe(pngBytes.byteLength)
    expect(imgEv.pinnedAsset!.retentionProtected).toBe(true)
    expect(imgEv.pinnedAsset!.retentionPinId).toBeTruthy()
    expect(imgEv.actualOutputDimensions).toEqual({
      widthPx: 2,
      heightPx: 2,
      frameCount: 1,
      pixelCount: 4,
    })
    expect(imgEv.spatialMapping.originLPS).toEqual([-8, -8, -4])
    expect(imgEv.engineVersion).toBe(CORE_ENGINE_VERSION)
    expect(imgEv.environmentVersion).toBe("node-24/sqlite-v8-test")
    expect(imgEv.cost.durationMs).toBe(18)
    expect(imgEv.cost.byteLength).toBe(pngBytes.byteLength)
    expect(imgEv.anomalies.some((a) => a.code === "OBSERVATION_CLIPPED")).toBe(
      true,
    )

    const recipeEv = archived.manifest.observationEvidence[1]!
    expect(recipeEv.pinMode).toBe("deterministic_recipe")
    expect(recipeEv.reconstructionRecipe).not.toBeNull()
    expect(recipeEv.reconstructionRecipe!.canonicalDigestSha256).toMatch(
      /^[0-9a-f]{64}$/,
    )

    // Verify artifact stored as kind='research-run'
    const storedArt = store.getArtifact(archived.manifestRef.id)
    expect(storedArt?.kind).toBe("research-run")
    expect(storedArt?.latestRevision).toBe(1)

    // 5. Clear ephemeral cache AND run GC -> archived asset MUST survive byte-for-byte,
    //    while unarchived ephemeral asset is removed!
    const cacheClear = store.clearEphemeralCache()
    expect(cacheClear.clearedFilesCount).toBeGreaterThanOrEqual(2)
    expect(cacheClear.protectedArchivedAssetsCount).toBeGreaterThanOrEqual(2)

    const gcReport = store.gc({ dryRun: false })
    expect(gcReport.protectedByRetentionPinsCount).toBeGreaterThanOrEqual(2)

    // Unarchived ephemeral observation is gone
    expect(() => store.readAsset(unarchivedObsAsset.assetId)).toThrowError(
      CoreStoreError,
    )

    // Archived observation survives both by permanent CAS assetId AND original sourceAssetId!
    const readCas = store.readAsset(imgEv.pinnedAsset!.assetId)
    expect(Buffer.from(readCas.bytes).equals(Buffer.from(pngBytes))).toBe(true)
    const readOrigId = store.readAsset(archivedObsAsset.assetId)
    expect(Buffer.from(readOrigId.bytes).equals(Buffer.from(pngBytes))).toBe(true)
    expect(store.isAssetRetentionProtected(imgEv.pinnedAsset!.assetId)).toBe(true)
    expect(store.verifyWorkspace().ok).toBe(true)
    expect(containsLocalFilesystemPath(JSON.stringify(archived))).toBe(false)
  })

  it("AC2: appends late human verdict (approve & reject) to new manifest revision @2 while keeping @1 immutable, and diagnoses PERMISSION_REVOKED, EVIDENCE_MISSING, and EVIDENCE_DIGEST_MISMATCH with zero silent substitution", async () => {
    const rootDir = makeTempDir("ms39-verdict-degraded-")
    const store = WorkspaceStore.open({ workspaceDir: rootDir, workspaceId: "ws-ms39" })
    openStores.push(store)

    const fixture = seedCompleteRunArchiveFixture({
      store,
      projectId: "proj-verdict",
      runId: "run-verdict-1",
      suffix: "verdict",
    })

    const registry = new OperationRegistry({ resolveStore: () => store })
    registerDefaultCoreOperations(registry)
    const reviewer = makePrincipal("clinician-reviewer", ALL_PERMS)

    // Clear ephemeral cache before replaying both @1 and @2
    store.clearEphemeralCache()

    // 1. Replay @1 -> old sequence range 1..5, review still pending (100% immutable!)
    const replayV1Exec = await registry.execute({
      operationId: "run.replay",
      principal: reviewer,
      workspaceId: "ws-ms39",
      projectId: "proj-verdict",
      input: { runId: fixture.runId, manifestRevision: 1 },
    })
    if (replayV1Exec.kind !== "sync") throw new Error("Expected sync")
    const replayV1 = RunReplayOutputSchema.parse(replayV1Exec.response.data)
    expect(replayV1.manifestRef.revision).toBe(1)
    expect(replayV1.availableManifestRevisions).toEqual([1, 2])
    expect(replayV1.sequenceRange).toEqual({ fromSequence: 1, toSequence: 5 })
    expect(replayV1.steps.map((s) => s.seq)).toEqual([1, 2, 3, 4, 5])
    expect(replayV1.verdictSnapshots).toHaveLength(1)
    expect(replayV1.verdictSnapshots[0]!.status).toBe("pending")
    expect(replayV1.replayStatus).toBe("complete")
    expect(replayV1.substitutedWithNewer).toBe(false)

    // 2. Replay @2 (default latest) -> includes late human verdict at seq=6 & status='approved'
    const replayV2Exec = await registry.execute({
      operationId: "run.replay",
      principal: reviewer,
      workspaceId: "ws-ms39",
      projectId: "proj-verdict",
      input: { runId: fixture.runId },
    })
    if (replayV2Exec.kind !== "sync") throw new Error("Expected sync")
    const replayV2 = RunReplayOutputSchema.parse(replayV2Exec.response.data)
    expect(replayV2.manifestRef.revision).toBe(2)
    expect(replayV2.sequenceRange).toEqual({ fromSequence: 1, toSequence: 6 })
    expect(replayV2.steps.map((s) => s.seq)).toEqual([1, 2, 3, 4, 5, 6])
    expect(replayV2.steps[5]!.eventKind).toBe("review.verdict_linked")
    expect(replayV2.verdictSnapshots[0]!.status).toBe("approved")
    expect(replayV2.verdictSnapshots[0]!.decidedBy).toBe("clinician-reviewer")
    expect(replayV2.replayStatus).toBe("complete")

    // Replaying @2 with toSequence=5 reproduces exact old range 1..5 cleanly
    const replayV2SubExec = await registry.execute({
      operationId: "run.replay",
      principal: reviewer,
      workspaceId: "ws-ms39",
      projectId: "proj-verdict",
      input: { runId: fixture.runId, manifestRevision: 2, toSequence: 5 },
    })
    if (replayV2SubExec.kind !== "sync") throw new Error("Expected sync")
    const replayV2Sub = RunReplayOutputSchema.parse(replayV2SubExec.response.data)
    expect(replayV2Sub.sequenceRange).toEqual({ fromSequence: 1, toSequence: 5 })
    expect(replayV2Sub.steps.map((s) => s.seq)).toEqual([1, 2, 3, 4, 5])

    // 2b. Verify late human review.reject also appends seq + creates @2 while keeping @1 immutable and approvedHead=null
    const rejDraft = store.createDraft({
      projectId: "proj-verdict",
      base: fixture.segmentationRef,
      actorId: "agent-rej",
      draftId: "draft-rej-1",
      idempotencyKey: "k-draft-rej-1",
      inputHash: fixture.manifestV1.verdictSnapshots[0]!.contentHash,
      operationVersion: "1.0.0",
    })
    const rejHash = fixture.manifestV1.verdictSnapshots[0]!.contentHash
    store.saveValidationReport({
      schemaVersion: SCHEMA_VERSION,
      validationId: "val-rej-1",
      workspaceId: store.workspaceId,
      projectId: "proj-verdict",
      candidate: fixture.segmentationRef,
      draftId: rejDraft.draft.draftId,
      contentHash: rejHash,
      passed: true,
      checks: [
        { checkId: "chk-r", kind: "spatial-grid", passed: true, message: "ok" },
      ],
      verifiedAt: new Date().toISOString(),
      engineVersion: CORE_ENGINE_VERSION,
    })
    const rejSub = store.submitReviewRequest({
      projectId: "proj-verdict",
      draftId: rejDraft.draft.draftId,
      expectedCandidate: fixture.segmentationRef,
      validationId: "val-rej-1",
      contentHash: rejHash,
      comparisonBaseline: fixture.segmentationRef,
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
          voxelCountBefore: 128,
          voxelCountAfter: 128,
          volumeBeforeMm3: 256,
          volumeAfterMm3: 256,
          volumeDeltaMm3: 0,
          volumeDeltaMl: 0,
          changedSlices: [],
          changedBboxIjk: null,
          beforeDigestSha256: rejHash,
          afterDigestSha256: rejHash,
          beforeObjectDigestSha256: rejHash,
          afterObjectDigestSha256: rejHash,
          perSliceDiffs: [],
        },
      ],
      reviewId: "rev-rej-1",
      actorId: "agent-rej",
      idempotencyKey: "k-rev-rej-1",
      inputHash: rejHash,
      operationVersion: "1.0.0",
    })
    await registry.execute({
      operationId: "run.create",
      principal: reviewer,
      workspaceId: "ws-ms39",
      projectId: "proj-verdict",
      idempotencyKey: "k-run-rej-create",
      input: {
        runId: "run-rej-1",
        title: "Late rejection run",
        inputRevisions: [{ role: "volume", artifact: fixture.volumeRef }],
      },
    })
    await registry.execute({
      operationId: "run.recordStep",
      principal: reviewer,
      workspaceId: "ws-ms39",
      projectId: "proj-verdict",
      idempotencyKey: "k-run-rej-step",
      input: {
        runId: "run-rej-1",
        stepId: "step-rev-rej",
        parentStepId: "step-init",
        eventKind: "review.linked",
        operationId: "draft.submitReview",
        stepStatus: "succeeded",
        reviewId: rejSub.review.reviewId,
      },
    })
    await registry.execute({
      operationId: "run.complete",
      principal: reviewer,
      workspaceId: "ws-ms39",
      projectId: "proj-verdict",
      idempotencyKey: "k-run-rej-complete",
      input: {
        runId: "run-rej-1",
        status: "completed",
        terminalReason: "Submitted for review.",
      },
    })
    await registry.execute({
      operationId: "run.archive",
      principal: reviewer,
      workspaceId: "ws-ms39",
      projectId: "proj-verdict",
      idempotencyKey: "k-run-rej-archive",
      input: { runId: "run-rej-1" },
    })
    store.rejectReviewRequest({
      projectId: "proj-verdict",
      reviewId: rejSub.review.reviewId,
      expectedCandidate: fixture.segmentationRef,
      expectedContentHash: rejHash,
      actorId: "clinician-reviewer",
      actorType: "human",
      reason: "Tumor boundary under-segmented on slice 3.",
      idempotencyKey: "k-reject-1",
      inputHash: rejHash,
    })
    const rejV1 = await registry.execute({
      operationId: "run.replay",
      principal: reviewer,
      workspaceId: "ws-ms39",
      projectId: "proj-verdict",
      input: { runId: "run-rej-1", manifestRevision: 1 },
    })
    const rejV2 = await registry.execute({
      operationId: "run.replay",
      principal: reviewer,
      workspaceId: "ws-ms39",
      projectId: "proj-verdict",
      input: { runId: "run-rej-1", manifestRevision: 2 },
    })
    if (rejV1.kind !== "sync" || rejV2.kind !== "sync") {
      throw new Error("Expected sync")
    }
    const rejData1 = RunReplayOutputSchema.parse(rejV1.response.data)
    const rejData2 = RunReplayOutputSchema.parse(rejV2.response.data)
    expect(rejData1.sequenceRange).toEqual({ fromSequence: 1, toSequence: 3 })
    expect(rejData1.verdictSnapshots[0]!.status).toBe("pending")
    expect(rejData2.sequenceRange).toEqual({ fromSequence: 1, toSequence: 4 })
    expect(rejData2.verdictSnapshots[0]!.status).toBe("rejected")
    expect(rejData2.verdictSnapshots[0]!.decisionReason).toContain(
      "under-segmented",
    )

    // 3. Degraded replay diagnostics: EVIDENCE_MISSING, EVIDENCE_DIGEST_MISMATCH, PERMISSION_REVOKED
    const degraded = seedDegradedRunArchiveFixture({
      store,
      projectId: "proj-degraded",
      runId: "run-degraded-1",
      suffix: "deg",
    })
    const narrowedViewer = makePrincipal("viewer-narrow", ALL_PERMS, {
      allowedSegments: ["seg-tumor"], // excludes "seg-restricted-liver" -> PERMISSION_REVOKED
    })

    const degReplayExec = await registry.execute({
      operationId: "run.replay",
      principal: narrowedViewer,
      workspaceId: "ws-ms39",
      projectId: "proj-degraded",
      input: { runId: degraded.runId },
    })
    if (degReplayExec.kind !== "sync") throw new Error("Expected sync")
    const degReplay = RunReplayOutputSchema.parse(degReplayExec.response.data)

    expect(degReplay.replayStatus).toBe("unavailable")
    expect(degReplay.substitutedWithNewer).toBe(false)
    expect(degReplay.missingEvidenceCount).toBe(1)
    expect(degReplay.corruptEvidenceCount).toBe(1)
    expect(degReplay.revokedEvidenceCount).toBe(1)
    expect(degReplay.evidence).toHaveLength(3)

    const [evMissing, evCorrupt, evRevoked] = degReplay.evidence
    expect(evMissing!.status).toBe("unavailable")
    expect(evMissing!.readable).toBe(false)
    expect(evMissing!.missingReason).toBe("EVIDENCE_MISSING")
    expect(evMissing!.substitutedWithNewer).toBe(false)

    expect(evCorrupt!.status).toBe("unavailable")
    expect(evCorrupt!.readable).toBe(false)
    expect(evCorrupt!.missingReason).toBe("EVIDENCE_DIGEST_MISMATCH")
    expect(evCorrupt!.substitutedWithNewer).toBe(false)
    expect(evCorrupt!.diagnosticDetails?.expectedSha256).toBeTruthy()
    expect(evCorrupt!.diagnosticDetails?.actualSha256).toBeTruthy()
    expect(evCorrupt!.diagnosticDetails?.expectedSha256).not.toBe(
      evCorrupt!.diagnosticDetails?.actualSha256,
    )

    expect(evRevoked!.status).toBe("unavailable")
    expect(evRevoked!.readable).toBe(false)
    expect(evRevoked!.missingReason).toBe("PERMISSION_REVOKED")
    expect(evRevoked!.substitutedWithNewer).toBe(false)
    // B1: Strictly redacted payload on PERMISSION_REVOKED (zero assetId / recipe / spatialMapping / label leak)
    expect(evRevoked!.pinnedAsset).toBeNull()
    expect(evRevoked!.reconstructionRecipe).toBeNull()
    expect(evRevoked!.spatialMapping).toBeNull()
    expect(evRevoked!.label).toBeNull()
    expect(evRevoked!.cost.byteLength).toBeNull()
    expect(evRevoked!.diagnosticDetails?.assetId).toBeUndefined()
    const revokedStep = degReplay.steps.find(
      (s) => s.stepId === "step-obs-revoked",
    )
    expect(revokedStep?.params).toEqual({})
    expect(revokedStep?.inputs).toEqual([])
    expect(revokedStep?.outputs).toEqual([])
    expect(revokedStep?.outputContentDigests).toEqual({})

    // Also verify PERMISSION_REVOKED when viewer lacks ASSET_READ permission
    const noAssetPermViewer = makePrincipal("viewer-no-asset", [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.PROJECT_READ,
    ])
    const noAssetReplayExec = await registry.execute({
      operationId: "run.replay",
      principal: noAssetPermViewer,
      workspaceId: "ws-ms39",
      projectId: "proj-verdict",
      input: { runId: fixture.runId, manifestRevision: 1 },
    })
    if (noAssetReplayExec.kind !== "sync") throw new Error("Expected sync")
    const noAssetReplay = RunReplayOutputSchema.parse(
      noAssetReplayExec.response.data,
    )
    expect(noAssetReplay.evidence[0]!.missingReason).toBe("PERMISSION_REVOKED")
    expect(noAssetReplay.evidence[0]!.diagnosticCode).toBe("ASSET_READ_REVOKED")
    expect(noAssetReplay.evidence[0]!.substitutedWithNewer).toBe(false)
  })

  it("AC3: enforces zero-side-effect read-only replay after fresh reopen, and runs independent run.recompute comparing exact SHA-256 & numeric tolerance while preserving original run and approvedHead", async () => {
    const rootDir = makeTempDir("ms39-replay-recompute-")
    const store1 = WorkspaceStore.open({ workspaceDir: rootDir, workspaceId: "ws-ms39" })
    openStores.push(store1)

    store1.createProject({ projectId: "proj-rec", name: "Recompute Case" })
    const grid = makeGrid("frame-rec")
    const volPut = store1.putVolume({
      projectId: "proj-rec",
      artifactId: "vol-rec",
      name: "CT Rec",
      actorId: "clinician-1",
      idempotencyKey: "k-vol-rec",
      grid,
      bytes: new Uint8Array(16 * 16 * 8 * 2),
    })
    const volRef = { id: volPut.revision.id, revision: volPut.revision.revision }

    const dummyMask = new TextEncoder().encode("MASK-REC")
    const dummySha = createHash("sha256").update(dummyMask).digest("hex")
    const segGrid: RegularGrid = { ...grid, dtype: "uint8" }
    const segPut = store1.putArtifact({
      projectId: "proj-rec",
      artifactId: "seg-rec",
      kind: "segmentation",
      name: "Seg Rec",
      actorId: "clinician-1",
      idempotencyKey: "k-seg-rec",
      operationName: "segmentation.import",
      mediaType: "application/octet-stream",
      assetRole: "mask-checkpoint",
      bytes: dummyMask,
      sources: [volRef],
      spatial: grid.spatial,
      payload: {
        schemaVersion: SCHEMA_VERSION,
        kind: "segmentation",
        targetVolume: volRef,
        grid: segGrid,
        regularGrid: segGrid,
        overlapPolicy: "allow-overlap",
        approvedHead: null,
        referenceStatus: "unapproved-reference",
        sourceSeg: null,
        segmentCount: 1,
        segments: [
          {
            segmentId: "seg-tumor",
            segmentNumber: 1,
            label: "Tumor",
            voxelCount: 100,
            volumeMm3: 200,
            volumeMl: 0.2,
            bboxIjk: [2, 7, 2, 7, 2, 6],
            nonEmptySlices: [2, 3, 4, 5],
            nonEmptySliceCount: 4,
            sliceDigestsSha256: Array.from({ length: 8 }, () => dummySha),
            logicalMaskSha256: dummySha,
            objectDigestSha256: dummySha,
            checkpointIndex: {
              schemaVersion: SCHEMA_VERSION,
              encodingVersion: 1,
              codec: "zstd",
              compressionLevel: 1,
              chunkDepthZ: 8,
              segmentNumber: 1,
              segmentLabel: "Tumor",
              referenceGrid: segGrid,
              empty: true,
              bboxXYZ: null,
              localDimsXYZ: [0, 0, 0],
              rowStrideBytes: 0,
              voxelCount: 0,
              logicalMaskSha256: dummySha,
              payloadByteLength: 0,
              indexByteLength: 0,
              chunks: [],
            },
            checkpointAssetId: null,
            checkpointAsset: null,
            referencedFrameCount: 4,
            zeroFilledSliceCount: 4,
            sourceFrameCount: 8,
            sourceSopReferences: [],
          },
        ],
        overlapSummary: [],
        contentDigestSha256: dummySha,
        segmentationLogicalDigestSha256: dummySha,
      },
    })
    const segRef = { id: segPut.revision.id, revision: segPut.revision.revision }

    // Create original measurement (volumeMm3 = 200.0) & observation PNG
    const origMeasPayload = MeasurementPayloadSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      kind: "measurement",
      measurementKind: "spatial.volume",
      sourceSegmentation: segRef,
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
          voxelCount: 100,
          voxelVolumeMm3: 2,
          affineDeterminant: 2,
          volumeMm3: 200,
          volumeMl: 0.2,
          bboxIjk: [2, 7, 2, 7, 2, 6],
          isEmpty: false,
          sourceCheckpointAssetId: null,
          sourceLogicalMaskSha256: dummySha,
        },
      ],
      totalMeasuredSegments: 1,
      computedAt: new Date().toISOString(),
    })
    const measPut = store1.putArtifact({
      projectId: "proj-rec",
      artifactId: "meas-orig",
      kind: "measurement",
      name: "Original Volume",
      actorId: "agent-1",
      idempotencyKey: "k-meas-orig",
      operationName: "spatial.volume",
      mediaType: "application/json",
      assetRole: "measurement-report",
      bytes: new TextEncoder().encode(JSON.stringify(origMeasPayload)),
      sources: [segRef],
      spatial: grid.spatial,
      payload: origMeasPayload,
    })
    const measRef = {
      id: measPut.revision.id,
      revision: measPut.revision.revision,
    }

    const pngBytes = createPortableObservationPngBytes()
    const pngSha = createHash("sha256").update(pngBytes).digest("hex")
    const tmpPng = join(store1.paths.cacheDerivedDir, "orig-slice.png")
    writeFileSync(tmpPng, pngBytes)
    const obsAsset = store1.putDerivedObservationAsset({
      projectId: "proj-rec",
      sourcePath: tmpPng,
      expectedSha256: pngSha,
      expectedByteLength: pngBytes.byteLength,
      mediaType: "image/png",
    })
    unlinkSync(tmpPng)

    const reg1 = new OperationRegistry({ resolveStore: () => store1 })
    registerDefaultCoreOperations(reg1)
    const agent = makePrincipal("agent-1", ALL_PERMS, { actorType: "agent" })

    await reg1.execute({
      operationId: "run.create",
      principal: agent,
      workspaceId: "ws-ms39",
      projectId: "proj-rec",
      idempotencyKey: "k-rec-create",
      input: {
        runId: "run-orig-1",
        title: "Original research run",
        inputRevisions: [
          { role: "volume", artifact: volRef },
          { role: "segmentation", artifact: segRef, segmentIds: ["seg-tumor"] },
        ],
      },
    })
    await reg1.execute({
      operationId: "run.recordStep",
      principal: agent,
      workspaceId: "ws-ms39",
      projectId: "proj-rec",
      idempotencyKey: "k-rec-step-obs",
      input: {
        runId: "run-orig-1",
        stepId: "step-slice-1",
        parentStepId: "step-init",
        eventKind: "observation.recorded",
        operationId: "image.slice",
        operationVersion: "1.0.0",
        stepStatus: "succeeded",
        params: { plane: "axial", sliceIndex: 3 },
        inputs: [volRef],
        observationRef: {
          observationId: "obs-slice-orig",
          imageAssetId: obsAsset.assetId,
          plane: "axial",
          sliceIndex: 3,
          segmentIds: ["seg-tumor"],
        },
      },
    })
    await reg1.execute({
      operationId: "run.recordStep",
      principal: agent,
      workspaceId: "ws-ms39",
      projectId: "proj-rec",
      idempotencyKey: "k-rec-step-vol",
      input: {
        runId: "run-orig-1",
        stepId: "step-vol-1",
        parentStepId: "step-slice-1",
        eventKind: "step.recorded",
        operationId: "spatial.volume",
        operationVersion: "1.0.0",
        stepStatus: "succeeded",
        params: { segmentation: segRef, segmentIds: ["seg-tumor"] },
        inputs: [segRef],
        outputs: [measRef],
      },
    })
    await reg1.execute({
      operationId: "run.complete",
      principal: agent,
      workspaceId: "ws-ms39",
      projectId: "proj-rec",
      idempotencyKey: "k-rec-complete",
      input: {
        runId: "run-orig-1",
        status: "completed",
        terminalReason: "Original run complete.",
      },
    })
    await reg1.execute({
      operationId: "run.archive",
      principal: agent,
      workspaceId: "ws-ms39",
      projectId: "proj-rec",
      idempotencyKey: "k-rec-archive",
      input: {
        runId: "run-orig-1",
        reason: "Archive before closing original session.",
      },
    })

    // Close original session/store and clear ephemeral cache completely!
    store1.clearEphemeralCache()
    store1.close()

    // Re-open in a brand-new fresh client/store with spied deterministic worker adapters
    const store2 = WorkspaceStore.open({ workspaceDir: rootDir, workspaceId: "ws-ms39" })
    openStores.push(store2)

    let volumeDriftMm3 = 0
    const sliceSpy = vi.fn(async (req: { outputDir: string }) => {
      const fileName = "recomputed-slice.png"
      writeFileSync(join(req.outputDir, fileName), pngBytes)
      return {
        ok: true as const,
        result: {
          schemaVersion: SCHEMA_VERSION,
          status: "ok" as const,
          stagedPngFileName: fileName,
          pngSha256: pngSha,
          pngByteLength: pngBytes.byteLength,
          mediaType: "image/png" as const,
          widthPx: 2,
          heightPx: 2,
          pixelConvention: "zero-based pixel center" as const,
          originLPS: [-8, -8, -2] as [number, number, number],
          stepULPS: [1, 0, 0] as [number, number, number],
          stepVLPS: [0, 1, 0] as [number, number, number],
          plane: "axial" as const,
          sliceIndex: 3,
          actualVoxelBounds: { xRange: [0, 16] as [number, number], yRange: [0, 16] as [number, number], zRange: [3, 4] as [number, number] },
          requestedVoxelBounds: { xRange: [0, 16] as [number, number], yRange: [0, 16] as [number, number], zRange: [3, 4] as [number, number] },
          clipped: false,
          missingFrameFlag: false,
          transformsApplied: {
            rotateDeg: 0 as const,
            flipHorizontal: false,
            flipVertical: false,
            scaleFactor: 1,
          },
          windowWidth: 400,
          windowLevel: 40,
          frameId: "frame-rec",
        },
      }
    })
    const volumeSpy = vi.fn(async (req: { outputDir: string }) => {
      const volMm3 = 200 + volumeDriftMm3
      const volMl = Number((volMm3 / 1000).toFixed(6))
      const computedAt = new Date().toISOString()
      const segments = [
        {
          segmentId: "seg-tumor",
          segmentNumber: 1,
          label: "Tumor",
          voxelCount: 100,
          voxelVolumeMm3: 2,
          affineDeterminant: 2,
          volumeMm3: volMm3,
          volumeMl: volMl,
          bboxIjk: [2, 7, 2, 7, 2, 6] as [number, number, number, number, number, number],
          isEmpty: false,
          sourceCheckpointAssetId: null,
          sourceLogicalMaskSha256: dummySha,
        },
      ]
      const report = {
        schemaVersion: SCHEMA_VERSION,
        kind: "measurement",
        measurementKind: "spatial.volume",
        sourceSegmentation: segRef,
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
        segments,
        totalMeasuredSegments: 1,
        computedAt,
      }
      const bytes = new TextEncoder().encode(JSON.stringify(report))
      const fileName = "volume-report.json"
      writeFileSync(join(req.outputDir, fileName), bytes)
      return {
        ok: true as const,
        result: {
          schemaVersion: SCHEMA_VERSION,
          status: "ok" as const,
          algorithmId: SPATIAL_VOLUME_ALGORITHM_ID,
          algorithmVersion: SPATIAL_VOLUME_ALGORITHM_VERSION,
          definition: SPATIAL_VOLUME_DEFINITION,
          toleranceMm3: 1e-6,
          overlapPolicy: "independent-per-segment" as const,
          affineDeterminant: 2,
          voxelVolumeMm3: 2,
          segments,
          totalMeasuredSegments: 1,
          computedAt,
          stagedResultFileName: fileName,
          stagedResultSha256: createHash("sha256").update(bytes).digest("hex"),
          stagedResultByteLength: bytes.byteLength,
        },
      }
    })

    const reg2 = new OperationRegistry({ resolveStore: () => store2 })
    registerDefaultCoreOperations(reg2, {
      workerAdapter: {
        executeProbeCompute: async () => ({
          ok: false,
          error: { code: "UNSUPPORTED_OPERATION", message: "unused", retryable: false },
        }),
        executeImageSlice: sliceSpy,
        executeImageCrop: sliceSpy,
        executeImageSample: async () => ({
          ok: false,
          error: { code: "UNSUPPORTED_OPERATION", message: "unused", retryable: false },
        }),
        executeSegmentationOverlay: async () => ({
          ok: false,
          error: { code: "UNSUPPORTED_OPERATION", message: "unused", retryable: false },
        }),
        executeSpatialVolume: volumeSpy,
      },
    })

    const reviewer = makePrincipal("reviewer-fresh", ALL_PERMS)

    // 1. ZERO-SIDE-EFFECT READ-ONLY REPLAY CHECK
    const countersBefore = store2.getSqliteMutationCounters()
    const replayExec = await reg2.execute({
      operationId: "run.replay",
      principal: reviewer,
      workspaceId: "ws-ms39",
      projectId: "proj-rec",
      input: { runId: "run-orig-1" },
    })
    if (replayExec.kind !== "sync") throw new Error("Expected sync")
    const replayed = RunReplayOutputSchema.parse(replayExec.response.data)
    const countersAfter = store2.getSqliteMutationCounters()

    expect(replayed.replayStatus).toBe("complete")
    expect(replayed.readOnly).toBe(true)
    expect(replayed.sideEffects).toEqual({
      jobsCreated: 0,
      writeReceiptsCreated: 0,
      modelCalls: 0,
      scriptExecutions: 0,
    })
    expect(countersAfter).toEqual(countersBefore)
    expect(sliceSpy).toHaveBeenCalledTimes(0)
    expect(volumeSpy).toHaveBeenCalledTimes(0)

    // 2. INDEPENDENT RECOMPUTE -> EXACT_MATCH
    const recompExactExec = await reg2.execute({
      operationId: "run.recompute",
      principal: reviewer,
      workspaceId: "ws-ms39",
      projectId: "proj-rec",
      idempotencyKey: "k-recomp-exact",
      input: {
        runId: "run-orig-1",
        newRunId: "run-recomp-exact",
        numericTolerance: 1e-6,
      },
    })
    if (recompExactExec.kind !== "sync") throw new Error("Expected sync")
    const recompExact = RunRecomputeOutputSchema.parse(
      recompExactExec.response.data,
    )
    expect(recompExact.sourceRunId).toBe("run-orig-1")
    expect(recompExact.newRunId).toBe("run-recomp-exact")
    expect(recompExact.newRun.derivedFromRunId).toBe("run-orig-1")
    expect(recompExact.newRun.sourceManifestRef).toEqual({
      id: "run-archive-run-orig-1",
      revision: 1,
    })
    expect(recompExact.actorId).toBe("reviewer-fresh")
    expect(recompExact.overallComparisonStatus).toBe("EXACT_MATCH")
    expect(recompExact.originalRunPreserved).toBe(true)
    expect(recompExact.approvedHeadMutated).toBe(false)
    expect(store2.getApprovedHead("seg-rec")).toBeNull()
    expect(sliceSpy).toHaveBeenCalledTimes(1)
    expect(volumeSpy).toHaveBeenCalledTimes(1)

    // Original run & archive manifest stay 100% intact
    expect(store2.getResearchRun("run-orig-1")?.status).toBe("completed")
    expect(store2.getRevision(measRef)?.contentSha256).toBe(
      measPut.revision.contentSha256,
    )

    // 3. INDEPENDENT RECOMPUTE -> WITHIN_TOLERANCE (drift=0.0005, tolerance=0.001)
    volumeDriftMm3 = 0.0005
    const recompTolExec = await reg2.execute({
      operationId: "run.recompute",
      principal: reviewer,
      workspaceId: "ws-ms39",
      projectId: "proj-rec",
      idempotencyKey: "k-recomp-tol",
      input: {
        runId: "run-orig-1",
        newRunId: "run-recomp-tol",
        stepIds: ["step-vol-1"],
        numericTolerance: 0.001,
      },
    })
    if (recompTolExec.kind !== "sync") throw new Error("Expected sync")
    const recompTol = RunRecomputeOutputSchema.parse(recompTolExec.response.data)
    expect(recompTol.overallComparisonStatus).toBe("WITHIN_TOLERANCE")
    expect(recompTol.stepComparisons[0]!.withinTolerance).toBe(true)
    expect(recompTol.stepComparisons[0]!.maxAbsDiff).toBeCloseTo(0.0005, 6)

    // 4. INDEPENDENT RECOMPUTE -> MISMATCH (drift=0.0005, tight tolerance=1e-6)
    const recompMismatchExec = await reg2.execute({
      operationId: "run.recompute",
      principal: reviewer,
      workspaceId: "ws-ms39",
      projectId: "proj-rec",
      idempotencyKey: "k-recomp-mismatch",
      input: {
        runId: "run-orig-1",
        newRunId: "run-recomp-mismatch",
        stepIds: ["step-vol-1"],
        numericTolerance: 1e-6,
      },
    })
    if (recompMismatchExec.kind !== "sync") throw new Error("Expected sync")
    const recompMismatch = RunRecomputeOutputSchema.parse(
      recompMismatchExec.response.data,
    )
    expect(recompMismatch.overallComparisonStatus).toBe("MISMATCH")
    expect(recompMismatch.stepComparisons[0]!.withinTolerance).toBe(false)
    expect(recompMismatch.approvedHeadMutated).toBe(false)
    expect(store2.getApprovedHead("seg-rec")).toBeNull()
  })

  it("Security & D03: enforces cross-project isolation, ask-intent denial, revoked grant, and research-run segment scope BEFORE idempotency", async () => {
    const rootDir = makeTempDir("ms39-security-")
    const store = WorkspaceStore.open({ workspaceDir: rootDir, workspaceId: "ws-ms39" })
    openStores.push(store)

    const fixture = seedCompleteRunArchiveFixture({
      store,
      projectId: "proj-a",
      runId: "run-sec-a",
      suffix: "seca",
    })
    store.createProject({ projectId: "proj-b", name: "Other Project" })

    const registry = new OperationRegistry({ resolveStore: () => store })
    registerDefaultCoreOperations(registry)

    // 1. Cross-project archive/replay/recompute fail closed with 403 PERMISSION_DENIED BEFORE idempotency
    const projBUser = makePrincipal("user-b", ALL_PERMS, {
      allowedProjects: ["ws-ms39:proj-b"],
    })
    for (const opId of ["run.archive", "run.replay", "run.recompute"] as const) {
      await expect(
        registry.execute({
          operationId: opId,
          principal: projBUser,
          workspaceId: "ws-ms39",
          projectId: "proj-b",
          ...(opId !== "run.replay" ? { idempotencyKey: `k-xproj-${opId}` } : {}),
          input: { runId: fixture.runId },
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
    }

    // 2. Fail-closed segment-scope enforcement on kind='research-run' artifacts
    const wrongSegPrincipal = makePrincipal("user-wrong-seg", ALL_PERMS, {
      allowedSegments: ["seg-other-only"],
    })
    const manifestRev = store.getRevision(fixture.manifestV1Ref)!
    expect(() =>
      assertRevisionSegmentsAuthorizedForPrincipal({
        principal: wrongSegPrincipal,
        store,
        rev: manifestRev,
        actionVerb: "read",
      }),
    ).toThrowError(CoreStoreError)

    await expect(
      registry.execute({
        operationId: "run.recompute",
        principal: wrongSegPrincipal,
        workspaceId: "ws-ms39",
        projectId: "proj-a",
        idempotencyKey: "k-recomp-wrong-seg",
        input: { runId: fixture.runId },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" })

    // 3. Create an 'ask'-intent comment grant & a revoked 'edit' comment grant -> both denied on run.recompute!
    const clinician = makePrincipal("clinician-grant", ALL_PERMS)
    const cmtRes = await registry.execute({
      operationId: "comment.create",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-a",
      idempotencyKey: "k-cmt-sec",
      input: {
        volume: fixture.volumeRef,
        target: fixture.segmentationRef,
        segmentId: "seg-tumor",
        frameId: "frame-seca",
        anchor: {
          kind: "point",
          pointLPS: [0, 0, 0],
        },
        message: "Check tumor.",
      },
    })
    if (cmtRes.kind !== "sync") throw new Error("Expected sync")
    const commentId = (cmtRes.response.data as { comment: { commentId: string } })
      .comment.commentId

    const askSend = await registry.execute({
      operationId: "comment.send",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-a",
      idempotencyKey: "k-send-ask",
      input: {
        commentId,
        intent: "ask",
      },
    })
    if (askSend.kind !== "sync") throw new Error("Expected sync")
    const askGrantId = (askSend.response.data as { grant: { grantId: string } })
      .grant.grantId

    const askAgent = makePrincipal("agent-ask", ALL_PERMS, {
      actorType: "agent",
      commentGrantId: askGrantId,
    })
    await expect(
      registry.execute({
        operationId: "run.recompute",
        principal: askAgent,
        workspaceId: "ws-ms39",
        projectId: "proj-a",
        idempotencyKey: "k-recomp-ask-denied",
        input: { runId: fixture.runId },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({
        reason: "COMMENT_INTENT_WRITE_FORBIDDEN",
      }),
    })

    // Create & cancel an edit grant -> verify revoked grant fails run.recompute with COMMENT_GRANT_INACTIVE
    // AND produces explicit PERMISSION_REVOKED diagnostic on run.replay for a run bound to that grant!
    const editSend = await registry.execute({
      operationId: "comment.send",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-a",
      idempotencyKey: "k-send-edit-rev",
      input: {
        commentId,
        intent: "edit",
        allowedSegments: ["seg-tumor"],
        roi: { roiIjk: [0, 16, 0, 16, 0, 8] },
      },
    })
    if (editSend.kind !== "sync") throw new Error("Expected sync")
    const editGrant = (
      editSend.response.data as {
        grant: { grantId: string; deliveryId: string }
      }
    ).grant

    const editAgent = makePrincipal("agent-edit-rev", ALL_PERMS, {
      actorType: "agent",
      commentGrantId: editGrant.grantId,
    })
    await registry.execute({
      operationId: "run.create",
      principal: editAgent,
      workspaceId: "ws-ms39",
      projectId: "proj-a",
      idempotencyKey: "k-run-bound-create",
      input: {
        runId: "run-grant-bound",
        title: "Grant-bound run",
        commentId,
        deliveryId: editGrant.deliveryId,
        commentGrantId: editGrant.grantId,
        inputRevisions: [{ role: "volume", artifact: fixture.volumeRef }],
      },
    })
    await registry.execute({
      operationId: "run.recordStep",
      principal: editAgent,
      workspaceId: "ws-ms39",
      projectId: "proj-a",
      idempotencyKey: "k-run-bound-obs",
      input: {
        runId: "run-grant-bound",
        stepId: "step-obs-bound",
        parentStepId: "step-init",
        eventKind: "observation.recorded",
        operationId: "image.slice",
        stepStatus: "succeeded",
        inputs: [fixture.volumeRef],
        observationRef: {
          observationId: "obs-bound-1",
          imageAssetId: fixture.pinnedObservationAssetId,
          plane: "axial",
          sliceIndex: 3,
          segmentIds: ["seg-tumor"],
        },
      },
    })
    await registry.execute({
      operationId: "run.complete",
      principal: editAgent,
      workspaceId: "ws-ms39",
      projectId: "proj-a",
      idempotencyKey: "k-run-bound-complete",
      input: {
        runId: "run-grant-bound",
        status: "completed",
        terminalReason: "Done before grant cancel.",
      },
    })
    await registry.execute({
      operationId: "run.archive",
      principal: editAgent,
      workspaceId: "ws-ms39",
      projectId: "proj-a",
      idempotencyKey: "k-run-bound-archive",
      input: { runId: "run-grant-bound" },
    })

    // B3: Active edit commentGrant-bound caller MUST NOT recompute an unrelated unbound (commentGrantId === null) run!
    await expect(
      registry.execute({
        operationId: "run.recompute",
        principal: editAgent,
        workspaceId: "ws-ms39",
        projectId: "proj-a",
        idempotencyKey: "k-recomp-unbound-by-runid",
        input: { runId: fixture.runId },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "COMMENT_GRANT_MISMATCH" }),
    })
    await expect(
      registry.execute({
        operationId: "run.recompute",
        principal: editAgent,
        workspaceId: "ws-ms39",
        projectId: "proj-a",
        idempotencyKey: "k-recomp-unbound-by-manifest",
        input: { manifest: fixture.manifestV1Ref },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "COMMENT_GRANT_MISMATCH" }),
    })

    // Cancel/revoke the comment grant
    await registry.execute({
      operationId: "comment.cancelDelivery",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-a",
      idempotencyKey: "k-cancel-edit-grant",
      input: {
        deliveryId: editGrant.deliveryId,
        reason: "Revoking agent grant after archive.",
      },
    })

    // Revoked grant MUST fail run.recompute with 403 COMMENT_GRANT_INACTIVE
    await expect(
      registry.execute({
        operationId: "run.recompute",
        principal: editAgent,
        workspaceId: "ws-ms39",
        projectId: "proj-a",
        idempotencyKey: "k-recomp-revoked-grant",
        input: { runId: "run-grant-bound" },
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: expect.objectContaining({ reason: "COMMENT_GRANT_INACTIVE" }),
    })

    // Revoked grant on run.replay MUST explicitly diagnose PERMISSION_REVOKED and strictly redact all payload data
    const revReplayExec = await registry.execute({
      operationId: "run.replay",
      principal: editAgent,
      workspaceId: "ws-ms39",
      projectId: "proj-a",
      input: { runId: "run-grant-bound" },
    })
    if (revReplayExec.kind !== "sync") throw new Error("Expected sync")
    const revReplay = RunReplayOutputSchema.parse(revReplayExec.response.data)
    expect(revReplay.replayStatus).toBe("unavailable")
    expect(revReplay.revokedEvidenceCount).toBe(1)
    expect(revReplay.evidence[0]!.missingReason).toBe("PERMISSION_REVOKED")
    expect(revReplay.evidence[0]!.diagnosticCode).toBe("COMMENT_GRANT_REVOKED")
    expect(revReplay.evidence[0]!.substitutedWithNewer).toBe(false)
    expect(revReplay.evidence[0]!.pinnedAsset).toBeNull()
    expect(revReplay.evidence[0]!.reconstructionRecipe).toBeNull()
    expect(revReplay.evidence[0]!.spatialMapping).toBeNull()
    expect(revReplay.evidence[0]!.label).toBeNull()
    expect(revReplay.inputRevisions).toEqual([])
    expect(revReplay.verdictSnapshots).toEqual([])
    expect(revReplay.terminalReason).toBeNull()
    for (const s of revReplay.steps) {
      expect(s.params).toEqual({})
      expect(s.inputs).toEqual([])
      expect(s.outputs).toEqual([])
      expect(s.outputContentDigests).toEqual({})
    }
    expect(existsSync(store.paths.dbPath)).toBe(true)
  })

  it("B4 & Polish 3: compares pure sync deterministic ops truthfully (EXACT_MATCH / WITHIN_TOLERANCE / MISMATCH, never comparing output vs input recipe digest) and skips probe.syncRead", async () => {
    const rootDir = makeTempDir("ms39-b4-sync-compare-")
    const store = WorkspaceStore.open({
      workspaceDir: rootDir,
      workspaceId: "ws-ms39",
    })
    openStores.push(store)

    const fixture = seedCompleteRunArchiveFixture({
      store,
      projectId: "proj-b4",
      runId: "run-b4-seed",
      suffix: "b4seed",
    })
    const registry = new OperationRegistry({ resolveStore: () => store })
    registerDefaultCoreOperations(registry)
    const clinician = makePrincipal("clinician-b4", ALL_PERMS)

    // Execute a real spatial.compareGrids first to get its authentic deterministic output
    const cgInput = {
      source: fixture.volumeRef,
      target: fixture.segmentationRef,
      toleranceMm: 1e-4,
    }
    const cgExec = await registry.execute({
      operationId: "spatial.compareGrids",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-b4",
      input: cgInput,
    })
    if (cgExec.kind !== "sync") throw new Error("Expected sync")
    const realCgOutput = cgExec.response.data as Record<string, unknown>
    const driftedCgOutput = {
      ...realCgOutput,
      maxCornerDeltaMm: 0.0002,
    }

    await registry.execute({
      operationId: "run.create",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-b4",
      idempotencyKey: "k-b4-create",
      input: {
        runId: "run-b4-sync",
        title: "Sync op comparison truthfulness",
        inputRevisions: [
          { role: "volume", artifact: fixture.volumeRef },
          { role: "segmentation", artifact: fixture.segmentationRef },
        ],
      },
    })

    // Step 1: exact matching expectedOutput baseline + observationRef (recipe)
    await registry.execute({
      operationId: "run.recordStep",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-b4",
      idempotencyKey: "k-b4-step-exact",
      input: {
        runId: "run-b4-sync",
        stepId: "step-cg-exact",
        parentStepId: "step-init",
        eventKind: "observation.recorded",
        operationId: "spatial.compareGrids",
        stepStatus: "succeeded",
        params: { ...cgInput, expectedOutput: realCgOutput },
        inputs: [fixture.volumeRef, fixture.segmentationRef],
        observationRef: {
          observationId: "obs-cg-exact",
          plane: "axial",
          sliceIndex: 2,
        },
      },
    })

    // Step 2: drifted expectedOutput baseline (0.0002 mm drift)
    await registry.execute({
      operationId: "run.recordStep",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-b4",
      idempotencyKey: "k-b4-step-drift",
      input: {
        runId: "run-b4-sync",
        stepId: "step-cg-drift",
        parentStepId: "step-cg-exact",
        eventKind: "step.recorded",
        operationId: "spatial.compareGrids",
        stepStatus: "succeeded",
        params: { ...cgInput, expectedOutput: driftedCgOutput },
        inputs: [fixture.volumeRef, fixture.segmentationRef],
      },
    })

    // Step 3: NO output baseline recorded (must NOT fabricate EXACT_MATCH!)
    await registry.execute({
      operationId: "run.recordStep",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-b4",
      idempotencyKey: "k-b4-step-nobase",
      input: {
        runId: "run-b4-sync",
        stepId: "step-cg-nobase",
        parentStepId: "step-cg-drift",
        eventKind: "observation.recorded",
        operationId: "spatial.compareGrids",
        stepStatus: "succeeded",
        params: cgInput,
        inputs: [fixture.volumeRef, fixture.segmentationRef],
        observationRef: {
          observationId: "obs-cg-nobase",
          plane: "axial",
          sliceIndex: 2,
        },
      },
    })

    // Step 4: probe.syncRead (non-project-scoped op -> must be skipped_non_deterministic!)
    await registry.execute({
      operationId: "run.recordStep",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-b4",
      idempotencyKey: "k-b4-step-probe",
      input: {
        runId: "run-b4-sync",
        stepId: "step-probe-sync",
        parentStepId: "step-cg-nobase",
        eventKind: "step.recorded",
        operationId: "probe.syncRead",
        stepStatus: "succeeded",
        params: { echo: "hello" },
      },
    })

    await registry.execute({
      operationId: "run.complete",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-b4",
      idempotencyKey: "k-b4-complete",
      input: {
        runId: "run-b4-sync",
        status: "completed",
        terminalReason: "Completed sync comparison steps.",
      },
    })
    await registry.execute({
      operationId: "run.archive",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-b4",
      idempotencyKey: "k-b4-archive",
      input: { runId: "run-b4-sync" },
    })

    // Recompute with loose tolerance 0.001 -> exact=EXACT_MATCH, drift=WITHIN_TOLERANCE, nobase=MISMATCH, probe.syncRead=skipped
    const recLooseExec = await registry.execute({
      operationId: "run.recompute",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-b4",
      idempotencyKey: "k-b4-recomp-loose",
      input: {
        runId: "run-b4-sync",
        newRunId: "run-b4-recomp-loose",
        numericTolerance: 0.001,
      },
    })
    if (recLooseExec.kind !== "sync") throw new Error("Expected sync")
    const recLoose = RunRecomputeOutputSchema.parse(recLooseExec.response.data)

    const cExact = recLoose.stepComparisons.find(
      (c) => c.sourceStepId === "step-cg-exact",
    )!
    expect(cExact.comparisonStatus).toBe("EXACT_MATCH")
    expect(cExact.digestMatch).toBe(true)
    expect(cExact.withinTolerance).toBe(true)
    expect(cExact.maxAbsDiff).toBe(0)

    const cDriftLoose = recLoose.stepComparisons.find(
      (c) => c.sourceStepId === "step-cg-drift",
    )!
    expect(cDriftLoose.comparisonStatus).toBe("WITHIN_TOLERANCE")
    expect(cDriftLoose.digestMatch).toBe(false)
    expect(cDriftLoose.withinTolerance).toBe(true)
    expect(cDriftLoose.maxAbsDiff).toBeCloseTo(0.0002, 6)

    const cNoBase = recLoose.stepComparisons.find(
      (c) => c.sourceStepId === "step-cg-nobase",
    )!
    expect(cNoBase.comparisonStatus).toBe("MISMATCH")
    expect(cNoBase.digestMatch).toBe(false)
    expect(cNoBase.withinTolerance).toBe(false)

    const cProbe = recLoose.stepComparisons.find(
      (c) => c.sourceStepId === "step-probe-sync",
    )!
    expect(cProbe.status).toBe("skipped_non_deterministic")

    // Recompute drift step with tight tolerance 1e-6 -> MISMATCH (withinTolerance === false)
    const recTightExec = await registry.execute({
      operationId: "run.recompute",
      principal: clinician,
      workspaceId: "ws-ms39",
      projectId: "proj-b4",
      idempotencyKey: "k-b4-recomp-tight",
      input: {
        runId: "run-b4-sync",
        newRunId: "run-b4-recomp-tight",
        stepIds: ["step-cg-drift"],
        numericTolerance: 1e-6,
      },
    })
    if (recTightExec.kind !== "sync") throw new Error("Expected sync")
    const recTight = RunRecomputeOutputSchema.parse(recTightExec.response.data)
    expect(recTight.overallComparisonStatus).toBe("MISMATCH")
    expect(recTight.stepComparisons[0]!.comparisonStatus).toBe("MISMATCH")
    expect(recTight.stepComparisons[0]!.digestMatch).toBe(false)
    expect(recTight.stepComparisons[0]!.withinTolerance).toBe(false)
  })
})
