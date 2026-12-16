import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import {
  ProbeAsyncComputeOutputSchema,
  type RegularGrid,
  RunCancelOutputSchema,
  RunCompleteOutputSchema,
  RunCreateOutputSchema,
  RunInspectOutputSchema,
  RunListEventsOutputSchema,
  RunListOutputSchema,
  RunRecordStepOutputSchema,
  SCHEMA_VERSION,
  SERVICE_PERMISSIONS,
  SpatialVolumeOutputSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import {
  MedicalSpatialApiError,
  createClient,
  isAsyncOperationResponse,
} from "@medical-spatial/sdk"
import type { WorkspaceStore } from "@medical-spatial/core"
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

function makeGrid(frameId = "frame-ms38-api"): RegularGrid {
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

function seedVolumeAndSeg(
  store: WorkspaceStore,
  projectId: string,
  suffix: string,
) {
  const grid = makeGrid(`frame-${suffix}`)
  const volBytes = new Uint8Array(16 * 16 * 8 * 2)
  const volPut = store.putVolume({
    projectId,
    artifactId: `vol-${suffix}`,
    name: `CT ${suffix}`,
    actorId: "clinician-ms38",
    idempotencyKey: `k-vol-${suffix}`,
    grid,
    bytes: volBytes,
  })
  const volumeRef = {
    id: volPut.revision.id,
    revision: volPut.revision.revision,
  }

  const segGrid: RegularGrid = { ...grid, dtype: "uint8" }
  const dummyMask = new TextEncoder().encode(`SEG-${suffix}`)
  const dummySha = createHash("sha256").update(dummyMask).digest("hex")
  const segPut = store.putArtifact({
    projectId,
    artifactId: `seg-${suffix}`,
    kind: "segmentation",
    name: `Seg ${suffix}`,
    actorId: "clinician-ms38",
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
      segments: [
        {
          segmentId: "seg-tumor",
          segmentNumber: 1,
          label: "Tumor",
          voxelCount: 0,
          volumeMm3: 0,
          volumeMl: 0,
          bboxIjk: null,
          nonEmptySlices: [],
          nonEmptySliceCount: 0,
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
          referencedFrameCount: 0,
          zeroFilledSliceCount: 8,
          sourceFrameCount: 0,
          sourceSopReferences: [],
        },
      ],
      overlapSummary: [],
      contentDigestSha256: dummySha,
      segmentationLogicalDigestSha256: dummySha,
    },
  })
  const segRef = { id: segPut.revision.id, revision: segPut.revision.revision }
  return { volumeRef, segRef }
}

describe("MS-38 Research Runs E2E — 3-Entrypoint Lifecycle, SSE Resume/Gap/Revocation, Worker Cancel Race & Restart", () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  it(
    "completes full 3-entrypoint run lifecycle linking real observation, real Python worker job, receipt, and reviewId, preserves approvedHead isolation, and survives Core server restart",
    async () => {
      const wsDir = mkdtempSync(join(tmpdir(), "ms38-api-e2e-"))
      const dataDir = mkdtempSync(join(tmpdir(), "ms38-api-data-"))
      const synth = synthesizeNiftiCase(dataDir)
      let activeSvc: Awaited<ReturnType<typeof ensureWorkspaceService>> | null =
        null
      cleanups.push(async () => {
        if (activeSvc && activeSvc.isOwner) {
          await activeSvc.stop()
        }
        rmSync(wsDir, { recursive: true, force: true })
        rmSync(dataDir, { recursive: true, force: true })
      })

      const startSvc = async () => {
        const svc = await ensureWorkspaceService({
          workspaceDir: wsDir,
          workspaceId: "ws-ms38-e2e",
          hostName: "ms38-e2e-host",
          mode: "standalone",
          port: 0,
          persistentWorker: true,
          allowedImportRoots: [dataDir],
          initialCredentials: [
            {
              principal: {
                actorId: "clinician-ms38",
                actorType: "human",
                principalKind: "cli",
                allowedWorkspaces: ["ws-ms38-e2e"],
                allowedProjects: ["proj-case"],
                permissions: ALL_PERMS,
              },
            },
            {
              principal: {
                actorId: "agent-ms38",
                actorType: "agent",
                principalKind: "cli",
                allowedWorkspaces: ["ws-ms38-e2e"],
                allowedProjects: ["proj-case"],
                permissions: ALL_PERMS.filter(
                  (p) =>
                    p !== SERVICE_PERMISSIONS.REVIEW_APPROVE &&
                    p !== SERVICE_PERMISSIONS.REVIEW_REJECT,
                ),
              },
            },
          ],
        })
        if (!svc.isOwner) {
          throw new Error("Expected owned Core service.")
        }
        activeSvc = svc
        return svc
      }

      const svc1 = await startSvc()
      const store1 = svc1.workspaceRegistry.getMountedWorkspace("ws-ms38-e2e").store

      const clinicianToken = svc1.issuedCredentials[0].token
      const agentToken = svc1.issuedCredentials[1].token

      const clinicianClient = createClient({
        baseUrl: svc1.baseUrl,
        token: clinicianToken,
        workspaceId: "ws-ms38-e2e",
        projectId: "proj-case",
      })
      const agentClient = createClient({
        baseUrl: svc1.baseUrl,
        token: agentToken,
        workspaceId: "ws-ms38-e2e",
        projectId: "proj-case",
      })
      await clinicianClient.projects.create({
        projectId: "proj-case",
        name: "MS-38 Liver Case",
        idempotencyKey: "k-proj-ms38-e2e",
      })
      const clinicianProj = clinicianClient.projects.open("proj-case")
      const agentProj = agentClient.projects.open("proj-case")

      // Import real NIfTI CT & Tumor mask via Python spatial worker
      const volImported = await clinicianProj.nifti.importVolume({
        source: { kind: "directory", path: dataDir, fileName: "ref_ct.nii.gz" },
        volumeArtifactId: "vol-ms38-e2e",
        idempotencyKey: "k-imp-vol-ms38",
      })
      const segImported = await clinicianProj.nifti.importMask({
        referenceVolume: volImported.volume,
        source: { kind: "directory", path: synth.masksDir },
        segments: [
          { segmentId: "seg-tumor", label: "Tumor", fileName: "tumor1.nii.gz" },
        ],
        segmentationArtifactId: "seg-ms38-e2e",
        idempotencyKey: "k-imp-seg-ms38",
      })
      const seeded = {
        volumeRef: volImported.volume,
        segRef: segImported.segmentation,
      }
      const frameId = volImported.regularGrid.spatial.frameId
      // Center voxel [14, 14, 3] in LPS mm for affine [-1.25, -1.5, 2.5] + origin [-40, -30, -10]
      const anchorPointLPS: [number, number, number] = [
        -40 + 14 * 1.25,
        -30 + 14 * 1.5,
        -10 + 3 * 2.5,
      ]

      // 1. Clinician creates spatial comment + edit delivery grant
      await clinicianProj.comments.create({
        commentId: "cmt-ms38-e2e",
        volume: seeded.volumeRef,
        target: seeded.segRef,
        segmentId: "seg-tumor",
        frameId,
        anchor: { kind: "point", pointLPS: anchorPointLPS },
        message: "Verify tumor boundary on slice 3",
        idempotencyKey: "k-cmt-e2e",
      })
      await clinicianProj.comments.send({
        commentId: "cmt-ms38-e2e",
        intent: "edit",
        grantId: "cgrant-ms38-e2e",
        deliveryId: "cdeliv-ms38-e2e",
        allowedSegments: ["seg-tumor"],
        roi: { roiIjk: [2, 8, 2, 8, 2, 4] },
        idempotencyKey: "k-send-e2e",
      })

      // 2. Agent creates Research Run via CLI subprocess
      const cliCreate = await runCliSubprocess(
        [
          "run",
          "create",
          "--run-id",
          "run-ms38-e2e",
          "--title",
          "Tumor boundary verification",
          "--question",
          "Check slice 3 boundary and submit candidate",
          "--input-rev",
          `volume=${seeded.volumeRef.id}@${seeded.volumeRef.revision}`,
          "--input-rev",
          `segmentation=${seeded.segRef.id}@${seeded.segRef.revision}`,
          "--comment",
          "cmt-ms38-e2e",
          "--delivery",
          "cdeliv-ms38-e2e",
          "--comment-grant",
          "cgrant-ms38-e2e",
          "--max-steps",
          "20",
          "--idempotency-key",
          "k-cli-run-create",
          "--json",
        ],
        {
          MS_SERVICE_URL: svc1.baseUrl,
          MS_TOKEN: agentToken,
          MS_WORKSPACE_ID: "ws-ms38-e2e",
          MS_PROJECT_ID: "proj-case",
        },
      )
      expect(cliCreate.exitCode).toBe(0)
      expect(containsLocalFilesystemPath(cliCreate.stdout)).toBe(false)
      const createEnv = JSON.parse(cliCreate.stdout) as {
        ok: boolean
        data: unknown
      }
      const created = RunCreateOutputSchema.parse(createEnv.data)
      expect(created.run.runId).toBe("run-ms38-e2e")
      expect(created.run.initiatorActorId).toBe("agent-ms38")
      expect(created.run.initiatorActorType).toBe("agent")
      expect(created.initialEvent.seq).toBe(1)

      // 3. Step 2: Real headless observation via Python spatial worker (`image.slice`)
      const obs = await agentProj.observations.slice({
        volume: seeded.volumeRef,
        plane: "axial",
        sliceIndex: 3,
      })
      const step2 = await agentProj.runs.recordStep({
        runId: "run-ms38-e2e",
        stepId: "step-obs-axial3",
        parentStepId: "step-init",
        eventKind: "observation.recorded",
        operationId: "image.slice",
        operationVersion: "1.0.0",
        stepStatus: "succeeded",
        params: { plane: "axial", sliceIndex: 3 },
        inputs: [seeded.volumeRef],
        observationRef: {
          observationId: obs.observationId,
          imageAssetId: obs.image.assetId,
          plane: "axial",
          sliceIndex: 3,
          label: "Axial z=3",
        },
        durationMs: 25,
        idempotencyKey: "k-step-2-obs",
      })
      expect(step2.event.seq).toBe(2)

      // 4. Step 3: Real Python worker async compute job (spatial.volume on seg-tumor) -> record step via CLI linking jobId + receipt + measurement artifact!
      const jobSubmit = await agentClient.executeOperation(
        "spatial.volume",
        {
          segmentation: seeded.segRef,
          segmentId: "seg-tumor",
        },
        {
          workspaceId: "ws-ms38-e2e",
          projectId: "proj-case",
          idempotencyKey: "k-worker-job-e2e",
        },
      )
      expect(isAsyncOperationResponse(jobSubmit)).toBe(true)
      const jobId = isAsyncOperationResponse(jobSubmit) ? jobSubmit.jobId : ""
      const doneJob = await agentClient.waitForJob(jobId, { pollIntervalMs: 15 })
      expect(doneJob.status).toBe("succeeded")
      const volOut = SpatialVolumeOutputSchema.parse(doneJob.result)
      const jobReceiptOpId = doneJob.receipt!.operationId

      const cliStep3 = await runCliSubprocess(
        [
          "run",
          "record-step",
          "--run",
          "run-ms38-e2e",
          "--step-id",
          "step-compute-1",
          "--parent-step",
          "step-obs-axial3",
          "--event-kind",
          "job.linked",
          "--op",
          "spatial.volume",
          "--step-status",
          "succeeded",
          "--job",
          jobId,
          "--receipt-op",
          jobReceiptOpId,
          "--outputs-json",
          JSON.stringify([volOut.measurement]),
          "--idempotency-key",
          "k-cli-step-3",
          "--json",
        ],
        {
          MS_SERVICE_URL: svc1.baseUrl,
          MS_TOKEN: agentToken,
          MS_WORKSPACE_ID: "ws-ms38-e2e",
          MS_PROJECT_ID: "proj-case",
        },
      )
      expect(cliStep3.exitCode).toBe(0)
      expect(containsLocalFilesystemPath(cliStep3.stdout)).toBe(false)
      const step3 = RunRecordStepOutputSchema.parse(
        (JSON.parse(cliStep3.stdout) as { data: unknown }).data,
      )
      expect(step3.event.seq).toBe(3)
      expect(step3.event.jobId).toBe(jobId)
      expect(step3.event.receiptOperationId).toBe(jobReceiptOpId)

      // 5. Step 4: Real draft.create -> review.validateCandidate -> draft.submitReview -> link ReviewRequest!
      const draftRes = await agentProj.drafts.create({
        base: seeded.segRef,
        draftId: "draft-ms38-e2e",
        idempotencyKey: "k-draft-ms38-e2e",
      })
      const valRes = await agentProj.reviews.validateCandidate({
        candidate: draftRes.draft.head,
      })
      expect(valRes.report.passed).toBe(true)
      const submittedReview = await agentProj.drafts.submitReview({
        draftId: draftRes.draft.draftId,
        expectedCandidate: draftRes.draft.head,
        validationId: valRes.report.validationId,
        expectedContentHash: valRes.report.contentHash,
        reviewId: "rev-ms38-e2e",
        idempotencyKey: "k-submit-rev-ms38-e2e",
      })
      const reviewId = submittedReview.review.reviewId

      const step4 = await agentProj.runs.recordStep({
        runId: "run-ms38-e2e",
        stepId: "step-review-submit",
        parentStepId: "step-compute-1",
        eventKind: "review.linked",
        operationId: "draft.submitReview",
        stepStatus: "succeeded",
        outputs: [seeded.segRef],
        receiptOperationId: submittedReview.receipt.operationId,
        reviewId,
        idempotencyKey: "k-step-4-review",
      })
      expect(step4.event.seq).toBe(4)

      // 6. Complete run via CLI -> pending review remains pending & approvedHead remains null!
      const cliComplete = await runCliSubprocess(
        [
          "run",
          "complete",
          "--run",
          "run-ms38-e2e",
          "--status",
          "completed",
          "--reason",
          "Candidate review submitted after axial z=3 verification.",
          "--idempotency-key",
          "k-cli-complete-e2e",
          "--json",
        ],
        {
          MS_SERVICE_URL: svc1.baseUrl,
          MS_TOKEN: agentToken,
          MS_WORKSPACE_ID: "ws-ms38-e2e",
          MS_PROJECT_ID: "proj-case",
        },
      )
      expect(cliComplete.exitCode).toBe(0)
      expect(containsLocalFilesystemPath(cliComplete.stdout)).toBe(false)
      const completed = RunCompleteOutputSchema.parse(
        (JSON.parse(cliComplete.stdout) as { data: unknown }).data,
      )
      expect(completed.run.status).toBe("completed")
      expect(completed.terminalEvent.seq).toBe(5)
      expect(completed.reviewSummary.pendingReviewIds).toEqual([reviewId])
      expect(completed.reviewSummary.approvedReviewIds).toEqual([])
      expect(completed.reviewSummary.approvedHeadMutatedByRun).toBe(false)
      expect(store1.getApprovedHead(seeded.segRef.id)).toBeNull()

      // Human clinician independently approves the pending review -> reflected live in run.inspect!
      await clinicianProj.reviews.approve({
        reviewId,
        expectedCandidate: submittedReview.review.candidate,
        expectedBaseApproved: null,
        expectedContentHash: submittedReview.review.contentHash,
        validationId: valRes.report.validationId,
        reason: "Clinician verified boundary.",
        idempotencyKey: "k-approve-e2e",
      })
      const postApproveInspect = await clinicianProj.runs.inspect("run-ms38-e2e")
      expect(postApproveInspect.reviewSummary.approvedReviewIds).toEqual([
        reviewId,
      ])
      expect(postApproveInspect.reviewSummary.pendingReviewIds).toEqual([])
      expect(postApproveInspect.reviewSummary.approvedHeadMutatedByRun).toBe(
        false,
      )

      // Also verify completed_no_changes & partial_failure terminal outcomes via SDK
      const noChangeRun = await clinicianProj.runs.create({
        runId: "run-no-change",
        title: "No-op check",
        inputRevisions: [{ role: "volume", artifact: seeded.volumeRef }],
        idempotencyKey: "k-nc-create",
      })
      const ncDone = await clinicianProj.runs.complete({
        runId: noChangeRun.run.runId,
        status: "completed_no_changes",
        terminalReason: "Boundary accurate; zero mask edits required.",
        idempotencyKey: "k-nc-done",
      })
      expect(ncDone.run.status).toBe("completed_no_changes")

      const partialRun = await clinicianProj.runs.create({
        runId: "run-partial-fail",
        title: "Partial failure check",
        inputRevisions: [{ role: "volume", artifact: seeded.volumeRef }],
        idempotencyKey: "k-pf-create",
      })
      const pfDone = await clinicianProj.runs.complete({
        runId: partialRun.run.runId,
        status: "partial_failure",
        terminalReason: "2 of 3 slices succeeded; 1 slice timed out.",
        idempotencyKey: "k-pf-done",
      })
      expect(pfDone.run.status).toBe("partial_failure")

      // 7. STOP & RESTART Core service on same workspace directory!
      await svc1.stop()
      activeSvc = null
      const svc2 = await startSvc()
      const restartToken = svc2.issuedCredentials[0].token

      const cliInspectRestart = await runCliSubprocess(
        ["run", "inspect", "--run", "run-ms38-e2e", "--json"],
        {
          MS_SERVICE_URL: svc2.baseUrl,
          MS_TOKEN: restartToken,
          MS_WORKSPACE_ID: "ws-ms38-e2e",
          MS_PROJECT_ID: "proj-case",
        },
      )
      expect(cliInspectRestart.exitCode).toBe(0)
      expect(containsLocalFilesystemPath(cliInspectRestart.stdout)).toBe(false)
      const afterRestart = RunInspectOutputSchema.parse(
        (JSON.parse(cliInspectRestart.stdout) as { data: unknown }).data,
      )
      expect(afterRestart.run.status).toBe("completed")
      expect(afterRestart.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5])
      expect(afterRestart.linkedJobs[0]?.jobId).toBe(jobId)
      expect(afterRestart.linkedJobs[0]?.receiptOperationId).toBe(jobReceiptOpId)
      expect(afterRestart.reviewSummary.approvedReviewIds).toEqual([reviewId])
      expect(afterRestart.preservedOutputs.receiptOperationIds).toContain(
        jobReceiptOpId,
      )
      expect(afterRestart.preservedOutputs.observationIds).toContain(
        obs.observationId,
      )

      // Verify CLI run list & run events --rest-list after restart
      const cliList = await runCliSubprocess(["run", "list", "--json"], {
        MS_SERVICE_URL: svc2.baseUrl,
        MS_TOKEN: restartToken,
        MS_WORKSPACE_ID: "ws-ms38-e2e",
        MS_PROJECT_ID: "proj-case",
      })
      expect(cliList.exitCode).toBe(0)
      const listed = RunListOutputSchema.parse(
        (JSON.parse(cliList.stdout) as { data: unknown }).data,
      )
      expect(listed.totalCount).toBe(3)

      const cliRestEvents = await runCliSubprocess(
        [
          "run",
          "events",
          "--run",
          "run-ms38-e2e",
          "--after-seq",
          "2",
          "--rest-list",
          "--json",
        ],
        {
          MS_SERVICE_URL: svc2.baseUrl,
          MS_TOKEN: restartToken,
          MS_WORKSPACE_ID: "ws-ms38-e2e",
          MS_PROJECT_ID: "proj-case",
        },
      )
      expect(cliRestEvents.exitCode).toBe(0)
      const restEvents = RunListEventsOutputSchema.parse(
        (JSON.parse(cliRestEvents.stdout) as { data: unknown }).data,
      )
      expect(restEvents.events.map((e) => e.seq)).toEqual([3, 4, 5])

      const store2 = svc2.workspaceRegistry.getMountedWorkspace("ws-ms38-e2e").store
      expect(store2.verifyWorkspace().ok).toBe(true)
    },
    45_000,
  )

  it(
    "enforces SSE Last-Event-ID resume with zero duplicates, resync_required gap snapshot, and strict auth (cross-project, revoked token, revoked allowedSegments, cancelled/mismatched commentGrantId & expired session on handshake AND mid-stream)",
    async () => {
      const wsDir = mkdtempSync(join(tmpdir(), "ms38-api-sse-"))
      let fakeNowMs = Date.now()

      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms38-sse",
        hostName: "ms38-sse-host",
        mode: "standalone",
        port: 0,
        persistentWorker: false,
        runEventRetentionLimit: 3,
        sseKeepaliveMs: 50,
        nowMs: () => fakeNowMs,
        initialCredentials: [
          {
            principal: {
              actorId: "clinician-a",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms38-sse"],
              allowedProjects: ["proj-a"],
              permissions: ALL_PERMS,
            },
          },
          {
            principal: {
              actorId: "clinician-b",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms38-sse"],
              allowedProjects: ["proj-b"],
              permissions: ALL_PERMS,
            },
          },
        ],
      })
      if (!svc.isOwner) throw new Error("Expected owned service.")
      cleanups.push(async () => {
        await svc.stop()
        rmSync(wsDir, { recursive: true, force: true })
      })

      const store = svc.workspaceRegistry.getMountedWorkspace("ws-ms38-sse").store
      store.createProject({ projectId: "proj-a", name: "Project A" })
      store.createProject({ projectId: "proj-b", name: "Project B" })
      const seededA = seedVolumeAndSeg(store, "proj-a", "ssea")
      const seededB = seedVolumeAndSeg(store, "proj-b", "sseb")

      const tokenA = svc.issuedCredentials[0].token
      const tokenB = svc.issuedCredentials[1].token

      const clientA = createClient({
        baseUrl: svc.baseUrl,
        token: tokenA,
        workspaceId: "ws-ms38-sse",
        projectId: "proj-a",
      })
      const clientB = createClient({
        baseUrl: svc.baseUrl,
        token: tokenB,
        workspaceId: "ws-ms38-sse",
        projectId: "proj-b",
      })
      const projA = clientA.projects.open("proj-a")

      // 1. Create run (seq=1) and record seq=2
      await projA.runs.create({
        runId: "run-sse-1",
        title: "SSE Resume & Gap Test",
        inputRevisions: [
          { role: "volume", artifact: seededA.volumeRef },
          {
            role: "segmentation",
            artifact: seededA.segRef,
            segmentIds: ["seg-tumor"],
          },
        ],
        idempotencyKey: "k-sse-create",
      })
      await projA.runs.recordStep({
        runId: "run-sse-1",
        stepId: "step-2",
        operationId: "image.slice",
        params: { slice: 2 },
        idempotencyKey: "k-sse-s2",
      })

      // 2. Client A reads initial seq=1,2 and disconnects cleanly
      const batch1 = await projA.runs.readEventsSnapshot("run-sse-1", {
        afterSeq: 0,
      })
      expect(batch1.resyncs).toEqual([])
      expect(batch1.events.map((e) => e.seq)).toEqual([1, 2])
      expect(batch1.lastEventId).toBe(2)

      // While disconnected, emit seq=3, 4
      await projA.runs.recordStep({
        runId: "run-sse-1",
        stepId: "step-3",
        operationId: "image.slice",
        params: { slice: 3 },
        idempotencyKey: "k-sse-s3",
      })
      await projA.runs.recordStep({
        runId: "run-sse-1",
        stepId: "step-4",
        operationId: "image.slice",
        params: { slice: 4 },
        idempotencyKey: "k-sse-s4",
      })

      // Reconnect with Last-Event-ID=2 -> receives strictly seq=3,4 with ZERO duplicates!
      const batch2 = await projA.runs.readEventsSnapshot("run-sse-1", {
        lastEventId: 2,
      })
      expect(batch2.resyncs).toEqual([])
      expect(batch2.events.map((e) => e.seq)).toEqual([3, 4])

      // Verify CLI `medical run events --last-event-id 2 --no-follow --json` parity too!
      const cliResume = await runCliSubprocess(
        [
          "run",
          "events",
          "--run",
          "run-sse-1",
          "--last-event-id",
          "2",
          "--no-follow",
          "--json",
        ],
        {
          MS_SERVICE_URL: svc.baseUrl,
          MS_TOKEN: tokenA,
          MS_WORKSPACE_ID: "ws-ms38-sse",
          MS_PROJECT_ID: "proj-a",
        },
      )
      expect(cliResume.exitCode).toBe(0)
      const cliResumeBody = JSON.parse(cliResume.stdout) as {
        events: Array<{ seq: number }>
        resyncs: unknown[]
      }
      expect(cliResumeBody.resyncs).toEqual([])
      expect(cliResumeBody.events.map((e) => e.seq)).toEqual([3, 4])

      // 3. Emit seq=5, 6, 7 so retention window (limit=3) holds [5, 6, 7] -> stale Last-Event-ID=1 triggers resync_required!
      for (const n of [5, 6, 7]) {
        await projA.runs.recordStep({
          runId: "run-sse-1",
          stepId: `step-${n}`,
          operationId: "image.slice",
          params: { slice: n },
          idempotencyKey: `k-sse-s${n}`,
        })
      }

      const gapItems: Array<{ kind: string; id: number; seq?: number }> = []
      const gapStreamPromise = (async () => {
        for await (const item of projA.runs.subscribeEvents("run-sse-1", {
          lastEventId: 1,
          follow: true,
          maxEvents: 2,
        })) {
          if (item.kind === "resync_required") {
            expect(item.snapshot.resyncRequired).toBe(true)
            expect(item.snapshot.reason).toBe("sequence_gap")
            expect(item.snapshot.requestedAfterSeq).toBe(1)
            expect(item.snapshot.earliestRetainedSeq).toBe(5)
            expect(item.snapshot.latestSeq).toBe(7)
            expect(item.snapshot.snapshot.events.map((e) => e.seq)).toEqual([
              5, 6, 7,
            ])
            gapItems.push({ kind: item.kind, id: item.id })
            // Now emit live seq=8 while stream is open -> client receives ONLY seq=8 with ZERO duplicates!
            await projA.runs.recordStep({
              runId: "run-sse-1",
              stepId: "step-8",
              operationId: "image.slice",
              params: { slice: 8 },
              idempotencyKey: "k-sse-s8",
            })
          } else {
            gapItems.push({ kind: item.kind, id: item.id, seq: item.event.seq })
          }
        }
      })()
      await gapStreamPromise
      expect(gapItems).toEqual([
        { kind: "resync_required", id: 7 },
        { kind: "event", id: 8, seq: 8 },
      ])

      // 4A. Cross-project caller (proj-b) CANNOT read or resume with Last-Event-ID!
      const crossRes = await fetch(
        `${svc.baseUrl}/v1/runs/run-sse-1/events?workspaceId=ws-ms38-sse&follow=0`,
        {
          headers: {
            Authorization: `Bearer ${tokenB}`,
            "Last-Event-ID": "6",
          },
        },
      )
      expect(crossRes.status).toBe(403)

      const crossWsSse = await fetch(
        `${svc.baseUrl}/v1/events?workspaceId=ws-ms38-sse&runId=run-sse-1&follow=0`,
        {
          headers: {
            Authorization: `Bearer ${tokenB}`,
            "Last-Event-ID": "0",
          },
        },
      )
      expect(crossWsSse.status).toBe(403)

      // 4B. Revoked token: live mid-stream termination + reconnect rejection (401)!
      const revocableCred = svc.authManager.issueCredential({
        principal: {
          actorId: "reader-revocable",
          actorType: "agent",
          principalKind: "cli",
          allowedWorkspaces: ["ws-ms38-sse"],
          allowedProjects: ["proj-a"],
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.EVENTS_READ,
          ],
        },
      })
      const revocableClient = createClient({
        baseUrl: svc.baseUrl,
        token: revocableCred.token,
        workspaceId: "ws-ms38-sse",
        projectId: "proj-a",
      })
      let liveRevokeErr: unknown = null
      const liveRevokePromise = (async () => {
        try {
          for await (const item of revocableClient.subscribeRunEvents(
            "run-sse-1",
            { afterSeq: 7, follow: true },
          )) {
            if (item.kind === "event" && item.event.seq === 8) {
              // Revoke token mid-stream!
              svc.authManager.revokeToken(revocableCred.token)
            }
          }
        } catch (err) {
          liveRevokeErr = err
        }
      })()
      await liveRevokePromise
      expect(liveRevokeErr).toBeInstanceOf(MedicalSpatialApiError)
      expect((liveRevokeErr as MedicalSpatialApiError).code).toBe("UNAUTHORIZED")

      // Reconnect with old Last-Event-ID after revocation -> 401!
      const revokedReconnect = await fetch(
        `${svc.baseUrl}/v1/runs/run-sse-1/events?workspaceId=ws-ms38-sse&follow=0`,
        {
          headers: {
            Authorization: `Bearer ${revocableCred.token}`,
            "Last-Event-ID": "8",
          },
        },
      )
      expect(revokedReconnect.status).toBe(401)

      // 4C. Revoked principal.allowedSegments: live mid-stream termination + reconnect rejection (403)!
      const segScopedCred = svc.authManager.issueCredential({
        principal: {
          actorId: "reader-seg-scoped",
          actorType: "agent",
          principalKind: "cli",
          allowedWorkspaces: ["ws-ms38-sse"],
          allowedProjects: ["proj-a"],
          allowedSegments: ["seg-tumor"],
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.EVENTS_READ,
          ],
        },
      })
      const segClient = createClient({
        baseUrl: svc.baseUrl,
        token: segScopedCred.token,
        workspaceId: "ws-ms38-sse",
        projectId: "proj-a",
      })
      let liveSegRevokeErr: unknown = null
      const liveSegPromise = (async () => {
        try {
          for await (const item of segClient.subscribeRunEvents("run-sse-1", {
            afterSeq: 7,
            follow: true,
          })) {
            if (item.kind === "event" && item.event.seq === 8) {
              // Narrow allowedSegments mid-stream removing seg-tumor!
              svc.authManager.updatePrincipal(segScopedCred.token, (p) => ({
                ...p,
                allowedSegments: ["seg-other-only"],
              }))
            }
          }
        } catch (err) {
          liveSegRevokeErr = err
        }
      })()
      await liveSegPromise
      expect(liveSegRevokeErr).toBeInstanceOf(MedicalSpatialApiError)
      expect((liveSegRevokeErr as MedicalSpatialApiError).code).toBe(
        "PERMISSION_DENIED",
      )

      const segReconnect = await fetch(
        `${svc.baseUrl}/v1/runs/run-sse-1/events?workspaceId=ws-ms38-sse&follow=0`,
        {
          headers: {
            Authorization: `Bearer ${segScopedCred.token}`,
            "Last-Event-ID": "8",
          },
        },
      )
      expect(segReconnect.status).toBe(403)

      // 4D. Cancelled / mismatched principal.commentGrantId: live mid-stream termination + reconnect rejection (403)!
      await projA.comments.create({
        commentId: "cmt-sse-grant",
        volume: seededA.volumeRef,
        target: seededA.segRef,
        segmentId: "seg-tumor",
        frameId: "frame-ssea",
        anchor: { kind: "point", pointLPS: [0, 0, 0] },
        message: "Grant-scoped run test",
        idempotencyKey: "k-cmt-sse-grant",
      })
      await projA.comments.send({
        commentId: "cmt-sse-grant",
        intent: "ask",
        grantId: "cgrant-sse-1",
        deliveryId: "cdeliv-sse-1",
        idempotencyKey: "k-send-sse-grant-1",
      })
      await projA.comments.send({
        commentId: "cmt-sse-grant",
        intent: "ask",
        grantId: "cgrant-sse-other",
        deliveryId: "cdeliv-sse-other",
        idempotencyKey: "k-send-sse-grant-other",
      })

      const grantCred = svc.authManager.issueCredential({
        principal: {
          actorId: "agent-grant-sse",
          actorType: "agent",
          principalKind: "cli",
          allowedWorkspaces: ["ws-ms38-sse"],
          allowedProjects: ["proj-a"],
          commentGrantId: "cgrant-sse-1",
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.WORKSPACE_WRITE,
            SERVICE_PERMISSIONS.EVENTS_READ,
          ],
        },
      })
      const otherGrantCred = svc.authManager.issueCredential({
        principal: {
          actorId: "agent-grant-other",
          actorType: "agent",
          principalKind: "cli",
          allowedWorkspaces: ["ws-ms38-sse"],
          allowedProjects: ["proj-a"],
          commentGrantId: "cgrant-sse-other",
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.WORKSPACE_WRITE,
            SERVICE_PERMISSIONS.EVENTS_READ,
          ],
        },
      })

      const grantClient = createClient({
        baseUrl: svc.baseUrl,
        token: grantCred.token,
        workspaceId: "ws-ms38-sse",
        projectId: "proj-a",
      })
      await grantClient.projects.open("proj-a").runs.create({
        runId: "run-grant-sse",
        title: "Grant-bound run",
        inputRevisions: [{ role: "volume", artifact: seededA.volumeRef }],
        commentGrantId: "cgrant-sse-1",
        idempotencyKey: "k-run-grant-sse",
      })

      // Mismatched grant CANNOT read run-grant-sse!
      const mismatchedGrantRes = await fetch(
        `${svc.baseUrl}/v1/runs/run-grant-sse/events?workspaceId=ws-ms38-sse&follow=0`,
        {
          headers: { Authorization: `Bearer ${otherGrantCred.token}` },
        },
      )
      expect(mismatchedGrantRes.status).toBe(403)

      // B2 HTTP check: cross-project & mismatched-grant run.create against existing runId + reused idempotencyKey -> 403 (NEVER 409!)
      const otherGrantClient = createClient({
        baseUrl: svc.baseUrl,
        token: otherGrantCred.token,
        workspaceId: "ws-ms38-sse",
        projectId: "proj-a",
      })
      await expect(
        otherGrantClient.projects.open("proj-a").runs.create({
          runId: "run-grant-sse",
          title: "Mismatched grant HTTP probe",
          inputRevisions: [{ role: "volume", artifact: seededA.volumeRef }],
          commentGrantId: "cgrant-sse-other",
          idempotencyKey: "k-run-grant-sse",
        }),
      ).rejects.toMatchObject({
        httpStatus: 403,
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "COMMENT_GRANT_MISMATCH" }),
      })
      await expect(
        clientB.projects.open("proj-b").runs.create({
          runId: "run-grant-sse",
          title: "Cross-project HTTP probe",
          inputRevisions: [{ role: "volume", artifact: seededB.volumeRef }],
          idempotencyKey: "k-run-grant-sse",
        }),
      ).rejects.toMatchObject({
        httpStatus: 403,
        code: "PERMISSION_DENIED",
        details: expect.objectContaining({ reason: "CROSS_PROJECT_RUN" }),
      })

      // Live grant cancellation terminates active SSE stream immediately!
      let liveGrantCancelErr: unknown = null
      const liveGrantPromise = (async () => {
        try {
          for await (const item of grantClient.subscribeRunEvents(
            "run-grant-sse",
            { afterSeq: 0, follow: true },
          )) {
            if (item.kind === "event" && item.event.seq === 1) {
              // Clinician cancels delivery -> revokes cgrant-sse-1 mid-stream!
              await projA.comments.cancelDelivery({
                deliveryId: "cdeliv-sse-1",
                reason: "Revoked grant mid-stream",
                idempotencyKey: "k-cancel-grant-midstream",
              })
            }
          }
        } catch (err) {
          liveGrantCancelErr = err
        }
      })()
      await liveGrantPromise
      expect(liveGrantCancelErr).toBeInstanceOf(MedicalSpatialApiError)
      expect((liveGrantCancelErr as MedicalSpatialApiError).code).toBe(
        "PERMISSION_DENIED",
      )

      const cancelledGrantReconnect = await fetch(
        `${svc.baseUrl}/v1/runs/run-grant-sse/events?workspaceId=ws-ms38-sse&follow=0`,
        {
          headers: {
            Authorization: `Bearer ${grantCred.token}`,
            "Last-Event-ID": "1",
          },
        },
      )
      expect(cancelledGrantReconnect.status).toBe(403)

      // 4E. Expired session (expiresAt): live mid-stream termination + reconnect rejection (401)!
      const expiringCred = svc.authManager.issueCredential({
        principal: {
          actorId: "session-expiring",
          actorType: "human",
          principalKind: "browser",
          origin: "http://127.0.0.1:5173",
          expiresAt: new Date(fakeNowMs + 5_000).toISOString(),
          allowedWorkspaces: ["ws-ms38-sse"],
          allowedProjects: ["proj-a"],
          permissions: [
            SERVICE_PERMISSIONS.WORKSPACE_READ,
            SERVICE_PERMISSIONS.EVENTS_READ,
          ],
        },
      })
      const expiringClient = createClient({
        baseUrl: svc.baseUrl,
        sessionToken: expiringCred.token,
        origin: "http://127.0.0.1:5173",
        workspaceId: "ws-ms38-sse",
        projectId: "proj-a",
      })
      let liveExpiryErr: unknown = null
      const liveExpiryPromise = (async () => {
        try {
          for await (const item of expiringClient.subscribeRunEvents(
            "run-sse-1",
            { afterSeq: 7, follow: true },
          )) {
            if (item.kind === "event" && item.event.seq === 8) {
              // Advance server clock past expiresAt! Keepalive (50ms) detects expiry immediately!
              fakeNowMs += 10_000
            }
          }
        } catch (err) {
          liveExpiryErr = err
        }
      })()
      await liveExpiryPromise
      expect(liveExpiryErr).toBeInstanceOf(MedicalSpatialApiError)
      expect((liveExpiryErr as MedicalSpatialApiError).code).toBe("UNAUTHORIZED")

      // Reconnect after session expiration with old Last-Event-ID -> 401!
      const expiredReconnect = await fetch(
        `${svc.baseUrl}/v1/runs/run-sse-1/events?workspaceId=ws-ms38-sse&follow=0`,
        {
          headers: {
            "X-MS-Session": expiringCred.token,
            Origin: "http://127.0.0.1:5173",
            "Last-Event-ID": "8",
          },
        },
      )
      expect(expiredReconnect.status).toBe(401)
    },
    30_000,
  )

  it(
    "cancels a real running Python worker job atomically via run.cancel, preserves already-succeeded outputs, and linearizes concurrent stop-vs-recordStep & stop-vs-complete HTTP races",
    async () => {
      const wsDir = mkdtempSync(join(tmpdir(), "ms38-api-cancel-"))
      const svc = await ensureWorkspaceService({
        workspaceDir: wsDir,
        workspaceId: "ws-ms38-cancel",
        hostName: "ms38-cancel-host",
        mode: "standalone",
        port: 0,
        persistentWorker: true,
        initialCredentials: [
          {
            principal: {
              actorId: "operator-ms38",
              actorType: "human",
              principalKind: "cli",
              allowedWorkspaces: ["ws-ms38-cancel"],
              allowedProjects: ["proj-stop"],
              permissions: ALL_PERMS,
            },
          },
        ],
      })
      if (!svc.isOwner) throw new Error("Expected owned service.")
      cleanups.push(async () => {
        await svc.stop()
        rmSync(wsDir, { recursive: true, force: true })
      })

      const store = svc.workspaceRegistry
        .getMountedWorkspace("ws-ms38-cancel")
        .store
      store.createProject({ projectId: "proj-stop", name: "Stop Race Study" })
      const seeded = seedVolumeAndSeg(store, "proj-stop", "stop")

      const token = svc.issuedCredentials[0].token
      const client = createClient({
        baseUrl: svc.baseUrl,
        token,
        workspaceId: "ws-ms38-cancel",
        projectId: "proj-stop",
      })
      const proj = client.projects.open("proj-stop")

      await proj.runs.create({
        runId: "run-stop-live",
        title: "Live Python Worker Stop Race",
        inputRevisions: [{ role: "volume", artifact: seeded.volumeRef }],
        idempotencyKey: "k-stop-create",
      })

      // Step 2: Real fast worker job succeeds -> recorded & MUST be preserved!
      const fastSubmit = await client.executeOperation(
        "probe.asyncCompute",
        { seed: "ms38-preserved-fast", byteCount: 128, delayMs: 0 },
        {
          workspaceId: "ws-ms38-cancel",
          projectId: "proj-stop",
          idempotencyKey: "k-fast-job",
        },
      )
      const fastJobId = isAsyncOperationResponse(fastSubmit)
        ? fastSubmit.jobId
        : ""
      const fastDone = await client.waitForJob(fastJobId, { pollIntervalMs: 10 })
      expect(fastDone.status).toBe("succeeded")
      const fastOut = ProbeAsyncComputeOutputSchema.parse(fastDone.result)

      await proj.runs.recordStep({
        runId: "run-stop-live",
        stepId: "step-fast-succeeded",
        eventKind: "job.linked",
        operationId: "probe.asyncCompute",
        stepStatus: "succeeded",
        jobId: fastJobId,
        receiptOperationId: fastDone.receipt!.operationId,
        outputs: [fastOut.artifactRef],
        idempotencyKey: "k-step-fast",
      })

      // Step 3: Submit slow real Python worker job (delayMs: 1800) & link to run!
      const slowSubmit = await client.executeOperation(
        "probe.asyncCompute",
        { seed: "ms38-slow-to-cancel", byteCount: 256, delayMs: 1800 },
        {
          workspaceId: "ws-ms38-cancel",
          projectId: "proj-stop",
          idempotencyKey: "k-slow-job",
        },
      )
      const slowJobId = isAsyncOperationResponse(slowSubmit)
        ? slowSubmit.jobId
        : ""
      expect(slowJobId.length).toBeGreaterThan(0)

      await proj.runs.recordStep({
        runId: "run-stop-live",
        stepId: "step-slow-running",
        eventKind: "job.linked",
        operationId: "probe.asyncCompute",
        stepStatus: "started",
        jobId: slowJobId,
        idempotencyKey: "k-step-slow",
      })

      // Fire concurrent HTTP stop-vs-recordStep-vs-complete race!
      const raceResults = await Promise.allSettled([
        proj.runs.cancel({
          runId: "run-stop-live",
          reason: "Operator aborted slow background compute.",
          idempotencyKey: "k-live-cancel",
        }),
        proj.runs.recordStep({
          runId: "run-stop-live",
          stepId: "step-racer-after-stop",
          operationId: "image.slice",
          idempotencyKey: "k-racer-step",
        }),
        proj.runs.complete({
          runId: "run-stop-live",
          status: "completed",
          terminalReason: "Racer attempted complete",
          idempotencyKey: "k-racer-complete",
        }),
      ])

      // Verify cancel succeeded and linearizability holds!
      const cancelOutcome = raceResults[0]
      expect(cancelOutcome.status).toBe("fulfilled")
      if (cancelOutcome.status === "fulfilled") {
        const parsedCancel = RunCancelOutputSchema.parse(cancelOutcome.value)
        expect(["cancelling", "cancelled"]).toContain(parsedCancel.run.status)
        expect(parsedCancel.cancelledJobIds).toContain(slowJobId)
      }

      // Wait for slow Python worker job to wind down cleanly via cancellation protocol
      const slowTerminal = await client.waitForJob(slowJobId, {
        pollIntervalMs: 25,
        timeoutMs: 15_000,
      })
      expect(slowTerminal.status).toBe("cancelled")

      // Inspect finalized run: status MUST now be 'cancelled', preserved outputs intact, zero steps after cancel!
      const finalSnapshot = await proj.runs.inspect("run-stop-live")
      expect(finalSnapshot.run.status).toBe("cancelled")
      expect(finalSnapshot.run.terminalReason).toBe(
        "Operator aborted slow background compute.",
      )
      expect(finalSnapshot.preservedOutputs.outputArtifacts).toEqual([
        fastOut.artifactRef,
      ])
      expect(finalSnapshot.preservedOutputs.receiptOperationIds).toContain(
        fastDone.receipt!.operationId,
      )
      expect(containsLocalFilesystemPath(JSON.stringify(finalSnapshot))).toBe(
        false,
      )

      // Preserved artifact is still readable via public artifact revision API
      const preservedRev = await client.artifacts.getRevision(
        fastOut.artifactRef.id,
        fastOut.artifactRef.revision,
      )
      expect(preservedRev.revision.contentSha256).toBeDefined()

      // Strictly monotonic seq & zero steps appended after run.cancelling/run.cancelled
      const seqs = finalSnapshot.events.map((e) => e.seq)
      expect(seqs).toEqual(seqs.map((_, i) => i + 1))
      const firstCancelIdx = finalSnapshot.events.findIndex(
        (e) =>
          e.eventKind === "run.cancelling" || e.eventKind === "run.cancelled",
      )
      expect(firstCancelIdx).toBeGreaterThan(0)
      for (const tailEvt of finalSnapshot.events.slice(firstCancelIdx + 1)) {
        expect(tailEvt.eventKind).toBe("run.cancelled")
      }

      // Post-cancel step is strictly rejected with 409 REVISION_CONFLICT / RUN_NOT_ACTIVE
      await expect(
        proj.runs.recordStep({
          runId: "run-stop-live",
          operationId: "image.slice",
          idempotencyKey: "k-post-cancel-deny",
        }),
      ).rejects.toMatchObject({
        code: "REVISION_CONFLICT",
        httpStatus: 409,
      })
    },
    30_000,
  )
})
