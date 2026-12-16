import { execFile } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { arch, cpus, freemem, homedir, platform, release, totalmem, userInfo } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { chromium } from "playwright-core"
import { SERVICE_PERMISSIONS } from "../packages/contracts/dist/index.js"
import { createClient } from "../packages/sdk/dist/index.js"
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"
import {
  MS30_SCHEMA_VERSION,
  aggregateRawTrace,
  generateStrokeTrajectory64x64,
  roundNum,
  scanForLocalPathsOrSecrets,
  verifySummaryMatchesRawTrace,
} from "./ms30-perf-lib.mjs"

const execFileAsync = promisify(execFile)
const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const HOST_DIST_DIR = resolve(REPO_ROOT, "integrations", "host-example", "dist")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")
const DATASET_GEN_PY = resolve(REPO_ROOT, "benchmarks", "ms30_dataset_gen.py")

const WORKSPACE_ID = "ws-ms30-perf"
const PROJECT_BASIC = "proj-ms30-basic-300x5"
const PROJECT_STANDARD = "proj-ms30-standard-600x20"

const VIEWPORT_WIDTH = 1920
const VIEWPORT_HEIGHT = 1080
const DEVICE_SCALE_FACTOR = 1

function parseCliArgs(argv) {
  const opts = {
    mode: "bench", // "bench" | "observe"
    smoke: false,
    commitOut: false,
    runs: 20,
    scrollRounds: 3,
    scrollSeconds: 30,
    strokes: 100,
    switchRounds: 20,
    corePort: Number(process.env.MS30_CORE_PORT ?? 43001),
    hostPort: Number(process.env.MS30_HOST_PORT ?? 43002),
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--mode" && argv[i + 1]) {
      opts.mode = argv[++i]
    } else if (arg === "--smoke") {
      opts.smoke = true
    } else if (arg === "--commit-out") {
      opts.commitOut = true
    } else if (arg === "--runs" && argv[i + 1]) {
      opts.runs = Math.max(1, Number(argv[++i]))
    } else if (arg === "--scroll-rounds" && argv[i + 1]) {
      opts.scrollRounds = Math.max(1, Number(argv[++i]))
    } else if (arg === "--scroll-seconds" && argv[i + 1]) {
      opts.scrollSeconds = Math.max(2, Number(argv[++i]))
    } else if (arg === "--strokes" && argv[i + 1]) {
      opts.strokes = Math.max(4, Number(argv[++i]))
    } else if (arg === "--switch-rounds" && argv[i + 1]) {
      opts.switchRounds = Math.max(4, Number(argv[++i]))
    }
  }

  if (opts.smoke) {
    opts.runs = 2
    opts.scrollRounds = 1
    opts.scrollSeconds = 3
    opts.strokes = 12
    opts.switchRounds = 10
  }

  return opts
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`)
}

function findChromiumExecutable() {
  if (process.env.MS_CHROMIUM_PATH && existsSync(process.env.MS_CHROMIUM_PATH)) {
    return process.env.MS_CHROMIUM_PATH
  }
  const winDirect = join(
    homedir(),
    "AppData",
    "Local",
    "ms-playwright",
    "chromium-1248",
    "chrome-win64",
    "chrome.exe",
  )
  if (existsSync(winDirect)) return winDirect

  const cacheRoots = [
    join(homedir(), "AppData", "Local", "ms-playwright"),
    join(homedir(), ".cache", "ms-playwright"),
  ]
  for (const root of cacheRoots) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root).sort().reverse()) {
      if (!entry.startsWith("chromium-")) continue
      for (const rel of [
        join("chrome-win64", "chrome.exe"),
        join("chrome-win", "chrome.exe"),
        join("chrome-linux", "chrome"),
      ]) {
        const cand = join(root, entry, rel)
        if (existsSync(cand)) return cand
      }
    }
  }
  throw new Error("Pre-installed Chromium executable not found. Set MS_CHROMIUM_PATH.")
}

function resolveEnginePython() {
  const winPy = resolve(ENGINE_DIR, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(ENGINE_DIR, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  throw new Error(
    "engine/spatial/.venv not found. Run `uv --directory engine/spatial sync --locked --no-config --offline` first.",
  )
}

function contentTypeForExt(ext) {
  switch (ext.toLowerCase()) {
    case ".html":
      return "text/html; charset=utf-8"
    case ".js":
    case ".mjs":
      return "application/javascript; charset=utf-8"
    case ".css":
      return "text/css; charset=utf-8"
    case ".svg":
      return "image/svg+xml"
    case ".json":
      return "application/json; charset=utf-8"
    case ".wasm":
      return "application/wasm"
    default:
      return "application/octet-stream"
  }
}

function startStaticHostServer(distDir, port) {
  return new Promise((resolveStart, rejectStart) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0]
      const relPath = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "")
      const fullPath = resolve(distDir, relPath)
      if (
        !fullPath.startsWith(distDir) ||
        !existsSync(fullPath) ||
        !statSync(fullPath).isFile()
      ) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
        res.end("Not Found")
        return
      }
      const data = readFileSync(fullPath)
      res.writeHead(200, {
        "Content-Type": contentTypeForExt(extname(fullPath)),
        "Content-Length": String(data.byteLength),
        "Cache-Control": "no-store",
      })
      res.end(data)
    })
    server.on("error", rejectStart)
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address()
      const boundPort = typeof addr === "object" && addr ? addr.port : port
      resolveStart({
        origin: `http://127.0.0.1:${boundPort}`,
        port: boundPort,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

function measureDirBytesRecursive(dirPath) {
  if (!existsSync(dirPath)) return 0
  let total = 0
  for (const entry of readdirSync(dirPath)) {
    const full = join(dirPath, entry)
    try {
      const st = statSync(full)
      if (st.isDirectory()) {
        total += measureDirBytesRecursive(full)
      } else if (st.isFile()) {
        total += st.size
      }
    } catch {
      // Transient file removed mid-scan
    }
  }
  return total
}

function clearDirectoryContents(dirPath) {
  if (!existsSync(dirPath)) return
  for (const entry of readdirSync(dirPath)) {
    rmSync(join(dirPath, entry), { recursive: true, force: true })
  }
}

async function queryGitInfo() {
  try {
    const { stdout: headSha } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
    })
    const { stdout: branch } = await execFileAsync(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { cwd: REPO_ROOT },
    )
    const { stdout: mainSha } = await execFileAsync(
      "git",
      ["merge-base", "HEAD", "main"],
      { cwd: REPO_ROOT },
    ).catch(() => ({ stdout: "" }))
    return {
      headSha: headSha.trim(),
      branch: branch.trim(),
      baselineMainSha: mainSha.trim() || null,
    }
  } catch {
    return { headSha: "unknown", branch: "unknown", baselineMainSha: null }
  }
}

async function queryPythonVersions(pythonExe) {
  const code = `
import json, platform, numpy, SimpleITK, vtk, zstandard
print(json.dumps({
  "pythonVersion": platform.python_version(),
  "numpyVersion": numpy.__version__,
  "simpleItkVersion": SimpleITK.Version.VersionString(),
  "vtkVersion": vtk.vtkVersion.GetVTKVersion(),
  "zstandardVersion": zstandard.__version__,
}))
`
  const { stdout } = await execFileAsync(pythonExe, ["-c", code], { cwd: ENGINE_DIR })
  return JSON.parse(stdout.trim())
}

async function querySanitizedHardwareInfo() {
  const cpuList = cpus()
  const cpuModel = cpuList[0]?.model?.trim() ?? "unknown"
  const logicalCores = cpuList.length
  const totalRamBytes = totalmem()

  let gpuAdapters = []
  let physicalCores = null
  if (platform() === "win32") {
    try {
      const psCmd = `
        $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1 NumberOfCores
        $gpus = @(Get-CimInstance Win32_VideoController | Select-Object Name, DriverVersion, AdapterRAM)
        @{
          physicalCores = [int]$cpu.NumberOfCores
          gpus = @($gpus | ForEach-Object {
            @{
              name = [string]$_.Name
              driverVersion = [string]$_.DriverVersion
              adapterRamBytes = if ($_.AdapterRAM) { [int64]$_.AdapterRAM } else { $null }
            }
          })
        } | ConvertTo-Json -Depth 4 -Compress
      `
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-Command", psCmd],
        { timeout: 35_000 },
      )
      const parsed = JSON.parse(stdout.trim())
      physicalCores = parsed.physicalCores ?? null
      gpuAdapters = Array.isArray(parsed.gpus) ? parsed.gpus : []
    } catch {
      gpuAdapters = []
    }
  }

  return {
    osPlatform: platform(),
    osRelease: release(),
    osArch: arch(),
    cpuModel,
    physicalCores,
    logicalCores,
    totalRamBytes,
    totalRamGiB: roundNum(totalRamBytes / 1024 ** 3, 2),
    gpuAdapters,
    referenceBaselineSpec: {
      cpuCores: 8,
      ramGiB: 16,
      vramGiB: 4,
      viewport: `${VIEWPORT_WIDTH}x${VIEWPORT_HEIGHT}`,
      deviceScaleFactor: DEVICE_SCALE_FACTOR,
    },
  }
}

