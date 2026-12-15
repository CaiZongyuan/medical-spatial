import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { cpus, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  HealthResponseSchema,
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "@medical-spatial/contracts"
import { createClient } from "@medical-spatial/sdk"
import { afterEach, describe, expect, it } from "vitest"
import {
  ensureWorkspaceService,
  type OwnedWorkspaceService,
} from "../src/service-manager.js"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")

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

function generateSchedulerPhantomFixture(outDir: string): {
  volumePath: string
  maskDir: string
} {
  mkdirSync(outDir, { recursive: true })
  const maskDir = join(outDir, "masks")
  mkdirSync(maskDir, { recursive: true })
  const volumePath = join(outDir, "sched_phantom_ct.nii.gz")

  const pyScript = `
import pathlib, SimpleITK as sitk, numpy as np

out_dir = pathlib.Path(${JSON.stringify(outDir)})
mask_dir = out_dir / "masks"

spacing = (1.0, 1.0, 2.0)
origin = (-16.0, -16.0, 0.0)
direction = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0)

def write_nii(arr_zyx, path):
    img = sitk.GetImageFromArray(arr_zyx)
    img.SetSpacing(spacing)
    img.SetOrigin(origin)
    img.SetDirection(direction)
    sitk.WriteImage(img, str(path))

ct = np.full((16, 32, 32), -1000, dtype=np.int16)
ct[2:14, 4:28, 4:28] = 65
write_nii(ct, out_dir / "sched_phantom_ct.nii.gz")

m1 = np.zeros((16, 32, 32), dtype=np.uint8)
m1[2:14, 5:25, 5:25] = 1
write_nii(m1, mask_dir / "liver_block.nii.gz")

m2 = np.zeros((16, 32, 32), dtype=np.uint8)
m2[4:12, 10:20, 10:20] = 1
write_nii(m2, mask_dir / "tumor_block.nii.gz")
`
  execFileSync(resolveVenvPython(), ["-c", pyScript], {
    cwd: ENGINE_DIR,
    stdio: "pipe",
  })
  return { volumePath, maskDir }
}

interface ParsedSseEvent {
  id?: string
  event: string
  data: unknown
}

function parseSseBlock(block: string): ParsedSseEvent | null {
  const lines = block.split(/\r?\n/)
  let id: string | undefined
  let event = "message"
  const dataLines: string[] = []
  for (const line of lines) {
    if (!line || line.startsWith(":")) continue
    if (line.startsWith("id:")) {
      id = line.slice(3).trim()
    } else if (line.startsWith("event:")) {
      event = line.slice(6).trim()
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trim())
    }
  }
  if (dataLines.length === 0) return null
  const raw = dataLines.join("\n")
  let data: unknown = raw
  try {
    data = JSON.parse(raw)
  } catch {
    // keep raw string
  }
  return { id, event, data }
}

async function readAllSseEvents(
  res: Response,
  timeoutMs = 5_000,
): Promise<ParsedSseEvent[]> {
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  const events: ParsedSseEvent[] = []
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now())
    const readResult = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolveTimeout) =>
        setTimeout(() => resolveTimeout({ done: true, value: undefined }), remaining),
      ),
    ])
    if (readResult.done) break
    buffer += decoder.decode(readResult.value, { stream: true })
    let idx = buffer.indexOf("\n\n")
    while (idx !== -1) {
      const chunk = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      const parsed = parseSseBlock(chunk)
      if (parsed) events.push(parsed)
      idx = buffer.indexOf("\n\n")
    }
  }
  try {
    await reader.cancel()
  } catch {
    // ignore
  }
  return events
}

function sampleProcessRssBytes(pid: number | null): number | null {
  if (!pid || pid <= 0) return null
  try {
    if (process.platform === "win32") {
      // Sum WorkingSet64 across the process and its direct children (handles uv venv python.exe launcher shims!)
      const psScript = [
        `$pids = @(${pid})`,
        `$children = Get-CimInstance Win32_Process -Filter "ParentProcessId = ${pid}" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ProcessId`,
        `if ($children) { $pids += $children }`,
        `$sum = (Get-Process -Id $pids -ErrorAction SilentlyContinue | Measure-Object -Property WorkingSet64 -Sum).Sum`,
        `Write-Output $sum`,
      ].join("; ")
      const out = execFileSync(
        "powershell",
        ["-NoProfile", "-Command", psScript],
        { encoding: "utf8", timeout: 4000 },
      ).trim()
      const parsed = Number(out)
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null
    }
    const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 3000,
    }).trim()
    const kb = Number(out)
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null
  } catch {
    return null
  }
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 25,
): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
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

