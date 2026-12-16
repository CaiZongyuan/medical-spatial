import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import {
  RunArchiveOutputSchema,
  RunRecomputeOutputSchema,
  RunReplayOutputSchema,
  SERVICE_PERMISSIONS,
  SpatialVolumeOutputSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  seedCompleteRunArchiveFixture,
  seedDegradedRunArchiveFixture,
} from "@medical-spatial/core"
import {
  createClient,
  isAsyncOperationResponse,
} from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import { ensureWorkspaceService } from "../src/service-manager.js"

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..")
const CLI_DIST_PATH = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")

function resolveVenvPython(): string {
  const win = join(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(win)) return win
  return join(ENGINE_DIR, ".venv", "bin", "python")
}

function synthesizeNiftiCase(outRoot: string): {
  volPath: string
  masksDir: string
} {
  const script = `
import json, pathlib, sys
import numpy as np
from medical_spatial_engine.nifti_io import write_nifti_file

out_root = pathlib.Path(sys.argv[1])
out_root.mkdir(parents=True, exist_ok=True)
masks_dir = out_root / "masks"
masks_dir.mkdir(parents=True, exist_ok=True)

nx, ny, nz = 32, 32, 8
affine_ras = np.array([
    [-1.25, 0.0, 0.0, 40.0],
    [0.0, -1.5, 0.0, 30.0],
    [0.0, 0.0, 2.5, -10.0],
    [0.0, 0.0, 0.0, 1.0],
], dtype=np.float64)

vol = np.zeros((nz, ny, nx), dtype=np.int16)
vol[1:7, 4:28, 4:28] = 65
vol[3:5, 10:18, 10:18] = 140
vol_path = out_root / "ref_ct.nii.gz"
write_nifti_file(vol_path, vol, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)

tumor1 = np.zeros((nz, ny, nx), dtype=np.uint8)
tumor1[3:5, 10:18, 10:18] = 1
write_nifti_file(masks_dir / "tumor1.nii.gz", tumor1, affine_ras, qform_code=1, sform_code=1, spatial_unit_code=2)

print(json.dumps({"volPath": str(vol_path), "masksDir": str(masks_dir)}))
`
  const out = execFileSync(resolveVenvPython(), ["-c", script, outRoot], {
    cwd: ENGINE_DIR,
    encoding: "utf8",
  })
  return JSON.parse(out.trim()) as { volPath: string; masksDir: string }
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

interface CliRunResult {
  exitCode: number
  stdout: string
  stderr: string
}

async function runCliSubprocess(
  args: string[],
  env?: Record<string, string>,
): Promise<CliRunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST_PATH, ...args],
      {
        cwd: REPO_ROOT,
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ...(env ?? {}) },
      },
    )
    return { exitCode: 0, stdout, stderr }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    }
  }
}