async function sampleOsProcessTelemetry(interactivePid, backgroundPid) {
  const nodeMem = process.memoryUsage()
  const sysFree = freemem()
  const sysTotal = totalmem()

  let chromiumProcessCount = 0
  let chromiumTreeWorkingSetBytes = null
  let chromiumTreePrivateBytes = null
  let interactiveWorkerWorkingSetBytes = null
  let interactiveWorkerPrivateBytes = null
  let backgroundWorkerWorkingSetBytes = null
  let backgroundWorkerPrivateBytes = null

  if (platform() === "win32") {
    try {
      const interPidNum = Number.isInteger(interactivePid) ? interactivePid : -1
      const bgPidNum = Number.isInteger(backgroundPid) ? backgroundPid : -1
      const psCmd = `
        $rootPid = ${process.pid}
        $interPid = ${interPidNum}
        $bgPid = ${bgPidNum}
        $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, WorkingSetSize, PageFileUsage
        $seen = New-Object System.Collections.Generic.HashSet[int]
        $queue = New-Object System.Collections.Generic.Queue[int]
        [void]$seen.Add($rootPid); $queue.Enqueue($rootPid)
        while ($queue.Count -gt 0) {
          $p = $queue.Dequeue()
          foreach ($row in $all) {
            if ($row.ParentProcessId -eq $p -and -not $seen.Contains([int]$row.ProcessId)) {
              [void]$seen.Add([int]$row.ProcessId)
              $queue.Enqueue([int]$row.ProcessId)
            }
          }
        }
        $desc = $all | Where-Object { $seen.Contains([int]$_.ProcessId) -and $_.ProcessId -ne $rootPid }
        $chrome = $desc | Where-Object { $_.Name -like 'chrome*' }
        $chromeWs = ($chrome | Measure-Object -Property WorkingSetSize -Sum).Sum
        $chromePriv = ($chrome | Measure-Object -Property PageFileUsage -Sum).Sum * 1024

        $interRows = $all | Where-Object { $_.ProcessId -eq $interPid -or $_.ParentProcessId -eq $interPid }
        $bgRows = $all | Where-Object { $_.ProcessId -eq $bgPid -or $_.ParentProcessId -eq $bgPid }
        $interWs = ($interRows | Measure-Object -Property WorkingSetSize -Sum).Sum
        $interPriv = ($interRows | Measure-Object -Property PageFileUsage -Sum).Sum * 1024
        $bgWs = ($bgRows | Measure-Object -Property WorkingSetSize -Sum).Sum
        $bgPriv = ($bgRows | Measure-Object -Property PageFileUsage -Sum).Sum * 1024

        @{
          chromeCount = ($chrome | Measure-Object).Count
          chromeWs = [int64]$chromeWs
          chromePriv = [int64]$chromePriv
          interWs = if ($interPid -gt 0 -and ($interRows | Measure-Object).Count -gt 0) { [int64]$interWs } else { $null }
          interPriv = if ($interPid -gt 0 -and ($interRows | Measure-Object).Count -gt 0) { [int64]$interPriv } else { $null }
          bgWs = if ($bgPid -gt 0 -and ($bgRows | Measure-Object).Count -gt 0) { [int64]$bgWs } else { $null }
          bgPriv = if ($bgPid -gt 0 -and ($bgRows | Measure-Object).Count -gt 0) { [int64]$bgPriv } else { $null }
        } | ConvertTo-Json -Compress
      `
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-Command", psCmd],
        { timeout: 12_000 },
      )
      const parsed = JSON.parse(stdout.trim())
      chromiumProcessCount = parsed.chromeCount ?? 0
      chromiumTreeWorkingSetBytes = parsed.chromeWs ?? null
      chromiumTreePrivateBytes = parsed.chromePriv ?? null
      interactiveWorkerWorkingSetBytes = parsed.interWs ?? null
      interactiveWorkerPrivateBytes = parsed.interPriv ?? null
      backgroundWorkerWorkingSetBytes = parsed.bgWs ?? null
      backgroundWorkerPrivateBytes = parsed.bgPriv ?? null
    } catch {
      // Best-effort OS process tree sampling
    }
  }

  return {
    nodeRssBytes: nodeMem.rss,
    nodeHeapUsedBytes: nodeMem.heapUsed,
    nodeExternalBytes: nodeMem.external,
    chromiumProcessCount,
    chromiumTreeWorkingSetBytes,
    chromiumTreePrivateBytes,
    interactiveWorkerWorkingSetBytes,
    interactiveWorkerPrivateBytes,
    backgroundWorkerWorkingSetBytes,
    backgroundWorkerPrivateBytes,
    systemFreeMemoryBytes: sysFree,
    systemTotalMemoryBytes: sysTotal,
  }
}

async function fetchCoreHealth(baseUrl, token) {
  const resp = await fetch(`${baseUrl}/v1/health`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!resp.ok) throw new Error(`GET /v1/health failed: HTTP ${resp.status}`)
  const body = await resp.json()
  return body.data
}

function buildMprUrl(hostOrigin, cfg) {
  const url = new URL(`${hostOrigin}/`)
  url.searchParams.set("mode", "mpr")
  url.searchParams.set("baseUrl", cfg.baseUrl)
  url.searchParams.set("workspaceId", cfg.workspaceId)
  url.searchParams.set("projectId", cfg.projectId)
  url.searchParams.set("volumeRef", `${cfg.volumeRef.id}@${cfg.volumeRef.revision}`)
  url.searchParams.set("segRef", `${cfg.segmentationRef.id}@${cfg.segmentationRef.revision}`)
  url.searchParams.set("landmark", cfg.landmarkVoxel.join(","))
  url.searchParams.set("sessionToken", cfg.sessionToken)
  return url.toString()
}

async function waitForMprReady(page, timeoutMs = 120_000) {
  await page.waitForFunction(
    () => {
      const st = window.__MS_HOST_MPR__?.getState()
      return st && (st.stage === "mpr-ready" || st.stage === "error")
    },
    null,
    { timeout: timeoutMs },
  )
  const snapshot = await page.evaluate(() => ({
    state: window.__MS_HOST_MPR__.getState(),
    firstFrameEvents: window.__MS_HOST_MPR__.getFirstFrameEvents(),
    mprReadyEvents: window.__MS_HOST_MPR__.getMprReadyEvents(),
  }))
  assert(
    snapshot.state.stage === "mpr-ready",
    `Expected mpr-ready, got ${snapshot.state.stage} (${JSON.stringify(snapshot.state.lastError)})`,
  )
  return snapshot
}

async function applyTierVisibility(page, manifest) {
  const hiddenIds = manifest.segments
    .filter((s) => s.defaultVisible === false)
    .map((s) => s.segmentId)
  const visibleIds = manifest.segments
    .filter((s) => s.defaultVisible !== false)
    .map((s) => s.segmentId)

  await page.evaluate(
    ({ vis, hid, activeEdit }) => {
      for (const id of hid) {
        window.__MS_HOST_MPR__.setSegmentVisibility(id, false)
      }
      for (const id of vis) {
        window.__MS_HOST_MPR__.setSegmentVisibility(id, true)
      }
      if (activeEdit) {
        window.__MS_HOST_MPR__.setSelectedSegment(activeEdit)
      }
    },
    {
      vis: visibleIds,
      hid: hiddenIds,
      activeEdit: manifest.activeEditSegmentId,
    },
  )

  const counts = await page.evaluate(() => {
    const segs = window.__MS_HOST_MPR__.getState().segments
    return {
      total: segs.length,
      visible: segs.filter((s) => s.visible).length,
      hidden: segs.filter((s) => !s.visible).length,
      selectedSegmentId: window.__MS_HOST_MPR__.getState().selectedSegmentId,
    }
  })
  assert(
    counts.total === manifest.segmentCount &&
      counts.visible === manifest.visibleSegmentCount,
    `Visibility mismatch: expected ${manifest.visibleSegmentCount}/${manifest.segmentCount} visible, got ${JSON.stringify(counts)}`,
  )
  return counts
}

async function captureFullResourceSample({
  label,
  page,
  workspaceDir,
  baseUrl,
  cliToken,
  backgroundMmapVolumeBytes,
}) {
  const health = await fetchCoreHealth(baseUrl, cliToken)
  const interPid = health.scheduler?.interactiveWorkerPid ?? null
  const bgPid = health.scheduler?.backgroundWorkerPid ?? null
  const osSample = await sampleOsProcessTelemetry(interPid, bgPid)

  let viewer = null
  let surfaceGpuBytes = 0
  if (page && !page.isClosed()) {
    try {
      const browserSnap = await page.evaluate(() => {
        const mpr = window.__MS_HOST_MPR__?.getState?.()
        const surf = window.__MS_HOST_MPR__?.getSurfaceTelemetry?.()
        return {
          tel: mpr?.telemetry ?? null,
          surfaceGpuBytes: surf?.gpuBytes ?? 0,
        }
      })
      if (browserSnap.tel) {
        viewer = {
          renderMode: browserSnap.tel.renderMode,
          renderStrategy: browserSnap.tel.renderStrategy,
          degradationLevel: browserSnap.tel.degradationLevel,
          cachedVolumeCount: browserSnap.tel.cachedVolumeCount,
          cornerstoneCachedVolumeCount: browserSnap.tel.cornerstoneCachedVolumeCount,
          activeListenerCount: browserSnap.tel.activeListenerCount,
          imageCacheBytes: browserSnap.tel.imageCacheBytes,
          sharedVolumeBytes: browserSnap.tel.sharedVolumeBytes,
          maskBufferBytes: browserSnap.tel.maskBufferBytes,
          stagingArrayBytes: browserSnap.tel.stagingArrayBytes,
          extraArrayBytes: browserSnap.tel.extraArrayBytes,
          cpuTotalBytes: browserSnap.tel.cpuTotalBytes,
          gpuTextureBytes: browserSnap.tel.gpuTextureBytes,
          cornerstoneGpuMemoryBytes: browserSnap.tel.cornerstoneGpuMemoryBytes,
          previewMeshBytes: browserSnap.tel.previewMeshBytes,
          jsHeapUsedBytes: browserSnap.tel.jsHeapUsedBytes,
          contextLossCount: browserSnap.tel.contextLossCount,
        }
      }
      surfaceGpuBytes = browserSnap.surfaceGpuBytes ?? 0
    } catch {
      // Page may be on embed editor mode without __MS_HOST_MPR__ active
    }
  }

  return {
    label,
    capturedAt: new Date().toISOString(),
    coreDerivedCacheBytes: measureDirBytesRecursive(
      join(workspaceDir, "cache", "derived"),
    ),
    coreStagingDiskBytes: measureDirBytesRecursive(join(workspaceDir, "staging")),
    backgroundMmapVolumeBytes,
    surfaceGpuBytes,
    scheduler: {
      interactiveWorkerPid: interPid,
      backgroundWorkerPid: bgPid,
      activeHeavyJobId: health.scheduler?.activeHeavyJobId ?? null,
      queuedHeavyCount: health.scheduler?.queuedHeavyCount ?? 0,
      interactiveInFlightCount: health.scheduler?.interactiveInFlightCount ?? 0,
      prefetchPaused: health.scheduler?.prefetchPaused ?? false,
      interactivePoolLazyModulesLoaded:
        health.scheduler?.interactivePoolLazyModulesLoaded ?? [],
    },
    viewer,
    os: osSample,
  }
}

/**
 * Runs continuous real VTK Flying Edges `spatial.reconstruct` jobs in the dedicated
 * background heavy worker pool while an interactive foreground workload executes.
 * Varies smoothingIterations across valid range (1..12) to guarantee real VTK compute
 * (zero mesh-cache shortcut) on every job!
 */
