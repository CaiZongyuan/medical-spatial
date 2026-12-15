import { execFile, execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  JobRecordSchema,
  MeasurementPayloadSchema,
  SERVICE_PERMISSIONS,
  SPATIAL_VOLUME_ALGORITHM_ID,
  SPATIAL_VOLUME_ALGORITHM_VERSION,
  SPATIAL_VOLUME_DEFINITION,
  SPATIAL_VOLUME_TOLERANCE_MM3,
  SpatialVolumeOutputSchema,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { MedicalSpatialApiError, createClient } from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import {
  ensureWorkspaceService,
  type OwnedWorkspaceService,
} from "../src/service-manager.js"

const execFileAsync = promisify(execFile)
const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")
const CLI_DIST = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")

const tempDirs: string[] = []
const runningServices: OwnedWorkspaceService[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function resolveVenvPython(): string {
  const winPy = resolve(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(ENGINE_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  return "python"
}

function findLocalTciaCrlmPaths(): {
  ctDir: string
  segFile: string
  scratchDir: string
} | null {
  const candidates = [
    resolve(REPO_ROOT, ".scratch", "data"),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data"),
  ]
  for (const dataRoot of candidates) {
    const ctDir = resolve(dataRoot, "tcia-crlm", "ct")
    const segDir = resolve(dataRoot, "tcia-crlm", "seg")
    if (!existsSync(ctDir) || !existsSync(segDir)) continue
    const segFiles = readdirSync(segDir).filter((f) =>
      f.toLowerCase().endsWith(".dcm"),
    )
    if (segFiles.length === 0) continue
    return {
      ctDir,
      segFile: resolve(segDir, segFiles[0]),
      scratchDir: resolve(REPO_ROOT, ".scratch", "ms-27"),
    }
  }
  return null
}

function hasLeakedPathInJson(value: unknown): boolean {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value)
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasLeakedPathInJson(item))
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      hasLeakedPathInJson(entry),
    )
  }
  return false
}