const tempDirs: string[] = []
const closeClosers: Array<() => Promise<void>> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (closeClosers.length > 0) {
    try {
      await closeClosers.pop()?.()
    } catch {
      // ignore close errors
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

describe("MS-39 (RUN-01.b) HTTP / SDK / CLI E2E: Archive, Cache Wipe, Session Close, Zero-Mutation Replay & Real Python Worker Recompute", () => {
  it(
    "executes full M4 Ship workflow: real Python image.slice + spatial.volume -> archive @1 -> late human review.approve -> archive @2 -> close agent + wipe cache + restart server -> zero-mutation read-only replay & exact independent recompute across REST, SDK & CLI",
    async () => {
      const wsDir = makeTempDir("ms39-e2e-ws-")
      const dataDir = makeTempDir("ms39-e2e-data-")
      const niftiCase = synthesizeNiftiCase(dataDir)
      const wsId = "ws-ms39-e2e"
      const projectId = "proj-case"

      const svc1 = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: wsId,
        hostName: "ms39-e2e-host",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        allowedImportRoots: [dataDir],
      })
      if (!svc1.isOwner) throw new Error("Expected owned service.")
      closeClosers.push(async () => {
        await svc1.stop()
      })

      const store1 = svc1.workspaceRegistry.getMountedWorkspace(wsId).store
      store1.createProject({ projectId, name: "MS-39 E2E Case" })
      store1.createProject({ projectId: "proj-other", name: "Other Project" })

      const clinicianTok = svc1.authManager.issueCredential({
        principal: {
          actorId: "clinician-ms39",
          actorType: "human",
          principalKind: "cli",
          allowedWorkspaces: [wsId],
          allowedProjects: [projectId],
          permissions: ALL_PERMS,
        },
      })
      const agentTok = svc1.authManager.issueCredential({
        principal: {
          actorId: "agent-ms39",
          actorType: "agent",
          principalKind: "cli",
          allowedWorkspaces: [wsId],
          allowedProjects: [projectId],
          permissions: ALL_PERMS.filter(
            (p) =>
              p !== SERVICE_PERMISSIONS.REVIEW_APPROVE &&
              p !== SERVICE_PERMISSIONS.REVIEW_REJECT,
          ),
        },
      })

      const clinicianClient = createClient({
        baseUrl: svc1.baseUrl,
        token: clinicianTok.token,
        workspaceId: wsId,
      })
      const agentClient = createClient({
        baseUrl: svc1.baseUrl,
        token: agentTok.token,
        workspaceId: wsId,
      })
      const clinicianProj = clinicianClient.projects.open(projectId, {
        workspaceId: wsId,
      })
      const agentProj = agentClient.projects.open(projectId, {
        workspaceId: wsId,
      })

      // 1. Import real NIfTI CT + binary tumor segmentation
      const volImported = await clinicianProj.nifti.importVolume({
        source: { kind: "directory", path: dataDir, fileName: "ref_ct.nii.gz" },
        volumeArtifactId: "vol-ms39-e2e",
        idempotencyKey: "k-ms39-vol",
      })
      const segImported = await clinicianProj.nifti.importMask({
        referenceVolume: volImported.volume,
        source: { kind: "directory", path: niftiCase.masksDir },
        segments: [
          { segmentId: "seg-tumor", label: "Tumor", fileName: "tumor1.nii.gz" },
        ],
        segmentationArtifactId: "seg-ms39-e2e",
        idempotencyKey: "k-ms39-seg",
      })
      const volRef = volImported.volume
      const segRef = segImported.segmentation

      // 2. Agent creates Research Run
      const runId = "run-ms39-e2e"
      await agentProj.runs.create({
        runId,
        title: "MS-39 tumor boundary & volume verification",
        question: "Capture axial z=3 evidence and verify tumor volume.",
        inputRevisions: [
          { role: "volume", artifact: volRef },
          { role: "segmentation", artifact: segRef },
        ],
        idempotencyKey: "k-ms39-run-create",
      })

      // 3. Agent runs real Python Worker image.slice -> lossless PNG in cache/derived
      const sliceObs = await agentProj.observations.slice({
        volume: volRef,
        plane: "axial",
        sliceIndex: 3,
        windowWidth: 400,
        windowLevel: 40,
      })
      const origPngBytes = (
        await agentClient.assets.read(sliceObs.image.assetId, {
          workspaceId: wsId,
          projectId,
        })
      ).bytes
      const origPngSha = createHash("sha256").update(origPngBytes).digest("hex")
      expect(origPngSha).toBe(sliceObs.image.sha256)

      await agentProj.runs.recordStep({
        runId,
        stepId: "step-obs-axial3",
        parentStepId: "step-init",
        eventKind: "observation.recorded",
        operationId: "image.slice",
        operationVersion: "1.0.0",
        stepStatus: "succeeded",
        params: {
          volume: volRef,
          plane: "axial",
          sliceIndex: 3,
          windowWidth: 400,
          windowLevel: 40,
        },
        inputs: [volRef],
        observationRef: {
          observationId: sliceObs.observationId,
          imageAssetId: sliceObs.image.assetId,
          plane: sliceObs.plane,
          sliceIndex: sliceObs.sliceIndex,
          widthPx: sliceObs.widthPx,
          heightPx: sliceObs.heightPx,
          label: "Axial slice z=3",
          spatialMapping: {
            frameId: sliceObs.frameId,
            plane: sliceObs.plane,
            sliceIndex: sliceObs.sliceIndex,
            pixelConvention: sliceObs.pixelConvention,
            originLPS: sliceObs.originLPS,
            stepULPS: sliceObs.stepULPS,
            stepVLPS: sliceObs.stepVLPS,
            actualVoxelBounds: sliceObs.actualVoxelBounds,
            requestedVoxelBounds: sliceObs.requestedVoxelBounds,
            clipped: sliceObs.clipped,
            missingFrameFlag: sliceObs.missingFrameFlag,
            windowWidth: sliceObs.windowWidth,
            windowLevel: sliceObs.windowLevel,
            transformsApplied: sliceObs.transformsApplied,
          },
        },
        durationMs: 22,
        idempotencyKey: "k-ms39-step-obs",
      })

      // 4. Agent runs real Python Worker spatial.volume -> deterministic measurement artifact
      const volOp = await agentProj.executeOperation(
        "spatial.volume",
        { segmentation: segRef },
        { idempotencyKey: "k-ms39-vol-compute" },
      )
      expect(isAsyncOperationResponse(volOp)).toBe(true)
      if (!isAsyncOperationResponse(volOp)) throw new Error("Expected async job")
      const volJob = await agentClient.waitForJob(volOp.jobId, {
        workspaceId: wsId,
      })
      expect(volJob.status).toBe("succeeded")
      const volOut = SpatialVolumeOutputSchema.parse(volJob.result)

      await agentProj.runs.recordStep({
        runId,
        stepId: "step-spatial-vol",
        parentStepId: "step-obs-axial3",
        eventKind: "job.linked",
        operationId: "spatial.volume",
        operationVersion: "1.0.0",
        stepStatus: "succeeded",
        params: { segmentation: segRef },
        inputs: [segRef],
        outputs: [volOut.measurement],
        jobId: volJob.jobId,
        receiptOperationId: volJob.receipt?.operationId,
        durationMs: 35,
        idempotencyKey: "k-ms39-step-vol",
      })

      // 5. Agent opens draft, validates, submits review, links review, and completes run
      const draftRes = await agentProj.drafts.create({
        base: segRef,
        idempotencyKey: "k-ms39-draft",
      })
      const valRes = await agentProj.reviews.validateCandidate({
        candidate: segRef,
        draftId: draftRes.draft.draftId,
      })
      expect(valRes.report.passed).toBe(true)
      const subRes = await agentProj.reviews.submit({
        draftId: draftRes.draft.draftId,
        expectedCandidate: segRef,
        validationId: valRes.report.validationId,
        expectedContentHash: valRes.report.contentHash,
        idempotencyKey: "k-ms39-submit",
      })
      const reviewId = subRes.review.reviewId

      await agentProj.runs.recordStep({
        runId,
        stepId: "step-submit-review",
        parentStepId: "step-spatial-vol",
        eventKind: "review.linked",
        operationId: "draft.submitReview",
        operationVersion: "1.0.0",
        stepStatus: "succeeded",
        params: { reviewId },
        inputs: [segRef],
        reviewId,
        receiptOperationId: subRes.receipt.operationId,
        durationMs: 10,
        idempotencyKey: "k-ms39-step-rev",
      })

      await agentProj.runs.complete({
        runId,
        status: "completed",
        terminalReason: "Evidence captured and candidate submitted for review.",
        idempotencyKey: "k-ms39-complete",
      })

      // 6. Archive run via CLI -> manifest @1 (sequenceRange 1..5, review pending)
      const cliEnv = {
        MS_SERVICE_URL: svc1.baseUrl,
        MS_WORKSPACE_ID: wsId,
        MS_PROJECT_ID: projectId,
        MS_TOKEN: clinicianTok.token,
      }
      const cliArchive = await runCliSubprocess(
        [
          "run",
          "archive",
          "--run",
          runId,
          "--reason",
          "M4 Ship initial evidence archive",
          "--idempotency-key",
          "k-cli-ms39-archive-1",
          "--json",
        ],
        cliEnv,
      )
      expect(cliArchive.exitCode, cliArchive.stderr).toBe(0)
      const cliArchiveJson = JSON.parse(cliArchive.stdout) as {
        ok: boolean
        operationId: string
        data: unknown
      }
      expect(cliArchiveJson.ok).toBe(true)
      expect(cliArchiveJson.operationId).toBe("run.archive")
      const archivedV1 = RunArchiveOutputSchema.parse(cliArchiveJson.data)
      expect(archivedV1.manifestRef).toEqual({
        id: `run-archive-${runId}`,
        revision: 1,
      })
      expect(archivedV1.manifest.sequenceRange).toEqual({
        fromSequence: 1,
        toSequence: 5,
      })
      expect(archivedV1.manifest.verdictSnapshots[0]!.status).toBe("pending")
      const pinnedObsAssetId =
        archivedV1.manifest.observationEvidence[0]!.pinnedAsset!.assetId
      expect(
        archivedV1.manifest.observationEvidence[0]!.pinnedAsset!.sha256,
      ).toBe(origPngSha)
      expect(containsLocalFilesystemPath(cliArchive.stdout)).toBe(false)

      // 7. Late human verdict arrives AFTER archive -> appends seq=6 & creates manifest @2
      await clinicianProj.reviews.approve({
        reviewId,
        expectedCandidate: segRef,
        expectedBaseApproved: null,
        expectedContentHash: valRes.report.contentHash,
        validationId: valRes.report.validationId,
        reason: "Clinician verified axial z=3 and volume measurement.",
        idempotencyKey: "k-ms39-approve",
      })
      const approvedHeadBeforeRestart = store1.getApprovedHead(segRef.id)
      expect(approvedHeadBeforeRestart).toEqual(segRef)

      // 8. CLOSE original agent session, revoke agent token, WIPE ephemeral cache, STOP & RESTART server!
      svc1.authManager.revokeToken(agentTok.token)
      const cacheClear = store1.clearEphemeralCache()
      expect(cacheClear.clearedFilesCount).toBeGreaterThanOrEqual(1)
      expect(cacheClear.protectedArchivedAssetsCount).toBeGreaterThanOrEqual(2)
      await svc1.stop()

      const svc2 = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: wsId,
        hostName: "ms39-e2e-host-2",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        allowedImportRoots: [dataDir],
      })
      if (!svc2.isOwner) throw new Error("Expected owned service.")
      closeClosers.push(async () => {
        await svc2.stop()
      })

      const store2 = svc2.workspaceRegistry.getMountedWorkspace(wsId).store
      expect(store2.verifyWorkspace().ok).toBe(true)

      const freshReviewerTok = svc2.authManager.issueCredential({
        principal: {
          actorId: "reviewer-new-client",
          actorType: "human",
          principalKind: "cli",
          allowedWorkspaces: [wsId],
          allowedProjects: [projectId],
          permissions: ALL_PERMS,
        },
      })
      const freshClient = createClient({
        baseUrl: svc2.baseUrl,
        token: freshReviewerTok.token,
        workspaceId: wsId,
      })
      const freshProj = freshClient.projects.open(projectId, {
        workspaceId: wsId,
      })
      const freshCliEnv = {
        MS_SERVICE_URL: svc2.baseUrl,
        MS_WORKSPACE_ID: wsId,
        MS_PROJECT_ID: projectId,
        MS_TOKEN: freshReviewerTok.token,
      }

      // 9. ZERO-SIDE-EFFECT READ-ONLY REPLAY via SDK, REST GET, AND CLI on BOTH @1 and @2!
      const countersBeforeReplay = store2.getSqliteMutationCounters()

      // 9a. SDK replay @1 (old immutable revision: 1..5, review still pending)
      const sdkReplayV1 = await freshProj.runs.replay({
        runId,
        manifestRevision: 1,
      })
      expect(sdkReplayV1.manifestRef).toEqual({
        id: `run-archive-${runId}`,
        revision: 1,
      })
      expect(sdkReplayV1.availableManifestRevisions).toEqual([1, 2])
      expect(sdkReplayV1.sequenceRange).toEqual({
        fromSequence: 1,
        toSequence: 5,
      })
      expect(sdkReplayV1.verdictSnapshots[0]!.status).toBe("pending")
      expect(sdkReplayV1.replayStatus).toBe("complete")
      expect(sdkReplayV1.sideEffects).toEqual({
        jobsCreated: 0,
        writeReceiptsCreated: 0,
        modelCalls: 0,
        scriptExecutions: 0,
      })

      // 9b. Dedicated REST GET /v1/runs/:runId/replay (defaults to latest @2: 1..6, review approved)
      const restReplayRes = await fetch(
        `${svc2.baseUrl}/v1/runs/${encodeURIComponent(runId)}/replay?workspaceId=${encodeURIComponent(wsId)}&projectId=${encodeURIComponent(projectId)}`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${freshReviewerTok.token}` },
        },
      )
      expect(restReplayRes.status).toBe(200)
      const restReplayBody = (await restReplayRes.json()) as {
        ok: boolean
        data: unknown
      }
      expect(restReplayBody.ok).toBe(true)
      const restReplayV2 = RunReplayOutputSchema.parse(restReplayBody.data)
      expect(restReplayV2.manifestRef.revision).toBe(2)
      expect(restReplayV2.sequenceRange).toEqual({
        fromSequence: 1,
        toSequence: 6,
      })
      expect(restReplayV2.verdictSnapshots[0]!.status).toBe("approved")
      expect(restReplayV2.replayStatus).toBe("complete")

      // 9c. CLI medical run replay --run ... --manifest-rev 2 --json
      const cliReplay = await runCliSubprocess(
        ["run", "replay", "--run", runId, "--manifest-rev", "2", "--json"],
        freshCliEnv,
      )
      expect(cliReplay.exitCode, cliReplay.stderr).toBe(0)
      const cliReplayJson = JSON.parse(cliReplay.stdout) as {
        ok: boolean
        operationId: string
        data: unknown
      }
      expect(cliReplayJson.ok).toBe(true)
      expect(cliReplayJson.operationId).toBe("run.replay")
      const cliReplayData = RunReplayOutputSchema.parse(cliReplayJson.data)
      expect(cliReplayData.manifestRef.revision).toBe(2)
      expect(containsLocalFilesystemPath(cliReplay.stdout)).toBe(false)

      // 9d. Download archived observation PNG asset AFTER cache wipe & server restart -> byte-for-byte identical!
      const downloadedArchivedPng = await freshClient.assets.read(
        pinnedObsAssetId,
        { workspaceId: wsId, projectId },
      )
      expect(
        createHash("sha256").update(downloadedArchivedPng.bytes).digest("hex"),
      ).toBe(origPngSha)

      // 9e. Assert literally ZERO SQLite mutations across all 3 replay calls + asset read!
      const countersAfterReplay = store2.getSqliteMutationCounters()
      expect(countersAfterReplay).toEqual(countersBeforeReplay)

      // 10. AUTHORIZED INDEPENDENT RECOMPUTE via CLI (runs REAL Python worker image.slice + spatial.volume!)
      const newRunId = "run-ms39-recompute"
      const cliRecompute = await runCliSubprocess(
        [
          "run",
          "recompute",
          "--run",
          runId,
          "--manifest-rev",
          "1",
          "--new-run-id",
          newRunId,
          "--tolerance",
          "1e-6",
          "--reason",
          "M4 Ship independent verification recompute",
          "--idempotency-key",
          "k-cli-ms39-recompute-1",
          "--json",
        ],
        freshCliEnv,
      )
      expect(cliRecompute.exitCode, cliRecompute.stderr).toBe(0)
      const cliRecomputeJson = JSON.parse(cliRecompute.stdout) as {
        ok: boolean
        operationId: string
        data: unknown
      }
      expect(cliRecomputeJson.ok).toBe(true)
      expect(cliRecomputeJson.operationId).toBe("run.recompute")
      const recomputed = RunRecomputeOutputSchema.parse(cliRecomputeJson.data)

      expect(recomputed.sourceRunId).toBe(runId)
      expect(recomputed.sourceManifestRef).toEqual({
        id: `run-archive-${runId}`,
        revision: 1,
      })
      expect(recomputed.newRunId).toBe(newRunId)
      expect(recomputed.newRun.derivedFromRunId).toBe(runId)
      expect(recomputed.newRun.sourceManifestRef).toEqual({
        id: `run-archive-${runId}`,
        revision: 1,
      })
      expect(recomputed.actorId).toBe("reviewer-new-client")
      expect(recomputed.overallComparisonStatus).toBe("EXACT_MATCH")
      expect(recomputed.originalRunPreserved).toBe(true)
      expect(recomputed.approvedHeadMutated).toBe(false)
      expect(store2.getApprovedHead(segRef.id)).toEqual(
        approvedHeadBeforeRestart,
      )

      const recomputedObsComp = recomputed.stepComparisons.find(
        (c) => c.sourceStepId === "step-obs-axial3",
      )
      expect(recomputedObsComp?.comparisonStatus).toBe("EXACT_MATCH")
      expect(recomputedObsComp?.digestMatch).toBe(true)
      expect(recomputedObsComp?.recomputedDigestSha256).toBe(origPngSha)

      const recomputedVolComp = recomputed.stepComparisons.find(
        (c) => c.sourceStepId === "step-spatial-vol",
      )
      expect(recomputedVolComp?.comparisonStatus).toBe("EXACT_MATCH")
      expect(recomputedVolComp?.digestMatch).toBe(true)
      expect(recomputedVolComp?.maxAbsDiff).toBe(0)
      expect(containsLocalFilesystemPath(cliRecompute.stdout)).toBe(false)

      // Original run & manifests @1/@2 stay 100% intact and queryable
      const origStillThere = await freshProj.runs.inspect(runId)
      expect(origStillThere.run.runId).toBe(runId)
      expect(origStillThere.run.latestArchiveRef).toEqual({
        id: `run-archive-${runId}`,
        revision: 2,
      })
    },
    120_000,
  )

  it("diagnoses EVIDENCE_MISSING, EVIDENCE_DIGEST_MISMATCH, PERMISSION_REVOKED over HTTP & blocks cross-project/segment-unauthorized access on REST & artifacts", async () => {
    const wsDir = makeTempDir("ms39-degraded-api-")
    const wsId = "ws-ms39-deg"
    const svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId: wsId,
      hostName: "ms39-deg-host",
      mode: "standalone",
      port: 0,
      persistentWorker: false,
    })
    if (!svc.isOwner) throw new Error("Expected owned service.")
    closeClosers.push(async () => {
      await svc.stop()
    })

    const store = svc.workspaceRegistry.getMountedWorkspace(wsId).store
    const deg = seedDegradedRunArchiveFixture({
      store,
      projectId: "proj-deg",
      runId: "run-deg-api",
      suffix: "degapi",
    })
    store.createProject({ projectId: "proj-other", name: "Other" })

    const narrowTok = svc.authManager.issueCredential({
      principal: {
        actorId: "viewer-narrow-api",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: [wsId],
        allowedProjects: ["proj-deg"],
        allowedSegments: ["seg-tumor"],
        permissions: ALL_PERMS,
      },
    })
    const otherProjTok = svc.authManager.issueCredential({
      principal: {
        actorId: "user-other-proj",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: [wsId],
        allowedProjects: ["proj-other"],
        permissions: ALL_PERMS,
      },
    })

    // 1. Degraded GET /v1/runs/:runId/replay explicitly reports all 3 missing reasons with zero substitution
    const degRes = await fetch(
      `${svc.baseUrl}/v1/runs/${encodeURIComponent(deg.runId)}/replay?workspaceId=${encodeURIComponent(wsId)}&projectId=proj-deg`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${narrowTok.token}` },
      },
    )
    expect(degRes.status).toBe(200)
    const degBody = (await degRes.json()) as { ok: boolean; data: unknown }
    const degReplay = RunReplayOutputSchema.parse(degBody.data)
    expect(degReplay.replayStatus).toBe("unavailable")
    expect(degReplay.missingEvidenceCount).toBe(1)
    expect(degReplay.corruptEvidenceCount).toBe(1)
    expect(degReplay.revokedEvidenceCount).toBe(1)
    expect(degReplay.evidence.map((e) => e.missingReason)).toEqual([
      "EVIDENCE_MISSING",
      "EVIDENCE_DIGEST_MISMATCH",
      "PERMISSION_REVOKED",
    ])
    expect(degReplay.evidence.every((e) => e.substitutedWithNewer === false)).toBe(
      true,
    )
    // B1: Verify PERMISSION_REVOKED evidence item is strictly redacted (no assetId/spatialMapping/recipe leak)
    const revokedEv = degReplay.evidence[2]!
    expect(revokedEv.pinnedAsset).toBeNull()
    expect(revokedEv.reconstructionRecipe).toBeNull()
    expect(revokedEv.spatialMapping).toBeNull()
    expect(revokedEv.label).toBeNull()
    expect(containsLocalFilesystemPath(JSON.stringify(degBody))).toBe(false)

    // Polish 2: manifestId without manifestRevision returns 400 INVALID_ARGUMENT
    const missingRevRes = await fetch(
      `${svc.baseUrl}/v1/runs/${encodeURIComponent(deg.runId)}/replay?workspaceId=${encodeURIComponent(wsId)}&projectId=proj-deg&manifestId=${encodeURIComponent(deg.manifestRef.id)}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${narrowTok.token}` },
      },
    )
    expect(missingRevRes.status).toBe(400)

    // B1 Part 2: GET /v1/assets/:assetId MUST fail closed (403) for narrowed allowedSegments token
    const narrowAssetRes = await fetch(
      `${svc.baseUrl}/v1/assets/${encodeURIComponent(deg.unauthorizedSegmentAssetId)}?workspaceId=${encodeURIComponent(wsId)}&projectId=proj-deg`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${narrowTok.token}` },
      },
    )
    expect(narrowAssetRes.status).toBe(403)

    // 2. Direct GET /v1/artifacts/:id/revisions/:rev enforces segment scope on kind='research-run' -> 403!
    const artRes = await fetch(
      `${svc.baseUrl}/v1/artifacts/${encodeURIComponent(deg.manifestRef.id)}/revisions/${deg.manifestRef.revision}?workspaceId=${encodeURIComponent(wsId)}&projectId=proj-deg`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${narrowTok.token}` },
      },
    )
    expect(artRes.status).toBe(403)

    // B1 & B2: Verify revoked commentGrantId AND mismatched/narrower active commentGrantId fail closed (403)
    // on BOTH GET /v1/assets/:assetId AND GET /v1/artifacts/:id/revisions/:rev!
    const completeFixture = seedCompleteRunArchiveFixture({
      store,
      projectId: "proj-deg",
      runId: "run-grant-http",
      suffix: "ghttp",
    })
    const adminTok = svc.authManager.issueCredential({
      principal: {
        actorId: "clinician-deg-admin",
        actorType: "human",
        principalKind: "cli",
        allowedWorkspaces: [wsId],
        allowedProjects: ["proj-deg"],
        permissions: ALL_PERMS,
      },
    })
    const adminClient = createClient({
      baseUrl: svc.baseUrl,
      token: adminTok.token,
      workspaceId: wsId,
    })
    const adminProj = adminClient.projects.open("proj-deg", {
      workspaceId: wsId,
    })
    const cmt = await adminProj.comments.create({
      volume: completeFixture.volumeRef,
      target: completeFixture.segmentationRef,
      segmentId: "seg-tumor",
      frameId: "frame-ghttp",
      anchor: { kind: "point", pointLPS: [0, 0, 0] },
      message: "Check grant enforcement on REST endpoints.",
      idempotencyKey: "k-cmt-ghttp",
    })
    const sent = await adminProj.comments.send({
      commentId: cmt.comment.commentId,
      intent: "edit",
      allowedSegments: ["seg-tumor"],
      roi: { roiIjk: [0, 16, 0, 16, 0, 8] },
      idempotencyKey: "k-send-ghttp",
    })
    const grantBoundTok = svc.authManager.issueCredential({
      principal: {
        actorId: "agent-ghttp",
        actorType: "agent",
        principalKind: "cli",
        allowedWorkspaces: [wsId],
        allowedProjects: ["proj-deg"],
        commentGrantId: sent.grant.grantId,
        permissions: ALL_PERMS.filter(
          (p) =>
            p !== SERVICE_PERMISSIONS.REVIEW_APPROVE &&
            p !== SERVICE_PERMISSIONS.REVIEW_REJECT,
        ),
      },
    })

    // Active mismatched grant (unbound run) -> 403 on BOTH /v1/artifacts and /v1/assets and /v1/runs/:id/recompute!
    const mismatchArtRes = await fetch(
      `${svc.baseUrl}/v1/artifacts/${encodeURIComponent(completeFixture.manifestV1Ref.id)}/revisions/1?workspaceId=${encodeURIComponent(wsId)}&projectId=proj-deg`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${grantBoundTok.token}` },
      },
    )
    expect(mismatchArtRes.status).toBe(403)

    const mismatchAssetRes = await fetch(
      `${svc.baseUrl}/v1/assets/${encodeURIComponent(completeFixture.pinnedObservationAssetId)}?workspaceId=${encodeURIComponent(wsId)}&projectId=proj-deg`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${grantBoundTok.token}` },
      },
    )
    expect(mismatchAssetRes.status).toBe(403)

    const mismatchRecompRes = await fetch(
      `${svc.baseUrl}/v1/runs/${encodeURIComponent(completeFixture.runId)}/recompute`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${grantBoundTok.token}`,
          "content-type": "application/json",
          "idempotency-key": "k-mismatch-recomp-http",
        },
        body: JSON.stringify({
          workspaceId: wsId,
          projectId: "proj-deg",
        }),
      },
    )
    expect(mismatchRecompRes.status).toBe(403)

    // Active grant with narrower grant.allowedSegments=["seg-tumor"] (principal.allowedSegments unset) -> 403 on degraded manifest covering seg-restricted-liver
    const narrowerGrantArtRes = await fetch(
      `${svc.baseUrl}/v1/artifacts/${encodeURIComponent(deg.manifestRef.id)}/revisions/${deg.manifestRef.revision}?workspaceId=${encodeURIComponent(wsId)}&projectId=proj-deg`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${grantBoundTok.token}` },
      },
    )
    expect(narrowerGrantArtRes.status).toBe(403)

    // Cancel/revoke grant -> 403 on BOTH /v1/artifacts and /v1/assets!
    await adminProj.comments.cancelDelivery({
      deliveryId: sent.grant.deliveryId,
      reason: "Revoking grant for B1/B2 verification.",
      idempotencyKey: "k-cancel-ghttp",
    })
    const revokedArtRes = await fetch(
      `${svc.baseUrl}/v1/artifacts/${encodeURIComponent(completeFixture.manifestV1Ref.id)}/revisions/1?workspaceId=${encodeURIComponent(wsId)}&projectId=proj-deg`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${grantBoundTok.token}` },
      },
    )
    expect(revokedArtRes.status).toBe(403)

    const revokedAssetRes = await fetch(
      `${svc.baseUrl}/v1/assets/${encodeURIComponent(completeFixture.pinnedObservationAssetId)}?workspaceId=${encodeURIComponent(wsId)}&projectId=proj-deg`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${grantBoundTok.token}` },
      },
    )
    expect(revokedAssetRes.status).toBe(403)

    const revokedOrigObsAssetRes = await fetch(
      `${svc.baseUrl}/v1/assets/${encodeURIComponent(completeFixture.observationSourceAssetId)}?workspaceId=${encodeURIComponent(wsId)}&projectId=proj-deg`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${grantBoundTok.token}` },
      },
    )
    expect(revokedOrigObsAssetRes.status).toBe(403)

    // 3. Cross-project replay & recompute return 403 PERMISSION_DENIED
    const xReplay = await fetch(
      `${svc.baseUrl}/v1/runs/${encodeURIComponent(deg.runId)}/replay?workspaceId=${encodeURIComponent(wsId)}&projectId=proj-other`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${otherProjTok.token}` },
      },
    )
    expect(xReplay.status).toBe(403)

    const xRecompute = await fetch(
      `${svc.baseUrl}/v1/runs/${encodeURIComponent(deg.runId)}/recompute`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${otherProjTok.token}`,
          "content-type": "application/json",
          "idempotency-key": "k-x-recomp",
        },
        body: JSON.stringify({
          workspaceId: wsId,
          projectId: "proj-other",
        }),
      },
    )
    expect(xRecompute.status).toBe(403)
  })
})