function startConcurrentReconstructLoop({
  project,
  segmentationRef,
  segmentId,
  baseUrl,
  cliToken,
  tagPrefix,
  seqOffset = 0,
}) {
  let stopped = false
  let seq = seqOffset
  const jobs = []
  let firstJobActiveResolve
  const firstJobActivePromise = new Promise((r) => {
    firstJobActiveResolve = r
  })
  let firstJobSignalled = false

  const loopPromise = (async () => {
    while (!stopped) {
      seq += 1
      // Strictly unique (smoothingIterations, smoothingPassBand) pair per job so EVERY
      // background job executes genuine VTK Flying Edges compute (zero mesh cache hit).
      const smoothingIterations = (seq % 90) + 1
      const smoothingPassBand = roundNum(
        0.05 + ((seq * 0.0073) % 1.85),
        4,
      )
      const idempotencyKey = `ms30-concurrent-${tagPrefix}-${seq}-${Date.now()}`
      const tStart = performance.now()
      try {
        const handle = await project.spatial.reconstruct({
          segmentation: segmentationRef,
          segmentId,
          meshRole: "formal",
          smoothingIterations,
          smoothingPassBand,
          decimationTargetReduction: 0,
          includeVtp: true,
          includeBrowserBinary: true,
          name: `Concurrent Reconstruct ${tagPrefix} #${seq}`,
          idempotencyKey,
        })

        // Wait briefly for job to enter running state on background worker before signalling first active
        if (!firstJobSignalled) {
          for (let probe = 0; probe < 40; probe += 1) {
            const h = await fetchCoreHealth(baseUrl, cliToken).catch(() => null)
            if (h?.scheduler?.backgroundWorkerPid && h?.scheduler?.activeHeavyJobId) {
              firstJobSignalled = true
              firstJobActiveResolve({
                jobId: handle.jobId,
                interactiveWorkerPid: h.scheduler.interactiveWorkerPid,
                backgroundWorkerPid: h.scheduler.backgroundWorkerPid,
              })
              break
            }
            await new Promise((r) => setTimeout(r, 50))
          }
          if (!firstJobSignalled) {
            const hFinal = await fetchCoreHealth(baseUrl, cliToken).catch(() => null)
            firstJobSignalled = true
            firstJobActiveResolve({
              jobId: handle.jobId,
              interactiveWorkerPid: hFinal?.scheduler?.interactiveWorkerPid ?? null,
              backgroundWorkerPid: hFinal?.scheduler?.backgroundWorkerPid ?? null,
            })
          }
        }

        const healthMid = await fetchCoreHealth(baseUrl, cliToken).catch(() => null)
        const res = await handle.waitForResult({
          pollIntervalMs: 80,
          timeoutMs: 180_000,
        })
        const healthPost = await fetchCoreHealth(baseUrl, cliToken).catch(() => null)
        const durationMs = roundNum(performance.now() - tStart, 2)
        if (res.cacheHit) {
          throw new Error(
            `Concurrent background reconstruct unexpectedly hit mesh cache (seq=${seq}, iter=${smoothingIterations}, passBand=${smoothingPassBand})`,
          )
        }
        jobs.push({
          seq,
          jobId: res.jobId,
          status: "succeeded",
          smoothingIterations,
          smoothingPassBand,
          cacheHit: res.cacheHit,
          durationMs,
          vertexCount: res.vertexCount,
          triangleCount: res.triangleCount,
          sourceMaskVoxelCount: res.output.sourceMaskVoxelCount,
          interactiveWorkerPid:
            healthMid?.scheduler?.interactiveWorkerPid ??
            healthPost?.scheduler?.interactiveWorkerPid ??
            null,
          backgroundWorkerPid:
            healthMid?.scheduler?.backgroundWorkerPid ??
            healthPost?.scheduler?.backgroundWorkerPid ??
            null,
        })
      } catch (err) {
        const durationMs = roundNum(performance.now() - tStart, 2)
        jobs.push({
          seq,
          status: "failed",
          smoothingIterations,
          durationMs,
          errorMessage: err instanceof Error ? err.message : String(err),
          interactiveWorkerPid: null,
          backgroundWorkerPid: null,
        })
        if (!firstJobSignalled) {
          firstJobSignalled = true
          firstJobActiveResolve(null)
        }
        await new Promise((r) => setTimeout(r, 200))
      }
    }
  })()

  return {
    waitForFirstActive: () => firstJobActivePromise,
    getCompletedCount: () => jobs.filter((j) => j.status === "succeeded").length,
    stopAndDrain: async () => {
      stopped = true
      await loopPromise
      return jobs
    },
  }
}

async function runStartupBench({
  browser,
  hostOrigin,
  workspaceDir,
  tierLabel,
  manifest,
  coreConfig,
  runs,
}) {
  const coldRuns = []
  const warmRuns = []
  let driverLimits = null

  console.log(`[ms30] Startup Cold (${tierLabel}): ${runs} runs...`)
  for (let i = 1; i <= runs; i += 1) {
    // Cold app cache: clear Core cache/derived + brand-new BrowserContext (zero HTTP/JS/WebGL/Cornerstone cache)
    clearDirectoryContents(join(workspaceDir, "cache", "derived"))
    const ctx = await browser.newContext({
      viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
      deviceScaleFactor: DEVICE_SCALE_FACTOR,
    })
    const page = await ctx.newPage()
    const tNav = performance.now()
    const url = buildMprUrl(hostOrigin, coreConfig)
    await page.goto(url, { waitUntil: "domcontentloaded" })
    const snap = await waitForMprReady(page)
    const totalPageLoadMs = roundNum(performance.now() - tNav, 2)
    if (!driverLimits) {
      driverLimits = snap.state.telemetry.driverLimits
    }
    const firstFrameMs = roundNum(snap.firstFrameEvents[0].firstFrameMs, 2)
    const mprReadyMs = roundNum(snap.mprReadyEvents[0].mprReadyMs, 2)
    coldRuns.push({
      runIndex: i,
      firstFrameMs,
      mprReadyMs,
      totalPageLoadMs,
      renderMode: snap.state.telemetry.renderMode,
      reusedSliceCount: snap.state.telemetry.reusedSliceCount,
    })
    await page.evaluate(() => window.__MS_HOST_MPR__.unmount())
    await ctx.close()
    if (i === 1 || i % 5 === 0 || i === runs) {
      console.log(
        `  [${tierLabel} cold ${i}/${runs}] firstFrame=${firstFrameMs} ms, mprReady=${mprReadyMs} ms`,
      )
    }
  }

  console.log(`[ms30] Startup Warm (${tierLabel}): ${runs} runs...`)
  // Warm cache: persistent BrowserContext + primed Core derived cache & warm interactive worker
  const warmCtx = await browser.newContext({
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  })
  const warmPage = await warmCtx.newPage()
  // 1 priming open before measuring 20 warm runs
  await warmPage.goto(buildMprUrl(hostOrigin, coreConfig), {
    waitUntil: "domcontentloaded",
  })
  await waitForMprReady(warmPage)

  for (let i = 1; i <= runs; i += 1) {
    const tOpen = performance.now()
    await warmPage.evaluate(async (cfg) => {
      await window.__MS_HOST_MPR__.openCore({
        baseUrl: cfg.baseUrl,
        workspaceId: cfg.workspaceId,
        projectId: cfg.projectId,
        sessionToken: cfg.sessionToken,
        volumeRef: cfg.volumeRef,
        segmentationRef: cfg.segmentationRef,
        landmarkVoxel: cfg.landmarkVoxel,
        hydrateMpr: true,
        waitForMpr: true,
        reuseViewer: false,
      })
    }, coreConfig)
    const snap = await waitForMprReady(warmPage)
    const totalPageLoadMs = roundNum(performance.now() - tOpen, 2)
    const firstFrameMs = roundNum(snap.firstFrameEvents[0].firstFrameMs, 2)
    const mprReadyMs = roundNum(snap.mprReadyEvents[0].mprReadyMs, 2)
    warmRuns.push({
      runIndex: i,
      firstFrameMs,
      mprReadyMs,
      totalPageLoadMs,
      renderMode: snap.state.telemetry.renderMode,
      reusedSliceCount: snap.state.telemetry.reusedSliceCount,
    })
    if (i === 1 || i % 5 === 0 || i === runs) {
      console.log(
        `  [${tierLabel} warm ${i}/${runs}] firstFrame=${firstFrameMs} ms, mprReady=${mprReadyMs} ms`,
      )
    }
  }
  await warmPage.evaluate(() => window.__MS_HOST_MPR__.unmount())
  await warmCtx.close()

  return {
    driverLimits,
    startupCold: {
      cacheState: "cold-app-cache-fresh-browser-context",
      osPageCacheState:
        platform() === "win32"
          ? "retained-unprivileged-windows-standby-list"
          : "retained-unprivileged",
      coreDerivedCacheCleared: true,
      browserContextFresh: true,
      runs: coldRuns,
    },
    startupWarm: {
      cacheState: "warm-app-cache-primed-context-and-worker",
      osPageCacheState: "warm",
      coreDerivedCacheCleared: false,
      browserContextFresh: false,
      runs: warmRuns,
    },
  }
}