describe("MS-29 Dual-Pool Worker Scheduler, Priority Lanes, Cancel-vs-Commit Races, Resource Budgets & SSE Auth", () => {
  it("runs concurrent interactive slices & draft strokes unblocked during slow background reconstruct, coalesces superseded previews, handles Order A cancel->cleanup->same-key retry and Order B commit-before-cancel", async () => {
    const fixturesDir = makeTempDir("ms29-e2e-fix-")
    const wsDir = makeTempDir("ms29-e2e-ws-")
    const { volumePath, maskDir } = generateSchedulerPhantomFixture(fixturesDir)

    const workspaceId = "ws-ms29-e2e"
    const writerToken = "ms29_writer_token_alpha_001"

    const svc = (await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId,
      hostName: "ms29-e2e-host",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [fixturesDir],
      workerOptions: {
        envOverrides: {
          MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS: "900",
        },
      },
      initialCredentials: [
        {
          token: writerToken,
          principal: {
            actorId: "researcher-ms29",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [`${workspaceId}:*`],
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
      ],
    })) as OwnedWorkspaceService
    runningServices.push(svc)

    const client = createClient({
      baseUrl: svc.baseUrl,
      token: writerToken,
      workspaceId,
    })

    // 1. Verify initial /v1/health: persistent lightweight interactive worker booted, background NOT spawned yet!
    const rawHealth1 = await (await fetch(`${svc.baseUrl}/v1/health`)).text()
    expect(containsLocalFilesystemPath(rawHealth1)).toBe(false)
    const health1 = HealthResponseSchema.parse(JSON.parse(rawHealth1))
    expect(health1.data.status).toBe("ok")
    expect(health1.data.scheduler).toBeDefined()
    const sched1 = health1.data.scheduler!
    const interactivePidBefore = sched1.interactiveWorkerPid
    expect(interactivePidBefore).toBeTypeOf("number")
    expect(sched1.backgroundWorkerPid).toBeNull()
    expect(sched1.interactivePoolLazyModulesLoaded).toEqual([])
    expect(sched1.reservedInteractiveCores).toBe(2)
    expect(sched1.maxNativeThreads).toBe(Math.max(1, cpus().length - 2))
    expect(sched1.maxBackgroundConcurrency).toBe(1)

    // 2. Create project, import CT + 2-segment mask
    const projRes = await client.projects.create({
      projectId: "proj-ms29",
      name: "MS-29 Scheduler Study",
      idempotencyKey: "ms29-create-proj",
    })
    expect(projRes.projectId).toBe("proj-ms29")
    const proj = client.projects.open("proj-ms29")

    const volImport = await proj.nifti.importVolume({
      source: { kind: "path", path: volumePath },
      name: "Scheduler Phantom CT",
      idempotencyKey: "ms29-import-vol",
    })
    const volRef = volImport.volume

    const segImport = await proj.nifti.importMask({
      referenceVolume: volRef,
      source: { kind: "path", path: maskDir },
      name: "Scheduler Phantom Mask Set",
      idempotencyKey: "ms29-import-seg",
      segments: [
        {
          segmentId: "seg-1-liver",
          segmentNumber: 1,
          label: "Liver Block",
          fileName: "liver_block.nii.gz",
        },
        {
          segmentId: "seg-2-tumor",
          segmentNumber: 2,
          label: "Tumor Block",
          fileName: "tumor_block.nii.gz",
        },
      ],
    })
    const segRef = segImport.segmentation
    const segInspect = await proj.segmentations.inspect(segRef.id, segRef.revision)
    const liverSeg = segInspect.segments.find((s) => s.label.toLowerCase().includes("liver"))!
    const tumorSeg = segInspect.segments.find((s) => s.label.toLowerCase().includes("tumor"))!

    // Confirm background worker was spawned on-demand with a DISTINCT PID from interactive worker!
    const bgPidAfterImport = svc.runtime.workerManager.getBackgroundWorkerPid()
    expect(bgPidAfterImport).toBeTypeOf("number")
    expect(bgPidAfterImport).not.toBe(interactivePidBefore)

    // 3. Create a draft for foreground stroke edits during background reconstruct
    const draft = await proj.drafts.create({
      base: segRef,
      idempotencyKey: "ms29-create-draft",
    })

    // 4. Submit slow background spatial.reconstruct (Order A target)
    const cancelKey = "ms29-order-a-reconstruct-key"
    const slowHandle = await proj.spatial.reconstruct({
      segmentation: segRef,
      segmentId: liverSeg.segmentId,
      meshRole: "formal",
      name: "Liver Formal Surface (Order A)",
      idempotencyKey: cancelKey,
    })

    // Wait until background job is actively running on background worker
    await waitForCondition(
      () => svc.runtime.workerScheduler.getTelemetry().activeHeavyJobId === slowHandle.jobId,
      10_000,
    )
    const runningBgPid = svc.runtime.workerManager.getBackgroundWorkerPid()
    expect(runningBgPid).toBeTypeOf("number")
    expect(runningBgPid).not.toBe(interactivePidBefore)

    // 5. While background reconstruct is running, fire 6 foreground image.slice + 1 draft stroke concurrently!
    const interactiveLatenciesMs: number[] = []
    for (let z = 3; z <= 8; z += 1) {
      const t0 = performance.now()
      const sliceRes = await proj.observations.slice({
        volume: volRef,
        plane: "axial",
        sliceIndex: z,
        windowWidth: 400,
        windowLevel: 40,
      })
      const dt = performance.now() - t0
      interactiveLatenciesMs.push(dt)
      expect(sliceRes.widthPx).toBeGreaterThan(0)
    }

    const strokeT0 = performance.now()
    const strokeRes = await proj.drafts.applyStroke({
      draftId: draft.draft.draftId,
      expectedHead: draft.draft.head,
      segmentId: tumorSeg.segmentId,
      operation: "paint",
      plane: "axial",
      sliceIndex: 6,
      pointsLPS: [[-10.0, -10.0, 12.0]],
      radiusMm: 2.0,
      idempotencyKey: "ms29-foreground-stroke-1",
    })
    const strokeLatencyMs = performance.now() - strokeT0
    expect(strokeRes.head.revision).toBe(draft.draft.head.revision + 1)

    // Confirm interactive worker PID NEVER changed and NEVER imported VTK/SimpleITK!
    const healthMid = HealthResponseSchema.parse(
      await (await fetch(`${svc.baseUrl}/v1/health`)).json(),
    )
    expect(healthMid.data.scheduler?.interactiveWorkerPid).toBe(interactivePidBefore)
    expect(healthMid.data.scheduler?.interactivePoolLazyModulesLoaded).toEqual([])
    expect(Math.max(...interactiveLatenciesMs)).toBeLessThan(2000)
    expect(strokeLatencyMs).toBeLessThan(2000)

    // 6. Order A: Cancel active background reconstruct BEFORE it commits!
    const cancelImmediate = await client.cancelJob(slowHandle.jobId, { workspaceId })
    expect(["cancelling", "cancelled"]).toContain(cancelImmediate.status)

    const afterCancel = await client.waitForJob(slowHandle.jobId, {
      workspaceId,
      pollIntervalMs: 25,
      timeoutMs: 15_000,
    })
    expect(afterCancel.status).toBe("cancelled")
    expect(afterCancel.receipt).toBeNull()
    expect(afterCancel.error?.code).toBe("CANCELLED")

    // Confirm background process exited, interactive worker stayed alive untouched, zero mesh published, zero stale staging!
    expect(svc.runtime.workerManager.getInteractiveWorkerPid()).toBe(interactivePidBefore)
    expect(svc.runtime.workerManager.getBackgroundWorkerPid()).toBeNull()
    const meshesAfterCancel = await client.artifacts.list({
      workspaceId,
      projectId: "proj-ms29",
      kind: "mesh",
    })
    expect(meshesAfterCancel.totalCount).toBe(0)

    const mountedStore = svc.workspaceRegistry.getMountedWorkspace(workspaceId).store
    const verifyCancel = mountedStore.verifyWorkspace()
    expect(verifyCancel.ok).toBe(true)
    expect(verifyCancel.staleStagingCount).toBe(0)
    expect(mountedStore.getJobPinnedAssetIds(slowHandle.jobId)).toEqual([])

    // Health stays 'ok' after clean cancellation (not degraded!)
    const healthAfterCancel = HealthResponseSchema.parse(
      await (await fetch(`${svc.baseUrl}/v1/health`)).json(),
    )
    expect(healthAfterCancel.data.status).toBe("ok")
    expect(healthAfterCancel.data.worker.status).toBe("ok")

    // 7. Same-key retry after Order A cancel -> executes cleanly in-place and publishes strictly 1 unique mesh!
    const retryHandle = await proj.spatial.reconstruct({
      segmentation: segRef,
      segmentId: liverSeg.segmentId,
      meshRole: "formal",
      name: "Liver Formal Surface (Order A)",
      idempotencyKey: cancelKey,
    })
    expect(retryHandle.jobId).toBe(slowHandle.jobId)
    expect(retryHandle.replayed).toBe(false)

    const retryResult = await retryHandle.waitForResult({
      pollIntervalMs: 40,
      timeoutMs: 30_000,
    })
    expect(retryResult.mesh.id).toBeTruthy()
    expect(retryResult.mesh.revision).toBe(1)
    expect(retryResult.triangleCount).toBeGreaterThan(0)

    const meshesAfterRetry = await client.artifacts.list({
      workspaceId,
      projectId: "proj-ms29",
      kind: "mesh",
    })
    expect(meshesAfterRetry.totalCount).toBe(1)

    // 8. Order B: Commit completed BEFORE cancel -> racing POST /v1/jobs/:id/cancel returns original succeeded receipt!
    const succeededJobBefore = await client.getJob(slowHandle.jobId, { workspaceId })
    expect(succeededJobBefore.status).toBe("succeeded")
    expect(succeededJobBefore.receipt).not.toBeNull()

    const lateCancelJob = await client.cancelJob(slowHandle.jobId, { workspaceId })
    expect(lateCancelJob.status).toBe("succeeded")
    expect(lateCancelJob.receipt).toEqual(succeededJobBefore.receipt)
    expect(lateCancelJob.result).toEqual(succeededJobBefore.result)

    // 9. Queued Preview Coalescing (SUPERSEDED_PREVIEW) & Formal Never Coalesced!
    // Start a slow formal job on tumorSeg so the single background worker slot is occupied
    const formalBlocker = await proj.spatial.reconstruct({
      segmentation: segRef,
      segmentId: tumorSeg.segmentId,
      meshRole: "formal",
      smoothingIterations: 2,
      name: "Formal Blocker",
      idempotencyKey: "ms29-formal-blocker",
    })
    await waitForCondition(
      () => svc.runtime.workerScheduler.getTelemetry().activeHeavyJobId === formalBlocker.jobId,
      10_000,
    )

    // While formalBlocker is running, enqueue 3 preview jobs sequentially for liverSeg AND 1 formal job!
    const p1 = await proj.spatial.reconstruct({
      segmentation: segRef,
      segmentId: liverSeg.segmentId,
      meshRole: "preview",
      smoothingIterations: 1,
      name: "Preview 1 (Superseded)",
      idempotencyKey: "ms29-prev-1",
    })
    const p2 = await proj.spatial.reconstruct({
      segmentation: segRef,
      segmentId: liverSeg.segmentId,
      meshRole: "preview",
      smoothingIterations: 2,
      name: "Preview 2 (Superseded)",
      idempotencyKey: "ms29-prev-2",
    })
    const p3 = await proj.spatial.reconstruct({
      segmentation: segRef,
      segmentId: liverSeg.segmentId,
      meshRole: "preview",
      smoothingIterations: 3,
      name: "Preview 3 (Latest Winner)",
      idempotencyKey: "ms29-prev-3",
    })
    const f2 = await proj.spatial.reconstruct({
      segmentation: segRef,
      segmentId: tumorSeg.segmentId,
      meshRole: "formal",
      smoothingIterations: 3,
      name: "Formal 2 (Never Coalesced)",
      idempotencyKey: "ms29-formal-2",
    })

    const [rBlocker, rP1, rP2, rP3, rF2] = await Promise.all([
      client.waitForJob(formalBlocker.jobId, { workspaceId, timeoutMs: 30_000 }),
      client.waitForJob(p1.jobId, { workspaceId, timeoutMs: 30_000 }),
      client.waitForJob(p2.jobId, { workspaceId, timeoutMs: 30_000 }),
      client.waitForJob(p3.jobId, { workspaceId, timeoutMs: 30_000 }),
      client.waitForJob(f2.jobId, { workspaceId, timeoutMs: 30_000 }),
    ])

    expect(rBlocker.status).toBe("succeeded")
    expect(rF2.status).toBe("succeeded") // formal NEVER coalesced!
    expect(rP3.status).toBe("succeeded") // latest preview succeeded!
    // Earlier queued previews were coalesced with SUPERSEDED_PREVIEW!
    expect(rP1.status).toBe("cancelled")
    expect(rP1.error?.details?.reason).toBe("SUPERSEDED_PREVIEW")
    expect(rP2.status).toBe("cancelled")
    expect(rP2.error?.details?.reason).toBe("SUPERSEDED_PREVIEW")

    const finalHealth = HealthResponseSchema.parse(
      await (await fetch(`${svc.baseUrl}/v1/health`)).json(),
    )
    expect(finalHealth.data.scheduler!.coalescedPreviewCount).toBeGreaterThanOrEqual(2)
    expect(finalHealth.data.scheduler!.interactivePoolLazyModulesLoaded).toEqual([])
    expect(hasLeakedPathInJson(finalHealth)).toBe(false)
  }, 90_000)

  it("rejects over-budget spatial.reconstruct BEFORE allocating with LIMIT_EXCEEDED and actionable suggestions", async () => {
    const fixturesDir = makeTempDir("ms29-budget-fix-")
    const wsDir = makeTempDir("ms29-budget-ws-")
    const { volumePath, maskDir } = generateSchedulerPhantomFixture(fixturesDir)

    const workspaceId = "ws-ms29-budget"
    const token = "ms29_budget_token_001"

    const svc = (await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId,
      hostName: "ms29-budget-host",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [fixturesDir],
      resourceBudget: {
        maxWorkerBytes: 96_000,
        reservedInteractiveBytes: 64_000, // 32_000 bytes available heavy!
      },
      initialCredentials: [
        {
          token,
          principal: {
            actorId: "researcher-budget",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [`${workspaceId}:*`],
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
      ],
    })) as OwnedWorkspaceService
    runningServices.push(svc)

    const client = createClient({ baseUrl: svc.baseUrl, token, workspaceId })
    await client.projects.create({
      projectId: "proj-budget",
      name: "Budget Guard Project",
      idempotencyKey: "budget-proj",
    })
    const proj = client.projects.open("proj-budget")
    const vol = await proj.nifti.importVolume({
      source: { kind: "path", path: volumePath },
      name: "Budget CT",
      idempotencyKey: "budget-vol",
    })
    const seg = await proj.nifti.importMask({
      referenceVolume: vol.volume,
      source: { kind: "path", path: maskDir },
      name: "Budget Mask",
      idempotencyKey: "budget-seg",
      segments: [
        {
          segmentId: "seg-1-liver",
          segmentNumber: 1,
          label: "Liver Block",
          fileName: "liver_block.nii.gz",
        },
      ],
    })
    const segInspect = await proj.segmentations.inspect(
      seg.segmentation.id,
      seg.segmentation.revision,
    )
    const liverSeg = segInspect.segments.find((s) => s.label.toLowerCase().includes("liver"))!

    const recHandle = await proj.spatial.reconstruct({
      segmentation: seg.segmentation,
      segmentId: liverSeg.segmentId,
      meshRole: "formal",
      idempotencyKey: "budget-exceeded-rec",
    })
    const failedJob = await client.waitForJob(recHandle.jobId, {
      workspaceId,
      pollIntervalMs: 25,
      timeoutMs: 15_000,
    })

    expect(failedJob.status).toBe("failed")
    expect(failedJob.error?.code).toBe("LIMIT_EXCEEDED")
    expect(failedJob.error?.retryable).toBe(false)
    expect(Number(failedJob.error?.details?.estimatedBytes)).toBeGreaterThan(32_000)
    expect(failedJob.error?.details?.budgetBytes).toBe(96_000)
    expect(failedJob.error?.details?.reservedInteractiveBytes).toBe(64_000)
    expect(failedJob.error?.suggestions?.length).toBeGreaterThanOrEqual(1)
    expect(hasLeakedPathInJson(failedJob)).toBe(false)

    const meshes = await client.artifacts.list({
      workspaceId,
      projectId: "proj-budget",
      kind: "mesh",
    })
    expect(meshes.totalCount).toBe(0)
  }, 60_000)

  it("enforces SSE Last-Event-ID dedup, sequence-gap/ahead resync, live mid-flight token revocation & permission narrowing, and cancel auth checks", async () => {
    const wsDir = makeTempDir("ms29-sse-ws-")
    const workspaceId = "ws-ms29-sse"
    const adminToken = "ms29_sse_admin_token_001"
    const userToken = "ms29_sse_user_token_002"
    const scopedToken = "ms29_sse_scoped_token_003"

    const svc = (await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId,
      hostName: "ms29-sse-host",
      port: 0,
      persistentWorker: true,
      eventRetentionLimit: 4,
      sseKeepaliveMs: 150,
      initialCredentials: [
        {
          token: adminToken,
          principal: {
            actorId: "admin-ms29",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [`${workspaceId}:*`],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.WORKSPACE_ADMIN,
              SERVICE_PERMISSIONS.PROJECT_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
        {
          token: userToken,
          principal: {
            actorId: "user-revokable",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [`${workspaceId}:proj-a`],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
        {
          token: scopedToken,
          principal: {
            actorId: "user-narrowable",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [`${workspaceId}:proj-a`],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
      ],
    })) as OwnedWorkspaceService
    runningServices.push(svc)

    const admin = createClient({
      baseUrl: svc.baseUrl,
      token: adminToken,
      workspaceId,
    })
    await admin.projects.create({
      projectId: "proj-a",
      name: "Project A",
      idempotencyKey: "sse-proj-a",
    })

    // Generate enough jobs/events (> eventRetentionLimit=4) so seq=0 falls outside retention window
    const jobIds: string[] = []
    for (let i = 0; i < 4; i += 1) {
      const res = await fetch(`${svc.baseUrl}/v1/operations/probe.asyncCompute`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          workspaceId,
          projectId: "proj-a",
          idempotencyKey: `sse-probe-${i}`,
          input: { seed: `s-${i}`, byteCount: 32, delayMs: 10 },
        }),
      })
      const body = (await res.json()) as { jobId: string }
      jobIds.push(body.jobId)
      await admin.waitForJob(body.jobId, { workspaceId, timeoutMs: 15_000 })
    }

    // 1. Sequence-gap resync (afterSeq=0 when earliestRetainedSeq > 1)
    const gapRes = await fetch(
      `${svc.baseUrl}/v1/events?workspaceId=${workspaceId}&projectId=proj-a&afterSeq=0&follow=0`,
      { headers: { Authorization: `Bearer ${userToken}` } },
    )
    expect(gapRes.status).toBe(200)
    const gapEvents = await readAllSseEvents(gapRes)
    expect(gapEvents.length).toBeGreaterThanOrEqual(1)
    expect(gapEvents[0].event).toBe("resync")
    const gapPayload = gapEvents[0].data as { reason: string; latestSeq: number }
    expect(gapPayload.reason).toBe("sequence_gap")
    expect(gapPayload.latestSeq).toBeGreaterThan(4)

    // 2. Sequence-ahead resync (Last-Event-ID=999999)
    const aheadRes = await fetch(
      `${svc.baseUrl}/v1/events?workspaceId=${workspaceId}&projectId=proj-a&follow=0`,
      {
        headers: {
          Authorization: `Bearer ${userToken}`,
          "Last-Event-ID": "999999",
        },
      },
    )
    expect(aheadRes.status).toBe(200)
    const aheadEvents = await readAllSseEvents(aheadRes)
    expect(aheadEvents[0].event).toBe("resync")
    expect((aheadEvents[0].data as { reason: string }).reason).toBe("sequence_ahead")

    // 3. Last-Event-ID deduplication: reconnect at latestSeq - 2 -> strictly > cursor, zero duplicates!
    const cursor = gapPayload.latestSeq - 2
    const replayRes = await fetch(
      `${svc.baseUrl}/v1/events?workspaceId=${workspaceId}&projectId=proj-a&follow=0`,
      {
        headers: {
          Authorization: `Bearer ${userToken}`,
          "Last-Event-ID": String(cursor),
        },
      },
    )
    expect(replayRes.status).toBe(200)
    const replayEvents = await readAllSseEvents(replayRes)
    const seenSeqs = new Set<number>()
    for (const ev of replayEvents) {
      expect(ev.event).toBe("workspace.event")
      const seq = (ev.data as { sequence: number }).sequence
      expect(seq).toBeGreaterThan(cursor)
      expect(seenSeqs.has(seq)).toBe(false)
      seenSeqs.add(seq)
    }

    // 4. Live mid-flight token revocation closes an ALREADY-OPEN SSE stream immediately!
    const liveRevokeRes = await fetch(
      `${svc.baseUrl}/v1/events?workspaceId=${workspaceId}&projectId=proj-a&afterSeq=${gapPayload.latestSeq}&follow=1`,
      { headers: { Authorization: `Bearer ${userToken}` } },
    )
    expect(liveRevokeRes.status).toBe(200)
    setTimeout(() => {
      svc.authManager.revokeToken(userToken)
    }, 80)
    const revokedStreamEvents = await readAllSseEvents(liveRevokeRes, 3_000)
    expect(revokedStreamEvents.some((e) => e.event === "error")).toBe(true)
    const errEv = revokedStreamEvents.find((e) => e.event === "error")!
    expect((errEv.data as { code: string }).code).toBe("UNAUTHORIZED")

    // 5. Live mid-flight project permission removal closes an ALREADY-OPEN SSE stream with PERMISSION_DENIED!
    const liveNarrowRes = await fetch(
      `${svc.baseUrl}/v1/events?workspaceId=${workspaceId}&projectId=proj-a&afterSeq=${gapPayload.latestSeq}&follow=1`,
      { headers: { Authorization: `Bearer ${scopedToken}` } },
    )
    expect(liveNarrowRes.status).toBe(200)
    setTimeout(() => {
      svc.authManager.updatePrincipal(scopedToken, (p) => ({
        ...p,
        allowedProjects: [`${workspaceId}:proj-other`],
      }))
    }, 80)
    const narrowedEvents = await readAllSseEvents(liveNarrowRes, 3_000)
    expect(narrowedEvents.some((e) => e.event === "error")).toBe(true)
    const permEv = narrowedEvents.find((e) => e.event === "error")!
    expect((permEv.data as { code: string }).code).toBe("PERMISSION_DENIED")

    // 6. POST /v1/jobs/:id/cancel enforces live auth: revoked token -> 401, narrowed/read-only -> 403!
    const cancelRevoked = await fetch(
      `${svc.baseUrl}/v1/jobs/${jobIds[0]}/cancel?workspaceId=${workspaceId}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${userToken}` },
      },
    )
    expect(cancelRevoked.status).toBe(401)

    const cancelForbidden = await fetch(
      `${svc.baseUrl}/v1/jobs/${jobIds[0]}/cancel?workspaceId=${workspaceId}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${scopedToken}` },
      },
    )
    expect(cancelForbidden.status).toBe(403)
  }, 45_000)

  it("runs real CRLM-CT-1005 concurrent axial slices + Liver reconstruct cancel + same-key retry with latency & peak memory sampling", async () => {
    const crlm = findLocalTciaCrlmPaths()
    if (!crlm) {
      return
    }

    const wsDir = makeTempDir("ms29-crlm-ws-")
    const workspaceId = "ws-ms29-crlm"
    const token = "ms29_crlm_token_001"
    const importRoot = resolve(crlm.ctDir, "..")

    const svc = (await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId,
      hostName: "ms29-crlm-host",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [importRoot],
      workerOptions: {
        envOverrides: {
          MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS: "1800",
        },
      },
      initialCredentials: [
        {
          token,
          principal: {
            actorId: "researcher-crlm",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: [`${workspaceId}:*`],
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
      ],
    })) as OwnedWorkspaceService
    runningServices.push(svc)

    const client = createClient({ baseUrl: svc.baseUrl, token, workspaceId })
    await client.projects.create({
      projectId: "proj-crlm",
      name: "CRLM-CT-1005 Scheduler Run",
      idempotencyKey: "crlm-proj",
    })
    const proj = client.projects.open("proj-crlm")

    const studyRes = await proj.studies.importFromDirectory({
      directoryPath: crlm.ctDir,
      name: "CRLM-CT-1005 CT",
      idempotencyKey: "crlm-ct-import",
    })
    const segRes = await proj.segmentations.importFromDirectory({
      volume: studyRes.volume,
      path: crlm.segFile,
      name: "CRLM-CT-1005 SEG",
      idempotencyKey: "crlm-seg-import",
    })
    const segInspect = await proj.segmentations.inspect(
      segRes.segmentation.id,
      segRes.segmentation.revision,
    )
    const liverSeg = segInspect.segments.find((s) => s.label.toLowerCase() === "liver")!

    // Ensure interactive worker is warm and record its PID
    const healthBefore = HealthResponseSchema.parse(
      await (await fetch(`${svc.baseUrl}/v1/health`)).json(),
    )
    const interactivePid = healthBefore.data.scheduler!.interactiveWorkerPid!
    expect(interactivePid).toBeTypeOf("number")

    // Start slow real CRLM-CT-1005 Liver surface reconstruction on background worker
    const liverKey = "ms29-crlm-liver-reconstruct"
    const recHandle = await proj.spatial.reconstruct({
      segmentation: segRes.segmentation,
      segmentId: liverSeg.segmentId,
      meshRole: "formal",
      name: "CRLM-CT-1005 Liver Formal",
      idempotencyKey: liverKey,
    })

    await waitForCondition(
      () => svc.runtime.workerScheduler.getTelemetry().activeHeavyJobId === recHandle.jobId,
      15_000,
    )
    const bgPidDuringRun = svc.runtime.workerManager.getBackgroundWorkerPid()
    expect(bgPidDuringRun).toBeTypeOf("number")
    expect(bgPidDuringRun).not.toBe(interactivePid)

    // Run 6 concurrent axial slices across the real 512x512x159 CT volume while Liver reconstruct is running!
    const sliceLatenciesMs: number[] = []
    let peakNodeRssBytes = process.memoryUsage().rss
    let peakInteractiveRssBytes = 0
    let peakBackgroundRssBytes = 0

    for (const z of [40, 60, 80, 87, 100, 120]) {
      const t0 = performance.now()
      const sl = await proj.observations.slice({
        volume: studyRes.volume,
        plane: "axial",
        sliceIndex: z,
        windowWidth: 400,
        windowLevel: 40,
      })
      sliceLatenciesMs.push(Math.round((performance.now() - t0) * 100) / 100)
      expect(sl.widthPx).toBe(512)
      expect(sl.heightPx).toBe(512)
      peakNodeRssBytes = Math.max(peakNodeRssBytes, process.memoryUsage().rss)
    }

    // Confirm background reconstruct is STILL actively running, sample worker memory, then cancel!
    expect(svc.runtime.workerScheduler.getTelemetry().activeHeavyJobId).toBe(recHandle.jobId)
    const iRss = sampleProcessRssBytes(interactivePid)
    if (iRss) peakInteractiveRssBytes = Math.max(peakInteractiveRssBytes, iRss)
    const bRss = sampleProcessRssBytes(svc.runtime.workerManager.getBackgroundWorkerPid())
    if (bRss) peakBackgroundRssBytes = Math.max(peakBackgroundRssBytes, bRss)

    // Cancel active real Liver reconstruction mid-flight!
    const cancelT0 = performance.now()
    await client.cancelJob(recHandle.jobId, { workspaceId })
    const cancelledJob = await client.waitForJob(recHandle.jobId, {
      workspaceId,
      pollIntervalMs: 30,
      timeoutMs: 20_000,
    })
    const cancelConfirmMs = Math.round((performance.now() - cancelT0) * 100) / 100

    expect(cancelledJob.status).toBe("cancelled")
    expect(svc.runtime.workerManager.getInteractiveWorkerPid()).toBe(interactivePid)
    expect(svc.runtime.workerManager.getBackgroundWorkerPid()).toBeNull()

    const mountedStore = svc.workspaceRegistry.getMountedWorkspace(workspaceId).store
    const verifyAfterCancel = mountedStore.verifyWorkspace()
    expect(verifyAfterCancel.ok).toBe(true)
    expect(verifyAfterCancel.staleStagingCount).toBe(0)
    expect(
      (await client.artifacts.list({ workspaceId, projectId: "proj-crlm", kind: "mesh" }))
        .totalCount,
    ).toBe(0)

    // Same-key retry produces strictly 1 unique Liver surface mesh!
    const retryT0 = performance.now()
    const retryHandle = await proj.spatial.reconstruct({
      segmentation: segRes.segmentation,
      segmentId: liverSeg.segmentId,
      meshRole: "formal",
      name: "CRLM-CT-1005 Liver Formal",
      idempotencyKey: liverKey,
    })
    expect(retryHandle.jobId).toBe(recHandle.jobId)
    expect(retryHandle.replayed).toBe(false)

    const retryOut = await retryHandle.waitForResult({
      pollIntervalMs: 50,
      timeoutMs: 60_000,
    })
    const retryDurationMs = Math.round((performance.now() - retryT0) * 100) / 100

    const bgPidAfterRetry = svc.runtime.workerManager.getBackgroundWorkerPid()
    const bRssRetry = sampleProcessRssBytes(bgPidAfterRetry)
    if (bRssRetry) peakBackgroundRssBytes = Math.max(peakBackgroundRssBytes, bRssRetry)
    peakNodeRssBytes = Math.max(peakNodeRssBytes, process.memoryUsage().rss)

    expect(retryOut.vertexCount).toBeGreaterThan(10_000)
    expect(retryOut.triangleCount).toBeGreaterThan(20_000)
    expect(retryOut.degenerateTriangleCount).toBe(0)

    const meshesFinal = await client.artifacts.list({
      workspaceId,
      projectId: "proj-crlm",
      kind: "mesh",
    })
    expect(meshesFinal.totalCount).toBe(1)

    const healthFinal = HealthResponseSchema.parse(
      await (await fetch(`${svc.baseUrl}/v1/health`)).json(),
    )
    expect(healthFinal.data.scheduler?.interactivePoolLazyModulesLoaded).toEqual([])
    expect(hasLeakedPathInJson(healthFinal)).toBe(false)

    // Save sampling snapshot to gitignored .scratch/ms-29/ for evidence documentation
    const scratchDir = resolve(REPO_ROOT, ".scratch", "ms-29")
    mkdirSync(scratchDir, { recursive: true })
    writeFileSync(
      resolve(scratchDir, "crlm-sampling.json"),
      JSON.stringify(
        {
          dataset: "CRLM-CT-1005",
          segment: liverSeg.label,
          totalLogicalCores: healthFinal.data.scheduler?.totalLogicalCores,
          reservedInteractiveCores: healthFinal.data.scheduler?.reservedInteractiveCores,
          maxNativeThreads: healthFinal.data.scheduler?.maxNativeThreads,
          interactiveWorkerPidPreserved:
            healthFinal.data.scheduler?.interactiveWorkerPid === interactivePid,
          interactivePoolLazyModulesLoaded:
            healthFinal.data.scheduler?.interactivePoolLazyModulesLoaded,
          concurrentSliceLatenciesMs: sliceLatenciesMs,
          cancelConfirmMs,
          retryDurationMs,
          retryVertexCount: retryOut.vertexCount,
          retryTriangleCount: retryOut.triangleCount,
          uniquePublishedMeshCount: meshesFinal.totalCount,
          peakNodeRssMiB: Math.round((peakNodeRssBytes / (1024 * 1024)) * 100) / 100,
          peakInteractiveWorkerRssMiB:
            Math.round((peakInteractiveRssBytes / (1024 * 1024)) * 100) / 100,
          peakBackgroundWorkerRssMiB:
            Math.round((peakBackgroundRssBytes / (1024 * 1024)) * 100) / 100,
          staleStagingAfterCancel: verifyAfterCancel.staleStagingCount,
        },
        null,
        2,
      ),
    )
  }, 120_000)
})