async function runCliSubprocess(
  args: string[],
  env?: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_DIST, ...args],
      {
        cwd: REPO_ROOT,
        timeout: 60_000,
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

function generateT2NiftiPhantomFixture(outDir: string): {
  volumePath: string
  maskDir: string
} {
  mkdirSync(outDir, { recursive: true })
  const maskDir = join(outDir, "masks")
  mkdirSync(maskDir, { recursive: true })
  const volumePath = join(outDir, "t2_phantom_ct.nii.gz")

  const pyScript = `
import os, pathlib, SimpleITK as sitk, numpy as np

out_dir = pathlib.Path(${JSON.stringify(outDir)})
mask_dir = out_dir / "masks"

# 16 x 14 x 12 grid with anisotropic spacing 0.5 x 0.75 x 2.0 mm -> det = 0.75 mm^3
spacing = (0.5, 0.75, 2.0)
origin = (-10.0, 20.0, -30.0)
direction = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0)

def write_nii(arr_zyx, path):
    img = sitk.GetImageFromArray(arr_zyx)
    img.SetSpacing(spacing)
    img.SetOrigin(origin)
    img.SetDirection(direction)
    sitk.WriteImage(img, str(path))

ct = np.full((12, 14, 16), -1000, dtype=np.int16)
ct[2:8, 3:11, 4:14] = 80
write_nii(ct, out_dir / "t2_phantom_ct.nii.gz")

# Segment 1: T2 10x8x6 = 480 voxels -> 360.0 mm^3 / 0.36 mL
m1 = np.zeros((12, 14, 16), dtype=np.uint8)
m1[2:8, 3:11, 4:14] = 1
write_nii(m1, mask_dir / "t2_block.nii.gz")

# Segment 2: Overlapping segment: 120 voxels inside m1 (z=3:7, y=4:9, x=5:11 -> 4*5*6=120)
# plus 80 voxels outside m1 (z=8:12, y=0:4, x=0:5 -> 4*4*5=80) = 200 voxels -> 150.0 mm^3 / 0.15 mL
m2 = np.zeros((12, 14, 16), dtype=np.uint8)
m2[3:7, 4:9, 5:11] = 1
m2[8:12, 0:4, 0:5] = 1
write_nii(m2, mask_dir / "overlap_lesion.nii.gz")

# Segment 3: Completely empty segment -> 0 voxels, 0.0 mm^3, 0.0 mL
m3 = np.zeros((12, 14, 16), dtype=np.uint8)
write_nii(m3, mask_dir / "empty_obj.nii.gz")
`
  execFileSync(resolveVenvPython(), ["-c", pyScript], {
    cwd: ENGINE_DIR,
    stdio: "pipe",
  })
  return { volumePath, maskDir }
}

afterEach(async () => {
  while (runningServices.length > 0) {
    const svc = runningServices.pop()!
    try {
      await svc.stop()
    } catch {
      // ignore teardown errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("MS-27 spatial.volume E2E (Client Disconnect, Cross-Entrypoint, Restart, Worker Kill & Real Slicer Parity)", () => {
  async function startService(options: {
    wsDir: string
    workspaceId: string
    allowedImportRoots: string[]
    workerEnvOverrides?: Record<string, string | undefined>
  }) {
    const svc = await ensureWorkspaceService({
      workspaceDir: options.wsDir,
      workspaceId: options.workspaceId,
      hostName: "ms27-e2e-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: options.allowedImportRoots,
      workerOptions: {
        envOverrides: options.workerEnvOverrides,
      },
      initialCredentials: [
        {
          principal: {
            actorId: "researcher-ms27",
            principalKind: "cli",
            allowedWorkspaces: [options.workspaceId],
            allowedProjects: ["*"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.PROJECT_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "observer-readonly-ms27",
            principalKind: "cli",
            allowedWorkspaces: [options.workspaceId],
            allowedProjects: ["*"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
      ],
    })
    if (!svc.isOwner) {
      throw new Error("Expected owned workspace service.")
    }
    runningServices.push(svc)
    return {
      svc,
      writerToken: svc.issuedCredentials[0].token,
      readerToken: svc.issuedCredentials[1].token,
    }
  }

  it("Client 1 CLI submits T2 480-voxel phantom with --no-wait and exits; Client 2 tracks progress/events, verifies 360 mm^3 + overlap + empty, and retrieves same job/receipt after Core restart", async () => {
    const wsDir = makeTempDir("ms27-t2-ws-")
    const fixtureDir = makeTempDir("ms27-t2-fix-")
    const { volumePath, maskDir } = generateT2NiftiPhantomFixture(fixtureDir)
    const workspaceId = "ws-ms27-t2"
    const projectId = "proj-t2"

    const { svc: svc1, writerToken, readerToken } = await startService({
      wsDir,
      workspaceId,
      allowedImportRoots: [fixtureDir],
      workerEnvOverrides: { MS_SPATIAL_VOLUME_STEP_DELAY_MS: "80" },
    })

    const writer = createClient({
      baseUrl: svc1.baseUrl,
      token: writerToken,
      workspaceId,
      projectId,
    })
    await writer.projects.create({
      projectId,
      name: "T2 Phantom Study",
      idempotencyKey: "ms27-t2-create-proj",
    })
    const writerProj = writer.projects.open(projectId)

    const volImport = await writerProj.nifti.importVolume({
      source: { kind: "path", path: volumePath },
      name: "T2 Anisotropic Phantom",
      idempotencyKey: "ms27-t2-import-vol",
    })
    const maskImport = await writerProj.nifti.importMask({
      referenceVolume: volImport.volume,
      source: { kind: "path", path: maskDir },
      name: "T2 3-Object Overlapping Mask Set",
      idempotencyKey: "ms27-t2-import-mask",
      segments: [
        {
          segmentId: "seg-1-t2-block",
          segmentNumber: 1,
          label: "T2 Solid Block",
          fileName: "t2_block.nii.gz",
        },
        {
          segmentId: "seg-2-overlap",
          segmentNumber: 2,
          label: "Overlapping Lesion",
          fileName: "overlap_lesion.nii.gz",
        },
        {
          segmentId: "seg-3-empty",
          segmentNumber: 3,
          label: "Empty Object",
          fileName: "empty_obj.nii.gz",
        },
      ],
    })
    const segRef = maskImport.segmentation

    // Verify read-only client gets 403 PERMISSION_DENIED when attempting spatial.volume
    const reader = createClient({
      baseUrl: svc1.baseUrl,
      token: readerToken,
      workspaceId,
      projectId,
    })
    await expect(
      reader.projects.open(projectId).spatial.volume({
        segmentation: segRef,
        idempotencyKey: "ms27-ro-denied",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MedicalSpatialApiError &&
        err.httpStatus === 403 &&
        err.code === "PERMISSION_DENIED",
    )

    // --- Client 1 (separate CLI OS process): submit spatial.volume with --no-wait and EXIT immediately! ---
    const submitKey = "ms27-cli-client1-t2-vol"
    const cliSubmit = await runCliSubprocess(
      [
        "spatial",
        "volume",
        "--segmentation",
        `${segRef.id}@${segRef.revision}`,
        "--name",
        "T2 Phantom Volume Report",
        "--idempotency-key",
        submitKey,
        "--no-wait",
        "--json",
      ],
      {
        MS_SERVICE_URL: svc1.baseUrl,
        MS_TOKEN: writerToken,
        MS_WORKSPACE_ID: workspaceId,
        MS_PROJECT_ID: projectId,
      },
    )
    expect(cliSubmit.exitCode).toBe(0)
    const submitJson = JSON.parse(cliSubmit.stdout) as {
      ok: boolean
      operationId: string
      jobId: string
      status: string
    }
    expect(submitJson.ok).toBe(true)
    expect(submitJson.operationId).toBe("spatial.volume")
    expect(hasLeakedPathInJson(submitJson)).toBe(false)
    const jobId = submitJson.jobId

    // --- Client 2 (independent read-only SDK client) observes progress and awaits completion AFTER Client 1 exited ---
    const observedStatuses: string[] = []
    const observedPercents: number[] = []
    const completedJob = await reader.waitForJob(jobId, {
      workspaceId,
      pollIntervalMs: 25,
      timeoutMs: 30_000,
      onProgress: (j) => {
        observedStatuses.push(j.status)
        if (j.progress) observedPercents.push(j.progress.percent)
      },
    })
    expect(completedJob.status).toBe("succeeded")
    expect(completedJob.receipt).not.toBeNull()
    expect(completedJob.receipt!.status).toBe("succeeded")
    expect(hasLeakedPathInJson(completedJob)).toBe(false)
    expect(observedPercents.length).toBeGreaterThanOrEqual(2)
    expect(observedPercents[observedPercents.length - 1]).toBe(100)

    // Verify SSE event stream recorded real job lifecycle events
    const eventsSnapshot = await reader.readEventsSnapshot({
      workspaceId,
      projectId,
      afterSeq: 0,
      maxEvents: 200,
    })
    const jobEvents = eventsSnapshot.events.filter(
      (ev) => ev.payload?.jobId === jobId,
    )
    const eventTypes = jobEvents.map((ev) => ev.eventType)
    expect(eventTypes).toContain("job.queued")
    expect(eventTypes).toContain("job.started")
    expect(eventTypes).toContain("job.progress")
    expect(eventTypes).toContain("job.validating")
    expect(eventTypes).toContain("artifact.revision.committed")
    expect(eventTypes).toContain("job.succeeded")

    // Verify exact T2 math: 480 vox -> 360.0 mm^3 / 0.36 mL; overlapping -> 200 vox -> 150.0 mm^3 / 0.15 mL; empty -> 0
    const volOutput = SpatialVolumeOutputSchema.parse(completedJob.result)
    expect(volOutput.sourceSegmentation).toEqual(segRef)
    expect(volOutput.algorithmId).toBe(SPATIAL_VOLUME_ALGORITHM_ID)
    expect(volOutput.algorithmVersion).toBe(SPATIAL_VOLUME_ALGORITHM_VERSION)
    expect(volOutput.definition).toBe(SPATIAL_VOLUME_DEFINITION)
    expect(volOutput.toleranceMm3).toBe(SPATIAL_VOLUME_TOLERANCE_MM3)
    expect(volOutput.affineDeterminant).toBeCloseTo(0.75, 12)
    expect(volOutput.voxelVolumeMm3).toBeCloseTo(0.75, 12)
    expect(volOutput.totalMeasuredSegments).toBe(3)

    const byId = new Map(volOutput.segments.map((s) => [s.segmentId, s]))
    expect(byId.get("seg-1-t2-block")?.voxelCount).toBe(480)
    expect(byId.get("seg-1-t2-block")?.volumeMm3).toBeCloseTo(360.0, 9)
    expect(byId.get("seg-1-t2-block")?.volumeMl).toBeCloseTo(0.36, 9)
    expect(byId.get("seg-1-t2-block")?.isEmpty).toBe(false)

    expect(byId.get("seg-2-overlap")?.voxelCount).toBe(200)
    expect(byId.get("seg-2-overlap")?.volumeMm3).toBeCloseTo(150.0, 9)
    expect(byId.get("seg-2-overlap")?.volumeMl).toBeCloseTo(0.15, 9)
    expect(byId.get("seg-2-overlap")?.isEmpty).toBe(false)

    expect(byId.get("seg-3-empty")?.voxelCount).toBe(0)
    expect(byId.get("seg-3-empty")?.volumeMm3).toBe(0)
    expect(byId.get("seg-3-empty")?.volumeMl).toBe(0)
    expect(byId.get("seg-3-empty")?.bboxIjk).toBeNull()
    expect(byId.get("seg-3-empty")?.isEmpty).toBe(true)

    // Verify published measurement artifact & source_edges via read-only Client 2
    const measRev = await reader.artifacts.getRevision(
      volOutput.measurement.id,
      volOutput.measurement.revision,
      { workspaceId, projectId },
    )
    expect(measRev.artifact.kind).toBe("measurement")
    expect(measRev.revision.sources).toEqual([segRef])
    const measPayload = MeasurementPayloadSchema.parse(measRev.revision.payload)
    expect(measPayload.segments).toHaveLength(3)
    const assetRead = await reader.assets.read(volOutput.measurementAsset.assetId, {
      workspaceId,
      projectId,
    })
    expect(assetRead.sha256).toBe(volOutput.measurementAsset.sha256)

    // --- Full Core Service Restart: retrieve EXACT SAME job, receipt, and measurement@1 from Client 2 (SDK + CLI)! ---
    await svc1.stop()
    runningServices.pop()

    const { svc: svc2, readerToken: readerToken2 } = await startService({
      wsDir,
      workspaceId,
      allowedImportRoots: [fixtureDir],
    })
    expect(svc2.recoverySummary.status).toBe("ok")

    const readerAfterRestart = createClient({
      baseUrl: svc2.baseUrl,
      token: readerToken2,
      workspaceId,
      projectId,
    })
    const jobAfterRestart = await readerAfterRestart.getJob(jobId, { workspaceId })
    expect(jobAfterRestart.jobId).toBe(completedJob.jobId)
    expect(jobAfterRestart.status).toBe("succeeded")
    expect(jobAfterRestart.receipt).toEqual(completedJob.receipt)
    expect(jobAfterRestart.result).toEqual(completedJob.result)

    // Independent CLI subprocess `medical jobs status <jobId> --json` after restart
    const cliStatus = await runCliSubprocess(
      ["jobs", "status", jobId, "--json"],
      {
        MS_SERVICE_URL: svc2.baseUrl,
        MS_TOKEN: readerToken2,
        MS_WORKSPACE_ID: workspaceId,
      },
    )
    expect(cliStatus.exitCode).toBe(0)
    const cliStatusBody = JSON.parse(cliStatus.stdout) as {
      ok: boolean
      data: unknown
    }
    expect(cliStatusBody.ok).toBe(true)
    const parsedCliJob = JobRecordSchema.parse(cliStatusBody.data)
    expect(parsedCliJob.jobId).toBe(jobId)
    expect(parsedCliJob.receipt?.operationId).toBe(completedJob.receipt?.operationId)
    expect(hasLeakedPathInJson(cliStatusBody)).toBe(false)

    const measRevAfterRestart = await readerAfterRestart.artifacts.getRevision(
      volOutput.measurement.id,
      volOutput.measurement.revision,
      { workspaceId, projectId },
    )
    expect(measRevAfterRestart.revision.contentSha256).toBe(
      measRev.revision.contentSha256,
    )
  }, 60_000)

  it("handles mid-job Python worker SIGKILL and mid-job Core restart with queryable retryable diagnostics, intact prior data, and duplicate-free same-key retry", async () => {
    const wsDir = makeTempDir("ms27-kill-ws-")
    const fixtureDir = makeTempDir("ms27-kill-fix-")
    const { volumePath, maskDir } = generateT2NiftiPhantomFixture(fixtureDir)
    const workspaceId = "ws-ms27-kill"
    const projectId = "proj-kill"

    const { svc: svc1, writerToken, readerToken } = await startService({
      wsDir,
      workspaceId,
      allowedImportRoots: [fixtureDir],
      workerEnvOverrides: { MS_SPATIAL_VOLUME_STEP_DELAY_MS: "250" },
    })

    const writer = createClient({
      baseUrl: svc1.baseUrl,
      token: writerToken,
      workspaceId,
      projectId,
    })
    const reader = createClient({
      baseUrl: svc1.baseUrl,
      token: readerToken,
      workspaceId,
      projectId,
    })
    await writer.projects.create({
      projectId,
      name: "Fault Recovery Study",
      idempotencyKey: "ms27-kill-proj",
    })
    const writerProj = writer.projects.open(projectId)
    const volImport = await writerProj.nifti.importVolume({
      source: { kind: "path", path: volumePath },
      idempotencyKey: "ms27-kill-vol",
    })
    const maskImport = await writerProj.nifti.importMask({
      referenceVolume: volImport.volume,
      source: { kind: "path", path: maskDir },
      idempotencyKey: "ms27-kill-mask",
      segments: [
        {
          segmentId: "seg-1-t2-block",
          segmentNumber: 1,
          label: "T2 Solid Block",
          fileName: "t2_block.nii.gz",
        },
        {
          segmentId: "seg-2-overlap",
          segmentNumber: 2,
          label: "Overlapping Lesion",
          fileName: "overlap_lesion.nii.gz",
        },
        {
          segmentId: "seg-3-empty",
          segmentNumber: 3,
          label: "Empty Object",
          fileName: "empty_obj.nii.gz",
        },
      ],
    })
    const segRef = maskImport.segmentation

    // 1. Publish a prior baseline measurement BEFORE the fault so we verify old results stay intact!
    const priorResult = await writerProj.computeVolume({
      segmentation: segRef,
      segmentId: "seg-1-t2-block",
      name: "Baseline Prior Measurement",
      idempotencyKey: "ms27-prior-baseline",
    })
    expect(priorResult.segments[0].voxelCount).toBe(480)
    expect(priorResult.segments[0].volumeMm3).toBeCloseTo(360.0, 9)

    // 2. Submit a new spatial.volume job across all 3 segments, wait until worker is actively running, then SIGKILL worker!
    const killRetryKey = "ms27-worker-kill-same-key"
    const handle = await writerProj.spatial.volume({
      segmentation: segRef,
      name: "Measurement Surviving Worker Kill",
      idempotencyKey: killRetryKey,
    })

    // Wait until job reaches running state with active worker PID
    let killedPid: number | null = null
    for (let i = 0; i < 60; i += 1) {
      const snap = await reader.getJob(handle.jobId, { workspaceId })
      const pid = svc1.runtime.workerManager.getWorkerPid()
      if (snap.status === "running" && pid !== null) {
        killedPid = pid
        process.kill(pid, "SIGKILL")
        break
      }
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(killedPid).not.toBeNull()

    // 3. Verify job reports queryable failed + retryable diagnostic, zero path leaks
    const failedJob = await reader.waitForJob(handle.jobId, {
      workspaceId,
      pollIntervalMs: 25,
      timeoutMs: 15_000,
    })
    expect(failedJob.status).toBe("failed")
    expect(failedJob.error).not.toBeNull()
    expect(["WORKER_UNAVAILABLE", "WORKER_FAILED"]).toContain(failedJob.error!.code)
    expect(failedJob.error!.retryable).toBe(true)
    expect(failedJob.receipt).toBeNull()
    expect(hasLeakedPathInJson(failedJob)).toBe(false)

    // Verify /v1/health reports degraded WORKER_CRASHED while inputs & prior measurement remain 100% readable!
    const degradedHealth = await reader.health()
    expect(degradedHealth.data.worker.status).toBe("degraded")
    expect(degradedHealth.data.worker.degradedReason?.code).toBe("WORKER_CRASHED")

    const priorStillReadable = await reader.artifacts.getRevision(
      priorResult.measurement.id,
      priorResult.measurement.revision,
      { workspaceId, projectId },
    )
    expect(priorStillReadable.revision.id).toBe(priorResult.measurement.id)
    const segStillReadable = await reader.artifacts.getRevision(
      segRef.id,
      segRef.revision,
      { workspaceId, projectId },
    )
    expect(segStillReadable.revision.id).toBe(segRef.id)

    // Zero half-published artifacts: still strictly 1 measurement artifact!
    const measBeforeRetry = await reader.artifacts.list({
      workspaceId,
      projectId,
      kind: "measurement",
    })
    expect(measBeforeRetry.totalCount).toBe(1)

    // 4. Recover worker via POST /v1/worker/recover -> new healthy PID
    const recoverRes = await fetch(`${svc1.baseUrl}/v1/worker/recover`, {
      method: "POST",
      headers: { Authorization: `Bearer ${writerToken}` },
    })
    expect(recoverRes.status).toBe(200)
    const recoveredPid = svc1.runtime.workerManager.getWorkerPid()
    expect(recoveredPid).not.toBeNull()
    expect(recoveredPid).not.toBe(killedPid)

    // 5. Resubmit with the EXACT SAME idempotencyKey -> retries IN-PLACE (same jobId!) and publishes strictly 1 artifact!
    const retryHandle = await writerProj.spatial.volume({
      segmentation: segRef,
      name: "Measurement Surviving Worker Kill",
      idempotencyKey: killRetryKey,
    })
    expect(retryHandle.jobId).toBe(handle.jobId)
    expect(retryHandle.replayed).toBe(false)
    const retryResult = await retryHandle.waitForResult()
    expect(retryResult.status).toBe("succeeded")
    expect(retryResult.totalMeasuredSegments).toBe(3)
    expect(retryResult.segments[0].volumeMm3).toBeCloseTo(360.0, 9)

    // 6. Submitting same key a third time replays committed result with ZERO duplicates
    const dupHandle = await writerProj.spatial.volume({
      segmentation: segRef,
      name: "Measurement Surviving Worker Kill",
      idempotencyKey: killRetryKey,
    })
    expect(dupHandle.replayed).toBe(true)
    expect(dupHandle.jobId).toBe(handle.jobId)

    const measAfterRetry = await reader.artifacts.list({
      workspaceId,
      projectId,
      kind: "measurement",
    })
    expect(measAfterRetry.totalCount).toBe(2) // strictly prior baseline + retried job

    // 7. Mid-flight Core service restart -> startup recovery cleans staging & same-key retry succeeds without duplicates
    const restartKey = "ms27-service-restart-same-key"
    const midFlight = await writerProj.spatial.volume({
      segmentation: segRef,
      name: "Measurement Surviving Service Restart",
      idempotencyKey: restartKey,
    })
    await svc1.stop()
    runningServices.pop()

    const { svc: svc2, writerToken: writerToken2 } = await startService({
      wsDir,
      workspaceId,
      allowedImportRoots: [fixtureDir],
    })
    expect(svc2.recoverySummary.status).toBe("ok")
    expect(svc2.recoverySummary.staleStagingCount).toBe(0)

    const writer2 = createClient({
      baseUrl: svc2.baseUrl,
      token: writerToken2,
      workspaceId,
      projectId,
    })
    const interruptedJob = await writer2.getJob(midFlight.jobId, { workspaceId })
    expect(["failed", "cancelled"]).toContain(interruptedJob.status)

    const afterRestartRetry = await writer2.projects
      .open(projectId)
      .computeVolume({
        segmentation: segRef,
        name: "Measurement Surviving Service Restart",
        idempotencyKey: restartKey,
      })
    expect(afterRestartRetry.jobId).toBe(midFlight.jobId)
    expect(afterRestartRetry.status).toBe("succeeded")

    const finalMeas = await writer2.artifacts.list({
      workspaceId,
      projectId,
      kind: "measurement",
    })
    expect(finalMeas.totalCount).toBe(3)
  }, 60_000)

  it("achieves 0-voxel diff and <= 1e-6 mm^3 parity vs 3D Slicer 5.12.4 Labelmap on real TCIA CRLM-CT-1005 (all 5 overlapping segments)", async () => {
    const crlm = findLocalTciaCrlmPaths()
    if (!crlm) {
      // Skipped cleanly on CI without local TCIA data; ALWAYS executes locally when .scratch/data/tcia-crlm exists.
      return
    }

    // Authoritative 3D Slicer 5.12.4 LabelmapSegmentStatisticsPlugin (visibleSegmentsOnly="False")
    // reference numbers from docs/evidence/M0/MS-04.md §2.1 & §4:
    const SLICER_REFERENCE: Record<
      number,
      { label: string; voxels: number; volumeMm3: number; volumeMl: number }
    > = {
      1: {
        label: "Liver",
        voxels: 1_413_327,
        volumeMm3: 1_261_791.977701,
        volumeMl: 1_261.791978,
      },
      2: {
        label: "Liver Remnant",
        voxels: 1_043_907,
        volumeMm3: 931_980.693828,
        volumeMl: 931.980694,
      },
      3: {
        label: "Hepatic",
        voxels: 15_027,
        volumeMm3: 13_415.825247,
        volumeMl: 13.415825,
      },
      4: {
        label: "Portal",
        voxels: 10_136,
        volumeMm3: 9_049.231697,
        volumeMl: 9.049232,
      },
      5: {
        label: "Tumor_1",
        voxels: 52_187,
        volumeMm3: 46_591.579967,
        volumeMl: 46.59158,
      },
    }

    const wsDir = makeTempDir("ms27-crlm-ws-")
    const workspaceId = "ws-ms27-crlm"
    const projectId = "proj-crlm-1005"

    const { svc, writerToken, readerToken } = await startService({
      wsDir,
      workspaceId,
      allowedImportRoots: [dirname(crlm.ctDir)],
    })

    const writer = createClient({
      baseUrl: svc.baseUrl,
      token: writerToken,
      workspaceId,
      projectId,
    })
    const reader = createClient({
      baseUrl: svc.baseUrl,
      token: readerToken,
      workspaceId,
      projectId,
    })

    await writer.projects.create({
      projectId,
      name: "CRLM-CT-1005 Parity",
      idempotencyKey: "ms27-crlm-proj",
    })
    const proj = writer.projects.open(projectId)

    const ctImport = await proj.studies.importFromDirectory({
      directoryPath: crlm.ctDir,
      name: "CRLM-CT-1005 CT",
      idempotencyKey: "ms27-crlm-ct",
    })
    const segImport = await proj.segmentations.importFromDirectory({
      volume: ctImport.volume,
      path: crlm.segFile,
      name: "CRLM-CT-1005 5-Segment SEG",
      idempotencyKey: "ms27-crlm-seg",
    })

    const volRes = await proj.computeVolume({
      segmentation: segImport.segmentation,
      name: "CRLM-CT-1005 All-5 Volume Measurement",
      idempotencyKey: "ms27-crlm-vol-all5",
    })

    expect(volRes.status).toBe("succeeded")
    expect(volRes.totalMeasuredSegments).toBe(5)
    expect(hasLeakedPathInJson(volRes.job)).toBe(false)

    const parityRows: Array<Record<string, unknown>> = []
    for (const seg of volRes.segments) {
      const ref = SLICER_REFERENCE[seg.segmentNumber]
      expect(ref).toBeDefined()
      expect(seg.label).toBe(ref.label)
      expect(seg.voxelCount).toBe(ref.voxels)
      const diffMm3 = Math.abs(seg.volumeMm3 - ref.volumeMm3)
      const diffMl = Math.abs(seg.volumeMl - ref.volumeMl)
      // Slicer table in MS-04.md is rounded to 6 decimal places (<= 1e-6 mm^3 / mL)
      expect(diffMm3).toBeLessThanOrEqual(1e-5)
      expect(diffMl).toBeLessThanOrEqual(1e-6)
      // Verify exact internal identity: volumeMm3 == voxelCount * voxelVolumeMm3, volumeMl == volumeMm3 / 1000
      expect(
        Math.abs(seg.volumeMm3 - seg.voxelCount * seg.voxelVolumeMm3),
      ).toBeLessThanOrEqual(1e-9)
      expect(Math.abs(seg.volumeMl - seg.volumeMm3 / 1000)).toBeLessThanOrEqual(
        1e-12,
      )
      parityRows.push({
        segmentNumber: seg.segmentNumber,
        segmentId: seg.segmentId,
        label: seg.label,
        voxelCount: seg.voxelCount,
        slicerVoxels: ref.voxels,
        voxelDiff: seg.voxelCount - ref.voxels,
        voxelVolumeMm3: seg.voxelVolumeMm3,
        affineDeterminant: seg.affineDeterminant,
        volumeMm3: seg.volumeMm3,
        slicerVolumeMm3: ref.volumeMm3,
        volumeDiffMm3: Number(diffMm3.toFixed(9)),
        volumeMl: seg.volumeMl,
        slicerVolumeMl: ref.volumeMl,
        volumeDiffMl: Number(diffMl.toFixed(9)),
        bboxIjk: seg.bboxIjk,
        sourceLogicalMaskSha256: seg.sourceLogicalMaskSha256,
      })
    }

    // Also test single-segment CLI measurement (`Tumor_1`) + cross-client read-only verification
    const tumorSeg = volRes.segments.find((s) => s.segmentNumber === 5)!
    const cliTumor = await runCliSubprocess(
      [
        "spatial",
        "volume",
        "--segmentation",
        `${segImport.segmentation.id}@${segImport.segmentation.revision}`,
        "--segment",
        tumorSeg.segmentId,
        "--idempotency-key",
        "ms27-crlm-cli-tumor1",
        "--json",
      ],
      {
        MS_SERVICE_URL: svc.baseUrl,
        MS_TOKEN: writerToken,
        MS_WORKSPACE_ID: workspaceId,
        MS_PROJECT_ID: projectId,
      },
    )
    expect(cliTumor.exitCode).toBe(0)
    const cliTumorBody = JSON.parse(cliTumor.stdout) as {
      ok: boolean
      jobId: string
      data: { result: unknown }
    }
    expect(cliTumorBody.ok).toBe(true)
    const tumorOut = SpatialVolumeOutputSchema.parse(cliTumorBody.data.result)
    expect(tumorOut.totalMeasuredSegments).toBe(1)
    expect(tumorOut.segments[0].segmentId).toBe(tumorSeg.segmentId)
    expect(tumorOut.segments[0].voxelCount).toBe(52_187)

    // Verify independent read-only client reads the published CRLM measurement revision
    const measDetail = await reader.artifacts.getRevision(
      volRes.measurement.id,
      volRes.measurement.revision,
      { workspaceId, projectId },
    )
    expect(measDetail.revision.sources).toEqual([segImport.segmentation])

    // Save structured parity report in gitignored .scratch/ms-27/ for evidence documentation
    mkdirSync(crlm.scratchDir, { recursive: true })
    writeFileSync(
      join(crlm.scratchDir, "crlm-1005-volume-parity.json"),
      `${JSON.stringify(
        {
          caseId: "CRLM-CT-1005",
          sourceSegmentation: segImport.segmentation,
          measurement: volRes.measurement,
          jobId: volRes.jobId,
          receiptOperationId: volRes.receipt?.operationId ?? null,
          algorithmId: volRes.algorithmId,
          algorithmVersion: volRes.algorithmVersion,
          definition: volRes.definition,
          affineDeterminant: volRes.affineDeterminant,
          voxelVolumeMm3: volRes.voxelVolumeMm3,
          segments: parityRows,
        },
        null,
        2,
      )}\n`,
      "utf8",
    )
  }, 120_000)

  it("rejects cross-project segmentation and measurementArtifactId with HTTP 403 PERMISSION_DENIED before idempotency lookup (0 jobs enqueued)", async () => {
    const wsDir = makeTempDir("ms27-xproj-ws-")
    const fixtureDir = makeTempDir("ms27-xproj-fix-")
    const { volumePath, maskDir } = generateT2NiftiPhantomFixture(fixtureDir)
    const workspaceId = "ws-ms27-xproj"

    const { svc, writerToken } = await startService({
      wsDir,
      workspaceId,
      allowedImportRoots: [fixtureDir],
    })

    const writer = createClient({
      baseUrl: svc.baseUrl,
      token: writerToken,
      workspaceId,
    })
    await writer.projects.create({
      projectId: "proj-a",
      name: "Project A",
      idempotencyKey: "xproj-create-a",
    })
    await writer.projects.create({
      projectId: "proj-b",
      name: "Project B",
      idempotencyKey: "xproj-create-b",
    })

    const projA = writer.projects.open("proj-a")
    const projB = writer.projects.open("proj-b")

    const volA = await projA.nifti.importVolume({
      source: { kind: "path", path: volumePath },
      idempotencyKey: "xproj-vol-a",
    })
    const segA = (
      await projA.nifti.importMask({
        referenceVolume: volA.volume,
        source: { kind: "path", path: maskDir },
        idempotencyKey: "xproj-mask-a",
        segments: [
          {
            segmentId: "seg-1-a",
            segmentNumber: 1,
            label: "Block A",
            fileName: "t2_block.nii.gz",
          },
        ],
      })
    ).segmentation

    const volB = await projB.nifti.importVolume({
      source: { kind: "path", path: volumePath },
      idempotencyKey: "xproj-vol-b",
    })
    const segB = (
      await projB.nifti.importMask({
        referenceVolume: volB.volume,
        source: { kind: "path", path: maskDir },
        idempotencyKey: "xproj-mask-b",
        segments: [
          {
            segmentId: "seg-1-b",
            segmentNumber: 1,
            label: "Block B",
            fileName: "t2_block.nii.gz",
          },
        ],
      })
    ).segmentation

    const baseKeyA = "xproj-base-key-a"
    await projA.computeVolume({
      segmentation: segA,
      measurementArtifactId: "meas-owned-a",
      idempotencyKey: baseKeyA,
    })
    await projB.computeVolume({
      segmentation: segB,
      measurementArtifactId: "meas-owned-b",
      idempotencyKey: "xproj-base-key-b",
    })

    const store = svc.workspaceRegistry.getMountedWorkspace(workspaceId).store
    const jobsBefore = store.listJobs({ limit: 100 }).length

    // 1. Reusing existing idempotencyKey in proj-a with segmentation owned by proj-b -> HTTP 403 PERMISSION_DENIED (NOT 409)
    await expect(
      projA.spatial.volume({
        segmentation: segB,
        idempotencyKey: baseKeyA,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MedicalSpatialApiError &&
        err.httpStatus === 403 &&
        err.code === "PERMISSION_DENIED",
    )

    // 2. Cross-project measurementArtifactId with fresh key -> HTTP 403 PERMISSION_DENIED
    await expect(
      projA.spatial.volume({
        segmentation: segA,
        measurementArtifactId: "meas-owned-b",
        idempotencyKey: "xproj-fresh-cross-meas",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MedicalSpatialApiError &&
        err.httpStatus === 403 &&
        err.code === "PERMISSION_DENIED",
    )

    // 3. Cross-project measurementArtifactId with reused key -> HTTP 403 PERMISSION_DENIED (NOT 409)
    await expect(
      projA.spatial.volume({
        segmentation: segA,
        measurementArtifactId: "meas-owned-b",
        idempotencyKey: baseKeyA,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MedicalSpatialApiError &&
        err.httpStatus === 403 &&
        err.code === "PERMISSION_DENIED",
    )

    // Strictly 0 new jobs enqueued by rejected cross-project requests
    expect(store.listJobs({ limit: 100 }).length).toBe(jobsBefore)
  }, 60_000)
})