async function runScrollRotateCondition({
  browser,
  hostOrigin,
  workspaceDir,
  baseUrl,
  cliToken,
  project,
  tierLabel,
  conditionLabel,
  manifest,
  coreConfig,
  meshRef,
  scrollRounds,
  scrollSeconds,
  concurrentReconstruct,
  resourceSamples,
}) {
  console.log(
    `[ms30] Scroll & Rotate (${tierLabel} · ${conditionLabel}): ${scrollRounds} rounds x ${scrollSeconds}s...`,
  )
  const ctx = await browser.newContext({
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  })
  const page = await ctx.newPage()
  await page.goto(buildMprUrl(hostOrigin, coreConfig), {
    waitUntil: "domcontentloaded",
  })
  await waitForMprReady(page)
  await applyTierVisibility(page, manifest)

  // Mount the real VTK Flying Edges 3D surface mesh alongside 3-plane MPR for genuine 3D rotation
  const surfaceTel = await page.evaluate(
    async ({ meshRef: mr, cfg }) =>
      window.__MS_HOST_MPR__.loadSurfaceMeshFromCore(mr, {
        baseUrl: cfg.baseUrl,
        workspaceId: cfg.workspaceId,
        projectId: cfg.projectId,
        sessionToken: cfg.sessionToken,
      }),
    { meshRef, cfg: coreConfig },
  )
  assert(
    surfaceTel && surfaceTel.active && surfaceTel.triangleCount > 0,
    `Failed to load 3D surface mesh for scroll/rotate: ${JSON.stringify(surfaceTel)}`,
  )

  let bgLoop = null
  if (concurrentReconstruct) {
    bgLoop = startConcurrentReconstructLoop({
      project,
      segmentationRef: coreConfig.segmentationRef,
      segmentId: manifest.reconstructSegmentId,
      baseUrl,
      cliToken,
      tagPrefix: `scroll-${tierLabel}`,
      seqOffset: 0,
    })
    const activeInfo = await bgLoop.waitForFirstActive()
    console.log(
      `  [${tierLabel} · ${conditionLabel}] Concurrent background reconstruct active: ${JSON.stringify(activeInfo)}`,
    )
  }

  const rounds = []
  const [nx, ny, nz] = manifest.dimensionsXYZ
  const centerZ = manifest.centralSliceZ

  for (let r = 1; r <= scrollRounds; r += 1) {
    const bgBefore = bgLoop ? bgLoop.getCompletedCount() : 0
    const sliceFetchLatenciesMs = []

    // Run real foreground HTTP slice fetches periodically from Node during the 30s round
    // while the browser executes continuous rAF 3-plane MPR scrolling + W/L + zoom + 3D surface orbit!
    let stopProbes = false
    const sliceProbeTask = (async () => {
      let probeIdx = 0
      while (!stopProbes) {
        const z = Math.max(
          0,
          Math.min(nz - 1, centerZ - 40 + ((probeIdx * 11) % 81)),
        )
        const t0 = performance.now()
        try {
          await project.volumes.readAxialSlice(
            coreConfig.volumeRef.id,
            coreConfig.volumeRef.revision,
            z,
          )
          sliceFetchLatenciesMs.push(roundNum(performance.now() - t0, 2))
        } catch {
          // Ignore if stopping
        }
        probeIdx += 1
        await new Promise((res) => setTimeout(res, 1200))
      }
    })()

    // Mid-round OS + Viewer + Core resource snapshot
    const midSampleTimer = setTimeout(() => {
      void captureFullResourceSample({
        label: `${tierLabel}-${conditionLabel}-scroll-r${r}-mid`,
        page,
        workspaceDir,
        baseUrl,
        cliToken,
        backgroundMmapVolumeBytes: manifest.rawVolumeByteLength,
      })
        .then((s) => resourceSamples.push(s))
        .catch(() => {})
    }, Math.max(800, Math.floor((scrollSeconds * 1000) / 2)))

    const browserRound = await page.evaluate(
      async ({ durationMs, dims, cZ }) => {
        const [w, h, d] = dims
        const frameDeltasMs = []
        const frameWorkMs = []
        const zMin = Math.max(10, cZ - 60)
        const zMax = Math.min(d - 11, cZ + 60)
        const zSpan = Math.max(1, zMax - zMin)

        const surfStart =
          window.__MS_HOST_MPR__.getSurfaceTelemetry()?.renderCount ?? 0
        let maxInFlight = 0

        const tStart = performance.now()
        let prevTs = tStart
        let tick = 0

        await new Promise((resolveDone) => {
          const step = (ts) => {
            const elapsed = ts - tStart
            if (tick > 0) {
              frameDeltasMs.push(Math.round((ts - prevTs) * 100) / 100)
            }
            prevTs = ts

            const workStart = performance.now()
            const phase = elapsed / durationMs
            // Deterministic continuous 3-plane linked scrolling + W/L + zoom + 3D surface orbit
            const z = zMin + ((tick * 2) % zSpan)
            const y = Math.round(h * 0.45 + Math.sin(phase * Math.PI * 6) * 32)
            const x = Math.round(w * 0.42 + Math.cos(phase * Math.PI * 6) * 32)
            window.__MS_HOST_MPR__.setCrosshairVoxel([x, y, z])

            // Continuous 3D WebGL2 surface orbit rotation every frame
            const az = -0.65 + phase * Math.PI * 4
            const el = 0.25 + Math.sin(phase * Math.PI * 4) * 0.35
            const orbitZoom = 1.0 + Math.sin(phase * Math.PI * 2) * 0.15
            window.__MS_HOST_MPR__.setSurfaceCameraOrbit(az, el, orbitZoom)

            // Periodic non-mutating W/L & MPR zoom modulation
            if (tick % 15 === 0) {
              const wlWidth = 360 + ((tick / 15) % 4) * 40
              const wlLevel = 40 + ((tick / 15) % 3) * 10
              window.__MS_HOST_MPR__.setWindowLevel(wlWidth, wlLevel)
            }
            if (tick % 30 === 0) {
              const zoom = 1.0 + (((tick / 30) % 3) * 0.12)
              window.__MS_HOST_MPR__.setZoom(zoom)
            }

            frameWorkMs.push(
              Math.round((performance.now() - workStart) * 100) / 100,
            )

            const fm = window.__MS_HOST_MPR__.getState()?.telemetry?.fetchMetrics
            if (fm && fm.inFlightCount > maxInFlight) {
              maxInFlight = fm.inFlightCount
            }

            tick += 1
            if (elapsed < durationMs) {
              requestAnimationFrame(step)
            } else {
              resolveDone()
            }
          }
          requestAnimationFrame(step)
        })

        // Reset zoom/WL cleanly after round
        window.__MS_HOST_MPR__.resetView()
        const finalState = window.__MS_HOST_MPR__.getState()
        const surfEnd =
          window.__MS_HOST_MPR__.getSurfaceTelemetry()?.renderCount ?? 0

        return {
          durationMs: Math.round((performance.now() - tStart) * 100) / 100,
          frameDeltasMs,
          frameWorkMs,
          maxInFlightFetches: maxInFlight,
          abortedFetches: finalState?.telemetry?.fetchMetrics?.abortedCount ?? 0,
          surfaceOrbitRenderCount: Math.max(0, surfEnd - surfStart),
        }
      },
      { durationMs: scrollSeconds * 1000, dims: [nx, ny, nz], cZ: centerZ },
    )

    clearTimeout(midSampleTimer)
    stopProbes = true
    await sliceProbeTask

    const bgAfter = bgLoop ? bgLoop.getCompletedCount() : 0
    rounds.push({
      roundIndex: r,
      durationMs: browserRound.durationMs,
      frameDeltasMs: browserRound.frameDeltasMs,
      frameWorkMs: browserRound.frameWorkMs,
      sliceFetchLatenciesMs,
      maxInFlightFetches: browserRound.maxInFlightFetches,
      abortedFetches: browserRound.abortedFetches,
      surfaceOrbitRenderCount: browserRound.surfaceOrbitRenderCount,
      backgroundJobsCompletedDuringRound: Math.max(0, bgAfter - bgBefore),
    })

    const endSample = await captureFullResourceSample({
      label: `${tierLabel}-${conditionLabel}-scroll-r${r}-end`,
      page,
      workspaceDir,
      baseUrl,
      cliToken,
      backgroundMmapVolumeBytes: manifest.rawVolumeByteLength,
    })
    resourceSamples.push(endSample)

    console.log(
      `  [${tierLabel} · ${conditionLabel} round ${r}/${scrollRounds}] frames=${browserRound.frameDeltasMs.length}, sliceProbes=${sliceFetchLatenciesMs.length}, bgDone=${Math.max(0, bgAfter - bgBefore)}`,
    )
  }

  let completedBgJobs = []
  if (bgLoop) {
    completedBgJobs = await bgLoop.stopAndDrain()
  }

  await page.evaluate(() => window.__MS_HOST_MPR__.unmount())
  await ctx.close()

  return {
    surfaceMeshTelemetry: surfaceTel,
    rounds,
    completedBgJobs,
  }
}

async function runStrokeBurstCondition({
  browser,
  hostOrigin,
  workspaceDir,
  baseUrl,
  cliToken,
  project,
  tierLabel,
  conditionLabel,
  manifest,
  coreConfig,
  trajectory,
  concurrentReconstruct,
  resourceSamples,
}) {
  console.log(
    `[ms30] 64x64 Continuous Strokes (${tierLabel} · ${conditionLabel}): ${trajectory.strokes.length} strokes...`,
  )

  const ctx = await browser.newContext({
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  })
  const page = await ctx.newPage()
  await page.goto(`${hostOrigin}/?mode=embed&lazy=true`, {
    waitUntil: "networkidle",
  })
  await page.evaluate(() => window.__MS_HOST_EMBED__.whenReady())
  const loadRes = await page.evaluate(() =>
    window.__MS_HOST_EMBED__.loadToolsOnDemand(),
  )
  assert(loadRes?.toolsLoaded === true, "Embed annotation tools failed to load")

  await page.evaluate(
    async (cfg) => {
      await window.__MS_HOST_EMBED__.openCore({
        baseUrl: cfg.baseUrl,
        workspaceId: cfg.workspaceId,
        projectId: cfg.projectId,
        sessionToken: cfg.sessionToken,
        volumeRef: cfg.volumeRef,
        segmentationRef: cfg.segmentationRef,
        segmentId: cfg.segmentId,
        sliceIndex: cfg.sliceIndex,
        studySessionId: cfg.studySessionId,
        commitDelayMs: 0,
      })
    },
    {
      ...coreConfig,
      segmentId: manifest.activeEditSegmentId,
      sliceIndex: manifest.centralSliceZ,
      studySessionId: `ms30-strokes-${tierLabel}-${conditionLabel}`,
    },
  )

  const draftId = await page.evaluate(
    () => window.__MS_HOST_EMBED__.getState().editor.draftId,
  )
  assert(draftId, "Expected active draftId for stroke benchmark")

  let bgLoop = null
  if (concurrentReconstruct) {
    bgLoop = startConcurrentReconstructLoop({
      project,
      segmentationRef: coreConfig.segmentationRef,
      segmentId: manifest.reconstructSegmentId,
      baseUrl,
      cliToken,
      tagPrefix: `strokes-${tierLabel}`,
      seqOffset: 100,
    })
    const activeInfo = await bgLoop.waitForFirstActive()
    console.log(
      `  [${tierLabel} · ${conditionLabel}] Concurrent background reconstruct active: ${JSON.stringify(activeInfo)}`,
    )
  }

  const bgBefore = bgLoop ? bgLoop.getCompletedCount() : 0

  // Capture mid-burst resource sample once strokes are underway
  const midSampleTimer = setTimeout(() => {
    void captureFullResourceSample({
      label: `${tierLabel}-${conditionLabel}-strokes-mid`,
      page: null,
      workspaceDir,
      baseUrl,
      cliToken,
      backgroundMmapVolumeBytes: manifest.rawVolumeByteLength,
    })
      .then((s) => resourceSamples.push(s))
      .catch(() => {})
  }, 1500)

  const runResult = await page.evaluate(
    async ({ strokes, runTag }) => {
      const editor = window.__MS_HOST_EMBED__
      const recordedByCmd = new Map()
      const perStroke = []
      let backpressurePauseCount = 0
      let totalBacklogWaitMs = 0

      // Attach listener to capture exact queued -> succeeded timestamps across all 100 strokes
      const tBurstStart = performance.now()

      const waitNextRaf = () =>
        new Promise((resolveRaf) => requestAnimationFrame(() => resolveRaf()))

      // Track event log snapshots incrementally (event log caps at 250 entries, so poll frequently)
      const harvestEvents = () => {
        const log = editor.getEventLog()
        for (const ev of log) {
          if (!ev.commandId) continue
          let rec = recordedByCmd.get(ev.commandId)
          if (!rec) {
            rec = {}
            recordedByCmd.set(ev.commandId, rec)
          }
          if (ev.type === "commitQueued" && rec.queuedAt === undefined) {
            rec.queuedAt = ev.timestampMs
          } else if (ev.type === "commitStarted" && rec.startedAt === undefined) {
            rec.startedAt = ev.timestampMs
          } else if (ev.type === "commitSucceeded") {
            rec.succeededAt = ev.timestampMs
            rec.receipt = ev.receipt ?? null
            rec.ok = true
          } else if (ev.type === "commitFailed") {
            rec.failedAt = ev.timestampMs
            rec.errorCode = ev.error?.code ?? "ERROR"
            rec.ok = false
          }
        }
      }

      for (const s of strokes) {
        harvestEvents()

        // If serial commit queue hit backpressure (8 unconfirmed strokes), wait cleanly for a slot
        let st = editor.getState().editor
        if (st.backpressurePaused || st.oversizedStaging) {
          backpressurePauseCount += 1
          const tWait0 = performance.now()
          while (st.backpressurePaused || st.oversizedStaging) {
            await new Promise((r) => setTimeout(r, 15))
            harvestEvents()
            st = editor.getState().editor
            if (st.status === "error") break
          }
          totalBacklogWaitMs += performance.now() - tWait0
        }

        editor.setTool(s.tool)
        editor.setRadiusMm(s.radiusMm)

        const cmdId = `ms30-${runTag}-s${String(s.index).padStart(3, "0")}`
        const idemKey = `idem-${cmdId}`

        const tDown = performance.now()
        const started = editor.beginStroke(s.pointsPixel[0])
        if (!started) {
          perStroke.push({
            index: s.index,
            commandId: cmdId,
            tool: s.tool,
            ok: false,
            conflict: false,
            previewLatencyMs: null,
            receiptLatencyMs: null,
            unconfirmedAtEnqueue: editor.getState().editor.unconfirmedCount,
            addedVoxels: 0,
            removedVoxels: 0,
          })
          continue
        }
        for (let p = 1; p < s.pointsPixel.length; p += 1) {
          editor.moveStroke(s.pointsPixel[p])
        }
        // Await next rAF paint to measure real pointer -> displayed local preview frame latency!
        await waitNextRaf()
        const previewLatencyMs =
          Math.round((performance.now() - tDown) * 100) / 100

        const tUp = performance.now()
        const enq = editor.endStroke({
          commandId: cmdId,
          idempotencyKey: idemKey,
        })
        const unconfirmedAtEnqueue =
          enq?.snapshot?.unconfirmedCount ??
          editor.getState().editor.unconfirmedCount

        let rec = recordedByCmd.get(cmdId)
        if (!rec) {
          rec = {}
          recordedByCmd.set(cmdId, rec)
        }
        rec.localQueuedAt = tUp
        perStroke.push({
          index: s.index,
          commandId: cmdId,
          tool: s.tool,
          ok: Boolean(enq?.accepted),
          conflict: false,
          previewLatencyMs,
          receiptLatencyMs: null,
          serverCommitExecMs: null,
          unconfirmedAtEnqueue,
          addedVoxels: 0,
          removedVoxels: 0,
        })

        // Periodic harvest while commits stream in
        harvestEvents()
      }

      // Wait for all queued durable commits to settle while harvesting events
      const drainDone = editor.waitForPendingCommits()
      let drained = false
      void drainDone.then(() => {
        drained = true
      })
      while (!drained) {
        harvestEvents()
        await new Promise((r) => setTimeout(r, 20))
      }
      await drainDone
      harvestEvents()

      const finalEditorState = editor.getState().editor
      const draftRecord = finalEditorState.draftId
        ? editor.getDraftRecord(finalEditorState.draftId)
        : null
      const receiptByCmd = new Map()
      for (const r of draftRecord?.receipts ?? []) {
        receiptByCmd.set(r.commandId, r)
      }

      for (const row of perStroke) {
        const rec = recordedByCmd.get(row.commandId)
        const receipt = rec?.receipt ?? receiptByCmd.get(row.commandId) ?? null
        if (rec?.queuedAt !== undefined && rec?.succeededAt !== undefined) {
          row.receiptLatencyMs =
            Math.round((rec.succeededAt - rec.queuedAt) * 100) / 100
        } else if (
          rec?.localQueuedAt !== undefined &&
          rec?.succeededAt !== undefined
        ) {
          row.receiptLatencyMs =
            Math.round((rec.succeededAt - rec.localQueuedAt) * 100) / 100
        }
        if (rec?.startedAt !== undefined && rec?.succeededAt !== undefined) {
          row.serverCommitExecMs =
            Math.round((rec.succeededAt - rec.startedAt) * 100) / 100
        }
        if (receipt) {
          row.ok = true
          row.addedVoxels = receipt.addedVoxels
          row.removedVoxels = receipt.removedVoxels
        } else if (rec?.errorCode === "REVISION_CONFLICT") {
          row.conflict = true
          row.ok = false
        }
      }

      return {
        strokes: perStroke,
        backpressurePauseCount,
        totalBacklogWaitMs: Math.round(totalBacklogWaitMs * 100) / 100,
        totalElapsedMs: Math.round((performance.now() - tBurstStart) * 100) / 100,
        finalDraftHeadRevision: finalEditorState.draftHead?.revision ?? null,
        finalDigestSha256:
          finalEditorState.lastReceipt?.segmentationLogicalDigestSha256 ?? null,
      }
    },
    {
      strokes: trajectory.strokes,
      runTag: `${tierLabel}-${conditionLabel}`,
    },
  )

  clearTimeout(midSampleTimer)
  const bgAfter = bgLoop ? bgLoop.getCompletedCount() : 0
  let completedBgJobs = []
  if (bgLoop) {
    completedBgJobs = await bgLoop.stopAndDrain()
  }

  // Independent Core server verification via public SDK draft.inspect
  const draftInspect = await project.drafts.inspect(draftId)
  assert(
    draftInspect.totals.editCount === trajectory.strokes.length,
    `Expected ${trajectory.strokes.length} durable edits in Core draft ${draftId}, got ${draftInspect.totals.editCount}`,
  )

  await page.evaluate(() => window.__MS_HOST_EMBED__.unmount())
  await ctx.close()

  console.log(
    `  [${tierLabel} · ${conditionLabel}] ${draftInspect.totals.editCount}/${trajectory.strokes.length} durable receipts verified (elapsed=${runResult.totalElapsedMs} ms, bpPauses=${runResult.backpressurePauseCount}, bgDone=${Math.max(0, bgAfter - bgBefore)})`,
  )

  return {
    ...runResult,
    verifiedDraftEditCount: draftInspect.totals.editCount,
    backgroundJobsCompletedDuringStrokes: Math.max(0, bgAfter - bgBefore),
    completedBgJobs,
  }
}

async function runStudySwitch20Rounds({
  browser,
  hostOrigin,
  workspaceDir,
  baseUrl,
  cliToken,
  basicConfig,
  standardConfig,
  standardManifest,
  switchRounds,
}) {
  console.log(
    `[ms30] Study A (300x5) <-> Study B (600x20) Switching Leak Check: 1 warmup + ${switchRounds} measured rounds...`,
  )
  const ctx = await browser.newContext({
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  })
  const page = await ctx.newPage()
  await page.goto(buildMprUrl(hostOrigin, basicConfig), {
    waitUntil: "domcontentloaded",
  })
  await waitForMprReady(page)

  // 1 warm-up cycle (A -> B -> A -> B) so Cornerstone/WebGL shader pipelines stabilize
  await page.evaluate(async (cfg) => {
    await window.__MS_HOST_MPR__.switchStudyCore({
      ...cfg,
      studySessionId: "ms30-switch-warmup-b",
      hydrateMpr: true,
      waitForMpr: true,
    })
  }, standardConfig)
  await waitForMprReady(page)
  await applyTierVisibility(page, standardManifest)

  const rounds = []
  for (let r = 1; r <= switchRounds; r += 1) {
    // Switch to Study A (Basic 300x5)
    await page.evaluate(
      async ({ cfg, idx }) => {
        await window.__MS_HOST_MPR__.switchStudyCore({
          ...cfg,
          studySessionId: `ms30-switch-r${idx}-a`,
          hydrateMpr: true,
          waitForMpr: true,
        })
      },
      { cfg: basicConfig, idx: r },
    )
    await waitForMprReady(page)

    // Switch back to Study B (Standard 600x20, 10 visible) -> identical steady-state cache condition!
    await page.evaluate(
      async ({ cfg, idx }) => {
        await window.__MS_HOST_MPR__.switchStudyCore({
          ...cfg,
          studySessionId: `ms30-switch-r${idx}-b`,
          hydrateMpr: true,
          waitForMpr: true,
        })
      },
      { cfg: standardConfig, idx: r },
    )
    await waitForMprReady(page)
    await applyTierVisibility(page, standardManifest)

    // Allow microtasks / V8 sweep to settle (explicitly trigger gc if --expose-gc enabled)
    await page.evaluate(async () => {
      if (typeof globalThis.gc === "function") {
        globalThis.gc()
      }
      await new Promise((res) => setTimeout(res, 150))
    })

    const sample = await captureFullResourceSample({
      label: `switch-round-${r}`,
      page,
      workspaceDir,
      baseUrl,
      cliToken,
      backgroundMmapVolumeBytes: standardManifest.rawVolumeByteLength,
    })
    assert(
      sample.viewer?.cachedVolumeCount === 1 &&
        sample.viewer?.cornerstoneCachedVolumeCount === 1,
      `Expected cachedVolumeCount===1 on switch round ${r}, got ${JSON.stringify(sample.viewer)}`,
    )
    rounds.push({
      roundIndex: r,
      viewer: sample.viewer,
      os: sample.os,
      coreDerivedCacheBytes: sample.coreDerivedCacheBytes,
    })

    if (r === 1 || r % 5 === 0 || r === switchRounds) {
      console.log(
        `  [switch ${r}/${switchRounds}] viewerCpu=${roundNum(sample.viewer.cpuTotalBytes / 1024 ** 2, 1)} MiB, jsHeap=${roundNum((sample.viewer.jsHeapUsedBytes ?? 0) / 1024 ** 2, 1)} MiB, chromeWS=${roundNum((sample.os.chromiumTreeWorkingSetBytes ?? 0) / 1024 ** 2, 1)} MiB`,
      )
    }
  }

  // Final unmount verification: confirm zero retained volumes, buffers, textures, or listeners
  const afterUnmount = await page.evaluate(() => {
    window.__MS_HOST_MPR__.unmount()
    const st = window.__MS_HOST_MPR__.getState()
    return st
      ? {
          disposed: st.disposed,
          cachedVolumeCount: st.telemetry.cachedVolumeCount,
          cornerstoneCachedVolumeCount: st.telemetry.cornerstoneCachedVolumeCount,
          imageCacheBytes: st.telemetry.imageCacheBytes,
          extraArrayBytes: st.telemetry.extraArrayBytes,
          gpuTextureBytes: st.telemetry.gpuTextureBytes,
          activeListenerCount: st.telemetry.activeListenerCount,
        }
      : { disposed: true, cachedVolumeCount: 0, cornerstoneCachedVolumeCount: 0, imageCacheBytes: 0, extraArrayBytes: 0, gpuTextureBytes: 0, activeListenerCount: 0 }
  })
  const finalUnmountZeroVerified =
    afterUnmount.disposed === true &&
    afterUnmount.cachedVolumeCount === 0 &&
    afterUnmount.cornerstoneCachedVolumeCount === 0 &&
    afterUnmount.imageCacheBytes === 0 &&
    afterUnmount.extraArrayBytes === 0 &&
    afterUnmount.gpuTextureBytes === 0 &&
    afterUnmount.activeListenerCount === 0
  assert(
    finalUnmountZeroVerified,
    `Unmount failed to zero resources: ${JSON.stringify(afterUnmount)}`,
  )

  await ctx.close()

  return {
    studyALabel: "basic-300x5",
    studyBLabel: "standard-600x20",
    warmupCycles: 1,
    finalUnmountZeroVerified,
    finalUnmountTelemetry: afterUnmount,
    rounds,
  }
}

async function runCancelProbe({ project, segmentationRef, segmentId, workspaceDir }) {
  console.log("[ms30] Running background spatial.reconstruct cancellation latency probe...")
  const handle = await project.spatial.reconstruct({
    segmentation: segmentationRef,
    segmentId,
    meshRole: "formal",
    smoothingIterations: 40,
    smoothingPassBand: 0.1,
    decimationTargetReduction: 0,
    includeVtp: true,
    includeBrowserBinary: true,
    name: "MS-30 Cancel Latency Probe",
    idempotencyKey: `ms30-cancel-probe-${Date.now()}`,
  })

  // Wait until job enters running state
  for (let i = 0; i < 60; i += 1) {
    const j = await handle.getJob()
    if (j.status === "running" || j.status === "validating" || j.status === "succeeded") {
      break
    }
    await new Promise((r) => setTimeout(r, 40))
  }

  const tCancel = performance.now()
  await handle.cancel()
  let finalJob = await handle.getJob()
  for (let i = 0; i < 100; i += 1) {
    if (
      finalJob.status === "cancelled" ||
      finalJob.status === "succeeded" ||
      finalJob.status === "failed"
    ) {
      break
    }
    await new Promise((r) => setTimeout(r, 30))
    finalJob = await handle.getJob()
  }
  const cancelToConfirmedMs = roundNum(performance.now() - tCancel, 2)
  const staleStagingDirs = existsSync(join(workspaceDir, "staging"))
    ? readdirSync(join(workspaceDir, "staging")).length
    : 0
  console.log(
    `  [cancel-probe] finalStatus=${finalJob.status}, cancelToConfirmedMs=${cancelToConfirmedMs} ms, staleStagingDirs=${staleStagingDirs}`,
  )
  return {
    jobId: handle.jobId,
    finalStatus: finalJob.status,
    cancelToConfirmedMs,
    staleStagingCount: staleStagingDirs,
  }
}

async function runObservationMode({
  browser,
  hostOrigin,
  scratchRoot,
  basicConfig,
  standardConfig,
  standardManifest,
  standardMeshRef,
}) {
  const obsDir = join(scratchRoot, "observe")
  mkdirSync(obsDir, { recursive: true })
  console.log("[ms30-observe] Running separate visual observation recipe (isolated from timing)...")

  const ctx = await browser.newContext({
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  })
  const page = await ctx.newPage()

  // Shot 1: Basic Tier (300x5) 3-plane MPR
  await page.goto(buildMprUrl(hostOrigin, basicConfig), { waitUntil: "domcontentloaded" })
  await waitForMprReady(page)
  await page.screenshot({ path: join(obsDir, "01-basic-300x5-mpr.png"), fullPage: true })

  // Shot 2: Standard Tier (600x20, 10 visible) + 3D VTK Flying Edges Surface
  await page.evaluate(async (cfg) => {
    await window.__MS_HOST_MPR__.switchStudyCore({
      ...cfg,
      studySessionId: "ms30-observe-standard",
      hydrateMpr: true,
      waitForMpr: true,
    })
  }, standardConfig)
  await waitForMprReady(page)
  await applyTierVisibility(page, standardManifest)
  await page.evaluate(
    async ({ meshRef, cfg }) =>
      window.__MS_HOST_MPR__.loadSurfaceMeshFromCore(meshRef, {
        baseUrl: cfg.baseUrl,
        workspaceId: cfg.workspaceId,
        projectId: cfg.projectId,
        sessionToken: cfg.sessionToken,
      }),
    { meshRef: standardMeshRef, cfg: standardConfig },
  )
  await page.evaluate(() => {
    window.__MS_HOST_MPR__.setSurfaceCameraOrbit(0.4, 0.35, 1.1)
  })
  await page.screenshot({ path: join(obsDir, "02-standard-600x20-mpr-3d.png"), fullPage: true })

  // Shot 3: Embed Editor 64x64 stroke overlay on Standard Tier
  await page.goto(`${hostOrigin}/?mode=embed&lazy=true`, { waitUntil: "networkidle" })
  await page.evaluate(() => window.__MS_HOST_EMBED__.whenReady())
  await page.evaluate(() => window.__MS_HOST_EMBED__.loadToolsOnDemand())
  await page.evaluate(
    async (cfg) => {
      await window.__MS_HOST_EMBED__.openCore({
        ...cfg,
        segmentId: "seg-02-tumor-1",
        sliceIndex: 300,
        studySessionId: "ms30-observe-embed",
      })
      window.__MS_HOST_EMBED__.performStroke([
        [208, 212],
        [226, 228],
        [244, 240],
      ])
      await window.__MS_HOST_EMBED__.waitForPendingCommits()
    },
    standardConfig,
  )
  await page.screenshot({ path: join(obsDir, "03-standard-64x64-embed-stroke.png"), fullPage: true })
  await ctx.close()
  console.log("[ms30-observe] Observation screenshots saved cleanly under .scratch/ms-30/observe/")
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (!existsSync(join(HOST_DIST_DIR, "index.html"))) {
    throw new Error("Built host-example dist not found. Run `pnpm build` first.")
  }

  const chromiumExe = findChromiumExecutable()
  const pythonExe = resolveEnginePython()
  const scratchRoot = resolve(REPO_ROOT, ".scratch", "ms-30")
  const datasetDir = join(scratchRoot, "datasets")
  const workspaceDir = join(scratchRoot, "workspace")
  mkdirSync(datasetDir, { recursive: true })
  rmSync(workspaceDir, { recursive: true, force: true })
  mkdirSync(workspaceDir, { recursive: true })

  console.log(`[ms30] Mode=${opts.mode}, smoke=${opts.smoke}, runs=${opts.runs}, scroll=${opts.scrollRounds}x${opts.scrollSeconds}s, strokes=${opts.strokes}, switchRounds=${opts.switchRounds}`)

  // 1. Collect sanitized environment metadata (T4)
  const [gitInfo, pyVersions, hwInfo] = await Promise.all([
    queryGitInfo(),
    queryPythonVersions(pythonExe),
    querySanitizedHardwareInfo(),
  ])

  // 2. Generate or reuse deterministic synthetic-supplement datasets (300x5 & 600x20)
  console.log("[ms30] Preparing deterministic synthetic-supplement datasets (300x5 & 600x20)...")
  const { stdout: genStdout } = await execFileAsync(
    pythonExe,
    [DATASET_GEN_PY, "--out-dir", datasetDir],
    { cwd: ENGINE_DIR, maxBuffer: 16 * 1024 * 1024 },
  )
  const genManifests = JSON.parse(genStdout)
  const basicManifest = genManifests.tiers["basic-300x5"]
  const standardManifest = genManifests.tiers["standard-600x20"]

  let staticServer = null
  let coreService = null
  let browser = null

  try {
    staticServer = await startStaticHostServer(HOST_DIST_DIR, opts.hostPort)
    const hostOrigin = staticServer.origin

    const writerPermissions = [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.WORKSPACE_WRITE,
      SERVICE_PERMISSIONS.PROJECT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_WRITE,
      SERVICE_PERMISSIONS.ASSET_READ,
      SERVICE_PERMISSIONS.EVENTS_READ,
    ]

    const tServiceStart = performance.now()
    coreService = await ensureWorkspaceService({
      workspaceDir,
      workspaceId: WORKSPACE_ID,
      hostName: "ms30-perf-core",
      mode: "standalone",
      port: opts.corePort,
      persistentWorker: true,
      allowedImportRoots: [datasetDir],
      initialCredentials: [
        {
          principal: {
            actorId: "ms30-bench-admin",
            principalKind: "cli",
            allowedWorkspaces: [WORKSPACE_ID],
            allowedProjects: ["*"],
            permissions: [
              ...writerPermissions,
              SERVICE_PERMISSIONS.PROJECT_WRITE,
              SERVICE_PERMISSIONS.HOSTS_MANAGE,
            ],
          },
        },
        {
          principal: {
            actorId: "ms30-browser-host",
            principalKind: "browser",
            origin: hostOrigin,
            allowedWorkspaces: [WORKSPACE_ID],
            allowedProjects: [PROJECT_BASIC, PROJECT_STANDARD],
            permissions: writerPermissions,
          },
        },
      ],
    })
    const serviceBootMs = roundNum(performance.now() - tServiceStart, 2)
    assert(coreService.role === "owner", "Expected fresh owned Core service")
    const cliToken = coreService.issuedCredentials[0].token
    const browserToken = coreService.issuedCredentials[1].token

    const adminClient = createClient({
      baseUrl: coreService.baseUrl,
      token: cliToken,
      workspaceId: WORKSPACE_ID,
    })

    // Create projects & import Basic (300x5) and Standard (600x20) via real public Core NIfTI operations
    await adminClient.projects.create({
      projectId: PROJECT_BASIC,
      name: "MS-30 Basic Tier 300x5",
      idempotencyKey: "ms30-proj-basic",
    })
    await adminClient.projects.create({
      projectId: PROJECT_STANDARD,
      name: "MS-30 Standard Tier 600x20",
      idempotencyKey: "ms30-proj-standard",
    })

    const basicProject = adminClient.projects.open(PROJECT_BASIC, {
      workspaceId: WORKSPACE_ID,
    })
    const standardProject = adminClient.projects.open(PROJECT_STANDARD, {
      workspaceId: WORKSPACE_ID,
    })

    console.log("[ms30] Importing Basic Tier (512x512x300, 5 segments) via public nifti.importVolume/importMask...")
    const tImpBasic0 = performance.now()
    const basicVol = await basicProject.nifti.importVolume({
      source: { kind: "path", path: join(datasetDir, "basic-300x5", "ct.nii") },
      name: "Synthetic Basic CT 512x512x300",
      intensityUnit: "HU",
      idempotencyKey: "ms30-import-basic-vol",
    })
    const basicSeg = await basicProject.nifti.importMask({
      referenceVolume: basicVol.volume,
      source: { kind: "directory", path: join(datasetDir, "basic-300x5") },
      segments: basicManifest.segments.map((s) => ({
        segmentId: s.segmentId,
        segmentNumber: s.segmentNumber,
        label: s.label,
        fileName: s.fileName,
        labelValue: s.labelValue,
      })),
      name: "Synthetic Basic SEG 5 Objects",
      idempotencyKey: "ms30-import-basic-seg",
    })
    const basicImportMs = roundNum(performance.now() - tImpBasic0, 2)
    console.log(
      `  [basic-300x5] Imported in ${basicImportMs} ms: vol=${basicVol.volume.id}@${basicVol.volume.revision}, seg=${basicSeg.segmentation.id}@${basicSeg.segmentation.revision}`,
    )

    console.log("[ms30] Importing Standard Tier (512x512x600, 20 segments) via public nifti.importVolume/importMask...")
    const tImpStd0 = performance.now()
    const standardVol = await standardProject.nifti.importVolume({
      source: { kind: "path", path: join(datasetDir, "standard-600x20", "ct.nii") },
      name: "Synthetic Standard CT 512x512x600",
      intensityUnit: "HU",
      idempotencyKey: "ms30-import-std-vol",
      timeoutMs: 240_000,
    })
    const standardSeg = await standardProject.nifti.importMask({
      referenceVolume: standardVol.volume,
      source: { kind: "directory", path: join(datasetDir, "standard-600x20") },
      segments: standardManifest.segments.map((s) => ({
        segmentId: s.segmentId,
        segmentNumber: s.segmentNumber,
        label: s.label,
        fileName: s.fileName,
        labelValue: s.labelValue,
      })),
      name: "Synthetic Standard SEG 20 Objects",
      idempotencyKey: "ms30-import-std-seg",
      timeoutMs: 240_000,
    })
    const standardImportMs = roundNum(performance.now() - tImpStd0, 2)
    console.log(
      `  [standard-600x20] Imported in ${standardImportMs} ms: vol=${standardVol.volume.id}@${standardVol.volume.revision}, seg=${standardSeg.segmentation.id}@${standardSeg.segmentation.revision}`,
    )

    // Baseline formal VTK Flying Edges reconstructions (also supplies real 3D meshes for Surface3DViewport)
    console.log("[ms30] Running baseline formal spatial.reconstruct for Basic & Standard...")
    const tRecB0 = performance.now()
    const basicMeshJob = await basicProject.spatial.reconstruct({
      segmentation: basicSeg.segmentation,
      segmentId: basicManifest.reconstructSegmentId,
      meshRole: "formal",
      smoothingIterations: 0,
      includeVtp: true,
      includeBrowserBinary: true,
      name: "Basic Liver Baseline Mesh",
      idempotencyKey: "ms30-baseline-mesh-basic",
    })
    const basicMeshRes = await basicMeshJob.waitForResult({ timeoutMs: 180_000 })
    const basicMeshDurationMs = roundNum(performance.now() - tRecB0, 2)
    const healthAfterBasicMesh = await fetchCoreHealth(coreService.baseUrl, cliToken)

    const tRecS0 = performance.now()
    const stdMeshJob = await standardProject.spatial.reconstruct({
      segmentation: standardSeg.segmentation,
      segmentId: standardManifest.reconstructSegmentId,
      meshRole: "formal",
      smoothingIterations: 0,
      includeVtp: true,
      includeBrowserBinary: true,
      name: "Standard Liver Baseline Mesh",
      idempotencyKey: "ms30-baseline-mesh-standard",
    })
    const stdMeshRes = await stdMeshJob.waitForResult({ timeoutMs: 180_000 })
    const stdMeshDurationMs = roundNum(performance.now() - tRecS0, 2)
    const healthAfterStdMesh = await fetchCoreHealth(coreService.baseUrl, cliToken)

    console.log(
      `  [baseline-reconstruct] Basic=${basicMeshDurationMs} ms (${basicMeshRes.triangleCount} tris), Standard=${stdMeshDurationMs} ms (${stdMeshRes.triangleCount} tris)`,
    )

    const basicCoreConfig = {
      baseUrl: coreService.baseUrl,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_BASIC,
      sessionToken: browserToken,
      volumeRef: basicVol.volume,
      segmentationRef: basicSeg.segmentation,
      landmarkVoxel: [224, 232, basicManifest.centralSliceZ],
    }
    const standardCoreConfig = {
      baseUrl: coreService.baseUrl,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_STANDARD,
      sessionToken: browserToken,
      volumeRef: standardVol.volume,
      segmentationRef: standardSeg.segmentation,
      landmarkVoxel: [224, 232, standardManifest.centralSliceZ],
    }

    // Launch Real Headless Chromium with WebGL2 enabled & --expose-gc for clean leak tracking
    browser = await chromium.launch({
      executablePath: chromiumExe,
      headless: true,
      args: [
        "--use-gl=angle",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--no-sandbox",
        "--js-flags=--expose-gc",
      ],
    })
    const browserVersion = browser.version()

    if (opts.mode === "observe") {
      await runObservationMode({
        browser,
        hostOrigin,
        scratchRoot,
        basicConfig: basicCoreConfig,
        standardConfig: standardCoreConfig,
        standardManifest,
        standardMeshRef: stdMeshRes.mesh,
      })
      return
    }

    const resourceSamples = []
    const strokeTrajectory = generateStrokeTrajectory64x64({
      originX: 200,
      originY: 200,
      regionSize: 64,
      count: opts.strokes,
      seed: 20261216,
      radiusMm: 2.5,
    })

    // PHASE 1: Cold & Warm Startup (Basic & Standard)
    const basicStartup = await runStartupBench({
      browser,
      hostOrigin,
      workspaceDir,
      tierLabel: "basic-300x5",
      manifest: basicManifest,
      coreConfig: basicCoreConfig,
      runs: opts.runs,
    })
    const standardStartup = await runStartupBench({
      browser,
      hostOrigin,
      workspaceDir,
      tierLabel: "standard-600x20",
      manifest: standardManifest,
      coreConfig: standardCoreConfig,
      runs: opts.runs,
    })

    const driverLimits =
      standardStartup.driverLimits ?? basicStartup.driverLimits ?? null

    // PHASE 2: 3 x 30s Scroll & Rotation (Basic Idle, Standard Idle, Standard Concurrent Reconstruct)
    const basicScrollIdle = await runScrollRotateCondition({
      browser,
      hostOrigin,
      workspaceDir,
      baseUrl: coreService.baseUrl,
      cliToken,
      project: basicProject,
      tierLabel: "basic-300x5",
      conditionLabel: "idle",
      manifest: basicManifest,
      coreConfig: basicCoreConfig,
      meshRef: basicMeshRes.mesh,
      scrollRounds: opts.scrollRounds,
      scrollSeconds: opts.scrollSeconds,
      concurrentReconstruct: false,
      resourceSamples,
    })

    const standardScrollIdle = await runScrollRotateCondition({
      browser,
      hostOrigin,
      workspaceDir,
      baseUrl: coreService.baseUrl,
      cliToken,
      project: standardProject,
      tierLabel: "standard-600x20",
      conditionLabel: "idle",
      manifest: standardManifest,
      coreConfig: standardCoreConfig,
      meshRef: stdMeshRes.mesh,
      scrollRounds: opts.scrollRounds,
      scrollSeconds: opts.scrollSeconds,
      concurrentReconstruct: false,
      resourceSamples,
    })

    const standardScrollConcurrent = await runScrollRotateCondition({
      browser,
      hostOrigin,
      workspaceDir,
      baseUrl: coreService.baseUrl,
      cliToken,
      project: standardProject,
      tierLabel: "standard-600x20",
      conditionLabel: "concurrent-reconstruct",
      manifest: standardManifest,
      coreConfig: standardCoreConfig,
      meshRef: stdMeshRes.mesh,
      scrollRounds: opts.scrollRounds,
      scrollSeconds: opts.scrollSeconds,
      concurrentReconstruct: true,
      resourceSamples,
    })

    // PHASE 3: 64x64 Single-Slice Continuous 100 Strokes (Basic Idle, Standard Idle, Standard Concurrent Reconstruct)
    const basicStrokesIdle = await runStrokeBurstCondition({
      browser,
      hostOrigin,
      workspaceDir,
      baseUrl: coreService.baseUrl,
      cliToken,
      project: basicProject,
      tierLabel: "basic-300x5",
      conditionLabel: "idle",
      manifest: basicManifest,
      coreConfig: basicCoreConfig,
      trajectory: strokeTrajectory,
      concurrentReconstruct: false,
      resourceSamples,
    })

    const standardStrokesIdle = await runStrokeBurstCondition({
      browser,
      hostOrigin,
      workspaceDir,
      baseUrl: coreService.baseUrl,
      cliToken,
      project: standardProject,
      tierLabel: "standard-600x20",
      conditionLabel: "idle",
      manifest: standardManifest,
      coreConfig: standardCoreConfig,
      trajectory: strokeTrajectory,
      concurrentReconstruct: false,
      resourceSamples,
    })

    const standardStrokesConcurrent = await runStrokeBurstCondition({
      browser,
      hostOrigin,
      workspaceDir,
      baseUrl: coreService.baseUrl,
      cliToken,
      project: standardProject,
      tierLabel: "standard-600x20",
      conditionLabel: "concurrent-reconstruct",
      manifest: standardManifest,
      coreConfig: standardCoreConfig,
      trajectory: strokeTrajectory,
      concurrentReconstruct: true,
      resourceSamples,
    })

    // Background reconstruct cancel latency probe
    const cancelProbe = await runCancelProbe({
      project: standardProject,
      segmentationRef: standardSeg.segmentation,
      segmentId: standardManifest.reconstructSegmentId,
      workspaceDir,
    })

    // PHASE 4: 20-Round Study A <-> Study B Switching Leak Check
    const studySwitch20 = await runStudySwitch20Rounds({
      browser,
      hostOrigin,
      workspaceDir,
      baseUrl: coreService.baseUrl,
      cliToken,
      basicConfig: basicCoreConfig,
      standardConfig: standardCoreConfig,
      standardManifest,
      switchRounds: opts.switchRounds,
    })

    const finalHealth = await fetchCoreHealth(coreService.baseUrl, cliToken)

    // Assemble complete raw trace (100% sanitized, zero local paths or tokens)
    const rawTrace = {
      schemaVersion: MS30_SCHEMA_VERSION,
      ticket: "MS-30",
      taskId: "PERF-02",
      recordingActive: false,
      capturedAt: new Date().toISOString(),
      benchmarkConfig: {
        smoke: opts.smoke,
        startupRunsPerCacheState: opts.runs,
        scrollRotateRounds: opts.scrollRounds,
        scrollRotateSecondsPerRound: opts.scrollSeconds,
        strokesPerCondition: opts.strokes,
        studySwitchRounds: opts.switchRounds,
      },
      environment: {
        ...hwInfo,
        nodeVersion: process.version,
        chromiumVersion: browserVersion,
        ...pyVersions,
        git: gitInfo,
        viewport: {
          width: VIEWPORT_WIDTH,
          height: VIEWPORT_HEIGHT,
          deviceScaleFactor: DEVICE_SCALE_FACTOR,
        },
        webgl2: driverLimits
          ? {
              ...driverLimits,
              textureFormatLabel: driverLimits.extTextureNorm16
                ? "R16_NORM (16-bit normalized)"
                : "R32F (32-bit float fallback, EXT_texture_norm16 unavailable)",
            }
          : null,
        schedulerPolicy: {
          totalLogicalCores: finalHealth.scheduler?.totalLogicalCores ?? hwInfo.logicalCores,
          reservedInteractiveCores: finalHealth.scheduler?.reservedInteractiveCores ?? 2,
          maxNativeThreads: finalHealth.scheduler?.maxNativeThreads ?? null,
          maxBackgroundConcurrency: finalHealth.scheduler?.maxBackgroundConcurrency ?? 1,
          interactivePoolLazyModulesLoaded:
            finalHealth.scheduler?.interactivePoolLazyModulesLoaded ?? [],
        },
        serviceBootMs,
      },
      datasets: {
        basic: {
          tier: basicManifest.tier,
          syntheticData: basicManifest.syntheticData,
          dataOrigin: basicManifest.dataOrigin,
          seed: basicManifest.seed,
          dimensionsXYZ: basicManifest.dimensionsXYZ,
          dtype: basicManifest.dtype,
          spacingMm: basicManifest.spacingMm,
          rawVolumeByteLength: basicManifest.rawVolumeByteLength,
          segmentCount: basicManifest.segmentCount,
          visibleSegmentCount: basicManifest.visibleSegmentCount,
          activeEditSegmentId: basicManifest.activeEditSegmentId,
          reconstructSegmentId: basicManifest.reconstructSegmentId,
          overlapVoxelCount: basicManifest.overlapVoxelCount,
          unionForegroundVoxelCount: basicManifest.unionForegroundVoxelCount,
          overlapRatio: basicManifest.overlapRatio,
          files: basicManifest.files,
          importDurationMs: basicImportMs,
          baselineMesh: {
            vertexCount: basicMeshRes.vertexCount,
            triangleCount: basicMeshRes.triangleCount,
            surfaceGpuBytes: basicScrollIdle.surfaceMeshTelemetry.gpuBytes,
          },
        },
        standard: {
          tier: standardManifest.tier,
          syntheticData: standardManifest.syntheticData,
          dataOrigin: standardManifest.dataOrigin,
          seed: standardManifest.seed,
          dimensionsXYZ: standardManifest.dimensionsXYZ,
          dtype: standardManifest.dtype,
          spacingMm: standardManifest.spacingMm,
          rawVolumeByteLength: standardManifest.rawVolumeByteLength,
          segmentCount: standardManifest.segmentCount,
          visibleSegmentCount: standardManifest.visibleSegmentCount,
          activeEditSegmentId: standardManifest.activeEditSegmentId,
          reconstructSegmentId: standardManifest.reconstructSegmentId,
          overlapVoxelCount: standardManifest.overlapVoxelCount,
          unionForegroundVoxelCount: standardManifest.unionForegroundVoxelCount,
          overlapRatio: standardManifest.overlapRatio,
          files: standardManifest.files,
          importDurationMs: standardImportMs,
          baselineMesh: {
            vertexCount: stdMeshRes.vertexCount,
            triangleCount: stdMeshRes.triangleCount,
            surfaceGpuBytes: standardScrollIdle.surfaceMeshTelemetry.gpuBytes,
          },
        },
      },
      trajectories: {
        stroke64x64: {
          originX: strokeTrajectory.originX,
          originY: strokeTrajectory.originY,
          regionSize: strokeTrajectory.regionSize,
          count: strokeTrajectory.count,
          seed: strokeTrajectory.seed,
          radiusMm: strokeTrajectory.radiusMm,
          canonicalDigestSha256: strokeTrajectory.canonicalDigestSha256,
        },
        scrollRotate30s: {
          description:
            "Continuous rAF 3-plane linked MPR slice sweep (axial/coronal/sagittal) + periodic W/L & zoom + continuous WebGL2 3D VTK Flying Edges surface orbit rotation + periodic live Core HTTP axial slice fetch probes.",
          roundsPerCondition: opts.scrollRounds,
          secondsPerRound: opts.scrollSeconds,
        },
      },
      basic: {
        startupCold: basicStartup.startupCold,
        startupWarm: basicStartup.startupWarm,
        scrollRotateIdle: { rounds: basicScrollIdle.rounds },
        strokesIdle: {
          strokes: basicStrokesIdle.strokes,
          backpressurePauseCount: basicStrokesIdle.backpressurePauseCount,
          totalBacklogWaitMs: basicStrokesIdle.totalBacklogWaitMs,
          totalElapsedMs: basicStrokesIdle.totalElapsedMs,
          verifiedDraftEditCount: basicStrokesIdle.verifiedDraftEditCount,
          finalDraftHeadRevision: basicStrokesIdle.finalDraftHeadRevision,
          finalDigestSha256: basicStrokesIdle.finalDigestSha256,
          backgroundJobsCompletedDuringStrokes: 0,
        },
      },
      standard: {
        startupCold: standardStartup.startupCold,
        startupWarm: standardStartup.startupWarm,
        scrollRotateIdle: { rounds: standardScrollIdle.rounds },
        scrollRotateConcurrentReconstruct: {
          rounds: standardScrollConcurrent.rounds,
        },
        strokesIdle: {
          strokes: standardStrokesIdle.strokes,
          backpressurePauseCount: standardStrokesIdle.backpressurePauseCount,
          totalBacklogWaitMs: standardStrokesIdle.totalBacklogWaitMs,
          totalElapsedMs: standardStrokesIdle.totalElapsedMs,
          verifiedDraftEditCount: standardStrokesIdle.verifiedDraftEditCount,
          finalDraftHeadRevision: standardStrokesIdle.finalDraftHeadRevision,
          finalDigestSha256: standardStrokesIdle.finalDigestSha256,
          backgroundJobsCompletedDuringStrokes: 0,
        },
        strokesConcurrentReconstruct: {
          strokes: standardStrokesConcurrent.strokes,
          backpressurePauseCount:
            standardStrokesConcurrent.backpressurePauseCount,
          totalBacklogWaitMs: standardStrokesConcurrent.totalBacklogWaitMs,
          totalElapsedMs: standardStrokesConcurrent.totalElapsedMs,
          verifiedDraftEditCount:
            standardStrokesConcurrent.verifiedDraftEditCount,
          finalDraftHeadRevision:
            standardStrokesConcurrent.finalDraftHeadRevision,
          finalDigestSha256: standardStrokesConcurrent.finalDigestSha256,
          backgroundJobsCompletedDuringStrokes:
            standardStrokesConcurrent.backgroundJobsCompletedDuringStrokes,
        },
      },
      reconstructJobs: {
        basicBaseline: [
          {
            jobId: basicMeshRes.jobId,
            status: "succeeded",
            durationMs: basicMeshDurationMs,
            vertexCount: basicMeshRes.vertexCount,
            triangleCount: basicMeshRes.triangleCount,
            sourceMaskVoxelCount: basicMeshRes.output.sourceMaskVoxelCount,
            interactiveWorkerPid:
              healthAfterBasicMesh.scheduler?.interactiveWorkerPid ?? null,
            backgroundWorkerPid:
              healthAfterBasicMesh.scheduler?.backgroundWorkerPid ?? null,
          },
        ],
        standardBaseline: [
          {
            jobId: stdMeshRes.jobId,
            status: "succeeded",
            durationMs: stdMeshDurationMs,
            vertexCount: stdMeshRes.vertexCount,
            triangleCount: stdMeshRes.triangleCount,
            sourceMaskVoxelCount: stdMeshRes.output.sourceMaskVoxelCount,
            interactiveWorkerPid:
              healthAfterStdMesh.scheduler?.interactiveWorkerPid ?? null,
            backgroundWorkerPid:
              healthAfterStdMesh.scheduler?.backgroundWorkerPid ?? null,
          },
        ],
        standardConcurrent: [
          ...standardScrollConcurrent.completedBgJobs,
          ...standardStrokesConcurrent.completedBgJobs,
        ],
        cancelProbe,
      },
      resourceSamples,
      studySwitch20Rounds: studySwitch20,
    }

    const summary = aggregateRawTrace(rawTrace)
    const verify = verifySummaryMatchesRawTrace(rawTrace, summary)
    assert(verify.matches, "Summary recomputation mismatch!")

    // Zero path / username / secret leak enforcement
    let username = ""
    try {
      username = userInfo().username ?? ""
    } catch {
      username = ""
    }
    const extraTerms = username.length >= 4 ? [username] : []
    const traceScan = scanForLocalPathsOrSecrets(rawTrace, extraTerms)
    assert(
      traceScan.clean,
      `Local path/secret leak in rawTrace: ${JSON.stringify(traceScan.findings)}`,
    )
    const summaryScan = scanForLocalPathsOrSecrets(summary, extraTerms)
    assert(
      summaryScan.clean,
      `Local path/secret leak in summary: ${JSON.stringify(summaryScan.findings)}`,
    )

    const scratchTracePath = join(scratchRoot, "ms30-perf-trace.json")
    const scratchSummaryPath = join(scratchRoot, "ms30-perf-summary.json")
    writeFileSync(scratchTracePath, `${JSON.stringify(rawTrace, null, 2)}\n`, "utf8")
    writeFileSync(scratchSummaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8")

    if (opts.commitOut && !opts.smoke) {
      const resultsDir = resolve(REPO_ROOT, "benchmarks", "results")
      mkdirSync(resultsDir, { recursive: true })
      const committedTracePath = join(resultsDir, "ms30-perf-trace.json")
      const committedSummaryPath = join(resultsDir, "ms30-perf-summary.json")
      // Compact trace JSON (no pretty indent) so full raw frame/stroke trajectory stays compact (~200-350 KiB)
      writeFileSync(committedTracePath, `${JSON.stringify(rawTrace)}\n`, "utf8")
      writeFileSync(
        committedSummaryPath,
        `${JSON.stringify(summary, null, 2)}\n`,
        "utf8",
      )
      const traceSizeKiB = roundNum(statSync(committedTracePath).size / 1024, 1)
      const summarySizeKiB = roundNum(statSync(committedSummaryPath).size / 1024, 1)
      console.log(
        `[ms30] Committed artifacts written: ms30-perf-trace.json (${traceSizeKiB} KiB), ms30-perf-summary.json (${summarySizeKiB} KiB)`,
      )
    }

    console.log("[ms30] BENCHMARK COMPLETE — Summary Snapshot:")
    console.log(
      JSON.stringify(
        {
          basicColdFirstFrameP95Ms: summary.basic.startupCold.firstFrameMs.p95,
          basicColdMprReadyP95Ms: summary.basic.startupCold.mprReadyMs.p95,
          basicWarmFirstFrameP95Ms: summary.basic.startupWarm.firstFrameMs.p95,
          standardColdFirstFrameP95Ms: summary.standard.startupCold.firstFrameMs.p95,
          standardColdMprReadyP95Ms: summary.standard.startupCold.mprReadyMs.p95,
          standardWarmFirstFrameP95Ms: summary.standard.startupWarm.firstFrameMs.p95,
          basicScrollIdleFrameP95Ms:
            summary.basic.scrollRotateIdle.combinedFrameTimeMs.p95,
          standardScrollIdleFrameP95Ms:
            summary.standard.scrollRotateIdle.combinedFrameTimeMs.p95,
          standardScrollConcurrentFrameP95Ms:
            summary.standard.scrollRotateConcurrentReconstruct.combinedFrameTimeMs.p95,
          basicStrokePreviewP95Ms: summary.basic.strokesIdle.previewLatencyMs.p95,
          basicStrokeReceiptP95Ms: summary.basic.strokesIdle.receiptLatencyMs.p95,
          standardStrokePreviewIdleP95Ms:
            summary.standard.strokesIdle.previewLatencyMs.p95,
          standardStrokeReceiptIdleP95Ms:
            summary.standard.strokesIdle.receiptLatencyMs.p95,
          standardStrokePreviewConcurrentP95Ms:
            summary.standard.strokesConcurrentReconstruct.previewLatencyMs.p95,
          standardStrokeReceiptConcurrentP95Ms:
            summary.standard.strokesConcurrentReconstruct.receiptLatencyMs.p95,
          studySwitchViewerCpuGrowthPct:
            summary.studySwitch20Rounds.viewerCpuTotalGrowth.growthPct,
          studySwitchJsHeapGrowthPct:
            summary.studySwitch20Rounds.jsHeapGrowth.growthPct,
          studySwitchChromiumWsGrowthPct:
            summary.studySwitch20Rounds.chromiumWorkingSetGrowth.growthPct,
          targetComparison: summary.targetComparison,
        },
        null,
        2,
      ),
    )
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (coreService) await coreService.stop().catch(() => {})
    if (staticServer) await staticServer.close().catch(() => {})
  }
}

main().catch((err) => {
  console.error("[ms30] FAILED:", err)
  process.exit(1)
})
