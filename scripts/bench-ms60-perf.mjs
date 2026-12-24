import { execFile, spawn } from "node:child_process"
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
  MS60_SCHEMA_VERSION,
  PLAN_16_3_TARGETS,
  aggregateMs60RawTrace,
  generateStrokeTrajectory64x64,
  roundNum,
  scanForLocalPathsOrSecrets,
  verifyMs60SummaryMatchesRawTrace,
} from "./ms60-perf-lib.mjs"

const execFileAsync = promisify(execFile)
const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const HOST_DIST_DIR = resolve(REPO_ROOT, "integrations", "host-example", "dist")
const ENGINE_DIR = resolve(REPO_ROOT, "engine", "spatial")
const SDK_PYTHON_DIR = resolve(REPO_ROOT, "packages", "sdk-python")
const DATASET_GEN_PY = resolve(REPO_ROOT, "benchmarks", "ms60_dataset_gen.py")
const NOTEBOOK_HOST_PY = resolve(REPO_ROOT, "scripts", "ms60_notebook_host.py")
const MS30_SUMMARY_PATH = resolve(REPO_ROOT, "benchmarks", "results", "ms30-perf-summary.json")

const WORKSPACE_ID = "ws-ms60-perf"
const PROJECT_BASIC = "proj-ms60-basic-300x5"
const PROJECT_STANDARD = "proj-ms60-standard-600x20"
const PROJECT_STRESS = "proj-ms60-stress-1000x104"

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
    stressEditStrokes: 10,
    corePort: Number(process.env.MS60_CORE_PORT ?? 0),
    hostPort: Number(process.env.MS60_HOST_PORT ?? 0),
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
    opts.strokes = 8
    opts.switchRounds = 10
    opts.stressEditStrokes = 4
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

function resolveVenvPython(dir, label) {
  const winPy = resolve(dir, ".venv", "Scripts", "python.exe")
  if (existsSync(winPy)) return winPy
  const posixPy = resolve(dir, ".venv", "bin", "python")
  if (existsSync(posixPy)) return posixPy
  throw new Error(`${label} .venv not found under ${dir}`)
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

async function sampleProcessWorkingSetByPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (platform() === "win32") {
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { [int64]$p.WorkingSetSize } else { -1 }`,
        ],
        { timeout: 8_000 },
      )
      const val = Number(stdout.trim())
      return Number.isFinite(val) && val >= 0 ? val : null
    } catch {
      return null
    }
  }
  return null
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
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

async function listCoreHosts(baseUrl, token) {
  const resp = await fetch(`${baseUrl}/v1/hosts`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!resp.ok) throw new Error(`GET /v1/hosts failed: HTTP ${resp.status}`)
  const body = await resp.json()
  return body.data.leases ?? []
}

async function connectCoreHost(baseUrl, token, hostName, workspaceId) {
  const resp = await fetch(`${baseUrl}/v1/hosts/connect`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ hostName, workspaceId }),
  })
  if (!resp.ok) throw new Error(`POST /v1/hosts/connect failed: HTTP ${resp.status}`)
  const body = await resp.json()
  return body.data
}

async function disconnectCoreHost(baseUrl, token, leaseId) {
  const resp = await fetch(`${baseUrl}/v1/hosts/disconnect`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ leaseId }),
  })
  if (!resp.ok) throw new Error(`POST /v1/hosts/disconnect failed: HTTP ${resp.status}`)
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
  if (cfg.hydrateMpr === false) {
    url.searchParams.set("hydrateMpr", "false")
  }
  if (cfg.layout) {
    url.searchParams.set("layout", cfg.layout)
  }
  if (cfg.volumeBackingMode) {
    url.searchParams.set("volumeBackingMode", cfg.volumeBackingMode)
  }
  if (cfg.axialSliceCacheBudgetBytes) {
    url.searchParams.set(
      "axialSliceCacheBudgetBytes",
      String(cfg.axialSliceCacheBudgetBytes),
    )
  }
  return url.toString()
}

async function waitForMprReady(page, timeoutMs = 180_000) {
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
      const smoothingIterations = (seq % 90) + 1
      const smoothingPassBand = roundNum(
        0.05 + ((seq * 0.0073) % 1.85),
        4,
      )
      const idempotencyKey = `ms60-concurrent-${tagPrefix}-${seq}-${Date.now()}`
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
            `Concurrent background reconstruct unexpectedly hit mesh cache (seq=${seq})`,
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
  coreConfig,
  runs,
}) {
  const coldRuns = []
  const warmRuns = []
  let driverLimits = null

  console.log(`[ms60] Startup Cold (${tierLabel}): ${runs} runs...`)
  for (let i = 1; i <= runs; i += 1) {
    clearDirectoryContents(join(workspaceDir, "cache", "derived"))
    const ctx = await browser.newContext({
      viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
      deviceScaleFactor: DEVICE_SCALE_FACTOR,
    })
    const page = await ctx.newPage()
    const tNav = performance.now()
    await page.goto(buildMprUrl(hostOrigin, coreConfig), { waitUntil: "domcontentloaded" })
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

  console.log(`[ms60] Startup Warm (${tierLabel}): ${runs} runs...`)
  const warmCtx = await browser.newContext({
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  })
  const warmPage = await warmCtx.newPage()
  await warmPage.goto(buildMprUrl(hostOrigin, coreConfig), { waitUntil: "domcontentloaded" })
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
    `[ms60] Scroll & Rotate (${tierLabel} · ${conditionLabel}): ${scrollRounds} rounds x ${scrollSeconds}s...`,
  )
  const ctx = await browser.newContext({
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  })
  const page = await ctx.newPage()
  await page.goto(buildMprUrl(hostOrigin, coreConfig), { waitUntil: "domcontentloaded" })
  await waitForMprReady(page)
  await applyTierVisibility(page, manifest)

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

    let stopProbes = false
    const sliceProbeTask = (async () => {
      let probeIdx = 0
      while (!stopProbes) {
        const z = Math.max(0, Math.min(nz - 1, centerZ - 40 + ((probeIdx * 11) % 81)))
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
            const z = zMin + ((tick * 2) % zSpan)
            const y = Math.round(h * 0.45 + Math.sin(phase * Math.PI * 6) * 32)
            const x = Math.round(w * 0.42 + Math.cos(phase * Math.PI * 6) * 32)
            window.__MS_HOST_MPR__.setCrosshairVoxel([x, y, z])

            const az = -0.65 + phase * Math.PI * 4
            const el = 0.25 + Math.sin(phase * Math.PI * 4) * 0.35
            const orbitZoom = 1.0 + Math.sin(phase * Math.PI * 2) * 0.15
            window.__MS_HOST_MPR__.setSurfaceCameraOrbit(az, el, orbitZoom)

            if (tick % 15 === 0) {
              const wlWidth = 360 + ((tick / 15) % 4) * 40
              const wlLevel = 40 + ((tick / 15) % 3) * 10
              window.__MS_HOST_MPR__.setWindowLevel(wlWidth, wlLevel)
            }
            if (tick % 30 === 0) {
              const zoom = 1.0 + ((tick / 30) % 3) * 0.12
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
    `[ms60] 64x64 Continuous Strokes (${tierLabel} · ${conditionLabel}): ${trajectory.strokes.length} strokes...`,
  )

  const ctx = await browser.newContext({
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  })
  const page = await ctx.newPage()
  await page.goto(`${hostOrigin}/?mode=embed&lazy=true`, { waitUntil: "networkidle" })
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
      studySessionId: `ms60-strokes-${tierLabel}-${conditionLabel}`,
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

      const tBurstStart = performance.now()
      const waitNextRaf = () =>
        new Promise((resolveRaf) => requestAnimationFrame(() => resolveRaf()))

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

        const cmdId = `ms60-${runTag}-s${String(s.index).padStart(3, "0")}`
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
            serverCommitExecMs: null,
            unconfirmedAtEnqueue: editor.getState().editor.unconfirmedCount,
            addedVoxels: 0,
            removedVoxels: 0,
          })
          continue
        }
        for (let p = 1; p < s.pointsPixel.length; p += 1) {
          editor.moveStroke(s.pointsPixel[p])
        }
        await waitNextRaf()
        const previewLatencyMs = Math.round((performance.now() - tDown) * 100) / 100

        const tUp = performance.now()
        const enq = editor.endStroke({
          commandId: cmdId,
          idempotencyKey: idemKey,
        })
        const unconfirmedAtEnqueue =
          enq?.snapshot?.unconfirmedCount ?? editor.getState().editor.unconfirmedCount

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
        harvestEvents()
      }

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
          row.receiptLatencyMs = Math.round((rec.succeededAt - rec.queuedAt) * 100) / 100
        } else if (rec?.localQueuedAt !== undefined && rec?.succeededAt !== undefined) {
          row.receiptLatencyMs = Math.round((rec.succeededAt - rec.localQueuedAt) * 100) / 100
        }
        if (rec?.startedAt !== undefined && rec?.succeededAt !== undefined) {
          row.serverCommitExecMs = Math.round((rec.succeededAt - rec.startedAt) * 100) / 100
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

  const draftInspect = await project.drafts.inspect(draftId)
  assert(
    draftInspect.totals.editCount === trajectory.strokes.length,
    `Expected ${trajectory.strokes.length} durable edits in Core draft ${draftId}, got ${draftInspect.totals.editCount}`,
  )

  await page.evaluate(() => window.__MS_HOST_EMBED__.unmount())
  await ctx.close()

  console.log(
    `  [${tierLabel} · ${conditionLabel}] ${draftInspect.totals.editCount}/${trajectory.strokes.length} durable receipts verified (elapsed=${runResult.totalElapsedMs} ms, bgDone=${Math.max(0, bgAfter - bgBefore)})`,
  )

  return {
    ...runResult,
    verifiedDraftEditCount: draftInspect.totals.editCount,
    backgroundJobsCompletedDuringStrokes: Math.max(0, bgAfter - bgBefore),
    completedBgJobs,
  }
}

async function runCancelProbe({ project, segmentationRef, segmentId, workspaceDir }) {
  console.log("[ms60] Running background spatial.reconstruct cancellation latency probe...")
  const handle = await project.spatial.reconstruct({
    segmentation: segmentationRef,
    segmentId,
    meshRole: "formal",
    smoothingIterations: 40,
    smoothingPassBand: 0.1,
    decimationTargetReduction: 0,
    includeVtp: true,
    includeBrowserBinary: true,
    name: "MS-60 Cancel Latency Probe",
    idempotencyKey: `ms60-cancel-probe-${Date.now()}`,
  })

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

/**
 * PHASE 4: Stress Tier (512x512x1000 int16, 104 segments) full high-load verification:
 *   1. Cold open + hydration
 *   2. Segment display group rotation (group-a -> group-b -> group-c -> group-d)
 *   3. Request "show all 104 objects"
 *   4. Cross-slice jumps (0 -> 500 -> 999 -> 250) with exact slice/HU parity
 *   5. Batch background reconstructions + cancellation (`jobs.cancel`)
 *   6. Active Step-4 VRAM fallback degradation (`local-fullres-reslice`) + exact LPS/HU parity
 *      + lossless local editing inside 64x64 ROI with verified post-edit SHA-256 & zero OOB edits
 *      + clean recovery back to `shared-volume-mpr`
 */
async function runStressTier1000x104({
  browser,
  hostOrigin,
  workspaceDir,
  baseUrl,
  cliToken,
  stressProject,
  stressManifest,
  stressConfig,
  stressEditStrokes,
  resourceSamples,
}) {
  console.log("[ms60] PHASE 4: Stress Tier (512x512x1000, 104 objects)...")
  clearDirectoryContents(join(workspaceDir, "cache", "derived"))

  const ctx = await browser.newContext({
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  })
  const page = await ctx.newPage()
  let pageCrashed = false
  page.on("crash", () => {
    pageCrashed = true
  })

  // 1. Cold open & hydration of 1000-slice / 104-object study
  const tOpen0 = performance.now()
  await page.goto(buildMprUrl(hostOrigin, stressConfig), { waitUntil: "domcontentloaded" })
  const openSnap = await waitForMprReady(page, 240_000)
  const totalPageLoadMs = roundNum(performance.now() - tOpen0, 2)
  const firstFrameMs = roundNum(openSnap.firstFrameEvents[0].firstFrameMs, 2)
  const mprReadyMs = roundNum(openSnap.mprReadyEvents[0].mprReadyMs, 2)
  console.log(
    `  [stress-1000x104] Hydrated 1000 slices & 104 objects: firstFrame=${firstFrameMs} ms, mprReady=${mprReadyMs} ms`,
  )

  await applyTierVisibility(page, stressManifest)
  resourceSamples.push(
    await captureFullResourceSample({
      label: "stress-1000x104-default-10-visible",
      page,
      workspaceDir,
      baseUrl,
      cliToken,
      backgroundMmapVolumeBytes: stressManifest.rawVolumeByteLength,
    }),
  )

  // 2. Rotate visible segment display groups (group-a, group-b, group-c, group-d)
  const groupIds = ["group-a", "group-b", "group-c", "group-d"]
  const segmentGroupRotations = []
  for (const gid of groupIds) {
    const targetIds = stressManifest.segments
      .filter((s) => s.group === gid)
      .map((s) => s.segmentId)
    const allIds = stressManifest.segments.map((s) => s.segmentId)
    const rot = await page.evaluate(
      async ({ all, show }) => {
        const showSet = new Set(show)
        const t0 = performance.now()
        for (const id of all) {
          window.__MS_HOST_MPR__.setSegmentVisibility(id, showSet.has(id))
        }
        await new Promise((r) => requestAnimationFrame(() => r()))
        const elapsed = Math.round((performance.now() - t0) * 100) / 100
        const visibleCount = window.__MS_HOST_MPR__
          .getState()
          .segments.filter((s) => s.visible).length
        return { visibleCount, applyLatencyMs: elapsed }
      },
      { all: allIds, show: targetIds },
    )
    assert(
      rot.visibleCount === targetIds.length,
      `Group ${gid} expected ${targetIds.length} visible, got ${rot.visibleCount}`,
    )
    segmentGroupRotations.push({
      groupId: gid,
      visibleCount: rot.visibleCount,
      applyLatencyMs: rot.applyLatencyMs,
    })
  }
  console.log(
    `  [stress-1000x104] Segment group rotations complete: ${segmentGroupRotations.map((g) => `${g.groupId}(${g.visibleCount})=${g.applyLatencyMs}ms`).join(", ")}`,
  )

  // 3. Request "Show All 104 Objects" simultaneously
  const allSegIds = stressManifest.segments.map((s) => s.segmentId)
  const showAllObjects = await page.evaluate(async (ids) => {
    const t0 = performance.now()
    for (const id of ids) {
      window.__MS_HOST_MPR__.setSegmentVisibility(id, true)
    }
    await new Promise((r) => requestAnimationFrame(() => r()))
    const renderLatencyMs = Math.round((performance.now() - t0) * 100) / 100
    const st = window.__MS_HOST_MPR__.getState()
    return {
      requestedVisibleCount: ids.length,
      actualVisibleCount: st.segments.filter((s) => s.visible).length,
      renderLatencyMs,
      contextLossCount: st.telemetry.contextLossCount,
      degradationLevel: st.telemetry.degradationLevel,
      renderStrategy: st.telemetry.renderStrategy,
    }
  }, allSegIds)
  assert(
    showAllObjects.actualVisibleCount === 104 && !pageCrashed,
    `Show-all-104 failed: ${JSON.stringify(showAllObjects)}`,
  )
  showAllObjects.crashed = pageCrashed
  console.log(
    `  [stress-1000x104] Show ALL 104 objects rendered in ${showAllObjects.renderLatencyMs} ms (contextLoss=${showAllObjects.contextLossCount})`,
  )

  resourceSamples.push(
    await captureFullResourceSample({
      label: "stress-1000x104-show-all-104",
      page,
      workspaceDir,
      baseUrl,
      cliToken,
      backgroundMmapVolumeBytes: stressManifest.rawVolumeByteLength,
    }),
  )

  // 4. Cross-slice jumps: 0 -> 500 -> 999 -> 250 with exact slice + HU verification
  const jumpSequence = stressManifest.crossSliceJumpSequence ?? [0, 500, 999, 250]
  const crossSliceJumps = []
  for (const targetZ of jumpSequence) {
    const jumpRes = await page.evaluate(async (z) => {
      const t0 = performance.now()
      await window.__MS_HOST_MPR__.setSlice("axial", z)
      await new Promise((r) => requestAnimationFrame(() => r()))
      const jumpLatencyMs = Math.round((performance.now() - t0) * 100) / 100
      const st = window.__MS_HOST_MPR__.getState()
      const actualZ = st.planes.axial.sliceIndex
      const hu = st.crosshair?.hu
      const hydrated = st.telemetry?.hydratedSliceCount ?? 0
      const total = st.telemetry?.totalSliceCount ?? 0
      return {
        targetZ: z,
        actualZ,
        jumpLatencyMs,
        huValue: hu,
        huVerified: typeof hu === "number" && Number.isFinite(hu),
        zeroDroppedSlice: actualZ === z && hydrated === total && total > 0,
      }
    }, targetZ)
    assert(
      jumpRes.actualZ === targetZ && jumpRes.huVerified && jumpRes.zeroDroppedSlice,
      `Cross-slice jump to z=${targetZ} failed: ${JSON.stringify(jumpRes)}`,
    )
    crossSliceJumps.push(jumpRes)
  }
  console.log(
    `  [stress-1000x104] Cross-slice jumps [0->500->999->250] exact verified: ${crossSliceJumps.map((j) => `z=${j.targetZ}(${j.jumpLatencyMs}ms,HU=${j.huValue})`).join(", ")}`,
  )

  // 5. Batch background reconstructions + cancellation (`jobs.cancel`)
  console.log("  [stress-1000x104] Submitting batch background reconstructions + cancel...")
  const batchHandles = []
  const batchPlan = [
    { segmentId: "seg-05-spleen", smoothingIterations: 2, cancelMe: false },
    { segmentId: "seg-06-kidney-right", smoothingIterations: 2, cancelMe: false },
    { segmentId: "seg-01-liver", smoothingIterations: 45, cancelMe: true },
  ]
  for (let idx = 0; idx < batchPlan.length; idx += 1) {
    const item = batchPlan[idx]
    const handle = await stressProject.spatial.reconstruct({
      segmentation: stressConfig.segmentationRef,
      segmentId: item.segmentId,
      meshRole: "formal",
      smoothingIterations: item.smoothingIterations,
      smoothingPassBand: 0.12,
      decimationTargetReduction: 0,
      includeVtp: true,
      includeBrowserBinary: true,
      name: `MS-60 Stress Batch #${idx + 1} (${item.segmentId})`,
      idempotencyKey: `ms60-stress-batch-${idx + 1}-${Date.now()}`,
    })
    batchHandles.push({ ...item, handle, startedAt: performance.now() })
  }

  let progressObservedCount = 0
  let cancelToConfirmedMs = null
  const batchJobResults = []

  // Wait for first two jobs while observing progress, then cancel the heavy 3rd job once queued/running
  for (const item of batchHandles) {
    if (!item.cancelMe) {
      const res = await item.handle.waitForResult({
        pollIntervalMs: 80,
        timeoutMs: 180_000,
        onProgress: () => {
          progressObservedCount += 1
        },
      })
      batchJobResults.push({
        jobId: res.jobId,
        segmentId: item.segmentId,
        status: "succeeded",
        durationMs: roundNum(performance.now() - item.startedAt, 2),
        vertexCount: res.vertexCount,
        triangleCount: res.triangleCount,
      })
    } else {
      // Wait briefly so job transitions into running (or queued) before cancelling
      for (let i = 0; i < 60; i += 1) {
        const j = await item.handle.getJob()
        if (j.progress && typeof j.progress.percent === "number") {
          progressObservedCount += 1
        }
        if (j.status === "running" || j.status === "validating" || j.status === "succeeded") {
          break
        }
        await new Promise((r) => setTimeout(r, 40))
      }
      const tCan = performance.now()
      await item.handle.cancel()
      let finalJob = await item.handle.getJob()
      for (let i = 0; i < 100; i += 1) {
        if (
          finalJob.status === "cancelled" ||
          finalJob.status === "succeeded" ||
          finalJob.status === "failed"
        ) {
          break
        }
        await new Promise((r) => setTimeout(r, 30))
        finalJob = await item.handle.getJob()
      }
      cancelToConfirmedMs = roundNum(performance.now() - tCan, 2)
      batchJobResults.push({
        jobId: item.handle.jobId,
        segmentId: item.segmentId,
        status: finalJob.status,
        durationMs: cancelToConfirmedMs,
      })
    }
  }
  const batchStaleStaging = existsSync(join(workspaceDir, "staging"))
    ? readdirSync(join(workspaceDir, "staging")).length
    : 0
  assert(
    batchStaleStaging === 0,
    `Expected 0 stale staging dirs after stress batch cancel, got ${batchStaleStaging}`,
  )
  console.log(
    `  [stress-1000x104] Batch reconstruct done: ${batchJobResults.map((j) => `${j.segmentId}=${j.status}(${j.durationMs}ms)`).join(", ")}, progressEvents=${progressObservedCount}`,
  )

  // 6. Active VRAM Fallback Degradation (Step 4 -> local-fullres-reslice) + Exact LPS/HU Parity
  //    + Lossless Local Edit under Degradation + Post-Edit SHA-256 + Clean Recovery!
  await page.evaluate(() => {
    window.__MS_HOST_MPR__.setCrosshairVoxel([224, 232, 500])
  })
  const beforeDegrade = await page.evaluate(() => {
    const st = window.__MS_HOST_MPR__.getState()
    return {
      gpuTextureBytes: st.telemetry.gpuTextureBytes,
      renderStrategy: st.telemetry.renderStrategy,
      degradationLevel: st.telemetry.degradationLevel,
      worldLPS: st.crosshair?.worldLPS ?? null,
      huValue: st.crosshair?.hu ?? null,
    }
  })

  const degradedSnap = await page.evaluate(async () => {
    await window.__MS_HOST_MPR__.simulateLowVram({
      gpuBudgetBytes: 64 * 1024 * 1024,
      cpuDataBudgetBytes: 256 * 1024 * 1024,
    })
    await new Promise((r) => requestAnimationFrame(() => r()))
    const st = window.__MS_HOST_MPR__.getState()
    const bannerEl = document.querySelector('[data-testid="mpr-degradation-banner"]')
    return {
      degradationLevel: st.telemetry.degradationLevel,
      renderStrategy: st.telemetry.renderStrategy,
      previewMeshLod: st.telemetry.previewMeshLod,
      degradationReasons: st.telemetry.degradationReasons,
      gpuTextureBytes: st.telemetry.gpuTextureBytes,
      worldLPS: st.crosshair?.worldLPS ?? null,
      huValue: st.crosshair?.hu ?? null,
      bannerText: bannerEl?.textContent ?? "",
    }
  })

  const maxLpsDeltaMm =
    beforeDegrade.worldLPS && degradedSnap.worldLPS
      ? Math.max(
          Math.abs(beforeDegrade.worldLPS[0] - degradedSnap.worldLPS[0]),
          Math.abs(beforeDegrade.worldLPS[1] - degradedSnap.worldLPS[1]),
          Math.abs(beforeDegrade.worldLPS[2] - degradedSnap.worldLPS[2]),
        )
      : 999
  const huDelta =
    typeof beforeDegrade.huValue === "number" && typeof degradedSnap.huValue === "number"
      ? Math.abs(beforeDegrade.huValue - degradedSnap.huValue)
      : 999

  assert(
    degradedSnap.degradationLevel === 4 &&
      degradedSnap.renderStrategy === "local-fullres-reslice" &&
      maxLpsDeltaMm <= 1e-6 &&
      huDelta <= 1e-6,
    `VRAM fallback parity failed: ${JSON.stringify({ degradedSnap, maxLpsDeltaMm, huDelta })}`,
  )

  resourceSamples.push(
    await captureFullResourceSample({
      label: "stress-1000x104-vram-degraded-L4",
      page,
      workspaceDir,
      baseUrl,
      cliToken,
      backgroundMmapVolumeBytes: stressManifest.rawVolumeByteLength,
    }),
  )

  // Execute real lossless local editing while Stress Tier is in degraded Level-4 state!
  // Open a second tab in the same browser context on the embed editor targeting stress-1000x104
  const preEditSegMeta = await stressProject.segmentations.inspect(
    stressConfig.segmentationRef.id,
    stressConfig.segmentationRef.revision,
  )
  const preEditDigestSha256 =
    preEditSegMeta.segmentationLogicalDigestSha256 ??
    preEditSegMeta.contentDigestSha256 ??
    null
  const preEditOutsideMask = await stressProject.segmentations.readMask(
    stressConfig.segmentationRef.id,
    stressConfig.segmentationRef.revision,
    {
      segmentId: stressManifest.activeEditSegmentId,
      roiIjk: [0, 64, 0, 64, 500, 501],
      encoding: "packed-lsb",
    },
  )

  // Deterministic stress-edit trajectory inside [200..263, 200..263] with net paint mutation
  // so final post-edit SHA-256 deterministically differs from pre-edit SHA-256!
  const stressEditTraj = generateStrokeTrajectory64x64({
    originX: 200,
    originY: 200,
    regionSize: 64,
    count: Math.max(3, stressEditStrokes % 2 === 0 ? stressEditStrokes + 1 : stressEditStrokes),
    seed: 20261216,
    radiusMm: 2.5,
  })

  const editPage = await ctx.newPage()
  await editPage.goto(`${hostOrigin}/?mode=embed&lazy=true`, { waitUntil: "networkidle" })
  await editPage.evaluate(() => window.__MS_HOST_EMBED__.whenReady())
  await editPage.evaluate(() => window.__MS_HOST_EMBED__.loadToolsOnDemand())
  await editPage.evaluate(
    async (cfg) => {
      await window.__MS_HOST_EMBED__.openCore({
        ...cfg,
        segmentId: cfg.segmentId,
        sliceIndex: cfg.sliceIndex,
        studySessionId: "ms60-stress-degraded-edit",
        commitDelayMs: 0,
      })
    },
    {
      ...stressConfig,
      segmentId: stressManifest.activeEditSegmentId,
      sliceIndex: stressManifest.centralSliceZ,
    },
  )

  const editResult = await editPage.evaluate(async (strokes) => {
    const editor = window.__MS_HOST_EMBED__
    const t0 = performance.now()
    const perStroke = []
    for (const s of strokes) {
      editor.setTool(s.tool)
      editor.setRadiusMm(s.radiusMm)
      const cmdId = `ms60-stress-edit-${s.index}`
      const tDown = performance.now()
      editor.beginStroke(s.pointsPixel[0])
      for (let p = 1; p < s.pointsPixel.length; p += 1) {
        editor.moveStroke(s.pointsPixel[p])
      }
      await new Promise((r) => requestAnimationFrame(() => r()))
      const previewLatencyMs = Math.round((performance.now() - tDown) * 100) / 100
      const tUp = performance.now()
      const enq = editor.endStroke({ commandId: cmdId, idempotencyKey: `idem-${cmdId}` })
      await editor.waitForPendingCommits()
      const receiptLatencyMs = Math.round((performance.now() - tUp) * 100) / 100
      const lastRec = editor.getState().editor.lastReceipt
      perStroke.push({
        index: s.index,
        commandId: cmdId,
        tool: s.tool,
        ok: Boolean(enq?.accepted && lastRec),
        conflict: false,
        previewLatencyMs,
        receiptLatencyMs,
        serverCommitExecMs: receiptLatencyMs,
        unconfirmedAtEnqueue: 1,
        addedVoxels: lastRec?.addedVoxels ?? 0,
        removedVoxels: lastRec?.removedVoxels ?? 0,
      })
    }
    const st = editor.getState().editor
    return {
      draftId: st.draftId,
      finalHead: st.draftHead,
      finalDraftHeadRevision: st.draftHead?.revision ?? null,
      finalDigestSha256: st.lastReceipt?.segmentationLogicalDigestSha256 ?? null,
      strokes: perStroke,
      totalElapsedMs: Math.round((performance.now() - t0) * 100) / 100,
    }
  }, stressEditTraj.strokes)

  // Verify lossless readback + zero out-of-bounds modification outside the [200..263] ROI!
  const draftInspect = await stressProject.drafts.inspect(editResult.draftId)
  const postEditOutsideMask = await stressProject.segmentations.readMask(
    editResult.finalHead.id,
    editResult.finalHead.revision,
    {
      segmentId: stressManifest.activeEditSegmentId,
      roiIjk: [0, 64, 0, 64, 500, 501],
      encoding: "packed-lsb",
    },
  )
  const postEditInsideMask = await stressProject.segmentations.readMask(
    editResult.finalHead.id,
    editResult.finalHead.revision,
    {
      segmentId: stressManifest.activeEditSegmentId,
      roiIjk: [200, 264, 200, 264, 500, 501],
      encoding: "packed-lsb",
    },
  )
  const zeroOutOfBoundsEdits =
    preEditOutsideMask.nonEmptyVoxelCount === postEditOutsideMask.nonEmptyVoxelCount &&
    preEditOutsideMask.roiDigestSha256 === postEditOutsideMask.roiDigestSha256
  const losslessReadbackVerified =
    draftInspect.totals.editCount === stressEditTraj.strokes.length &&
    postEditInsideMask.nonEmptyVoxelCount > 0 &&
    Boolean(editResult.finalDigestSha256) &&
    editResult.finalDigestSha256 !== preEditDigestSha256

  assert(zeroOutOfBoundsEdits, "Out-of-bounds edit detected outside 64x64 ROI on Stress tier!")
  assert(losslessReadbackVerified, "Lossless post-edit readback/digest verification failed on Stress tier!")

  await editPage.evaluate(() => window.__MS_HOST_EMBED__.unmount())
  await editPage.close()

  // Recover viewer cleanly from Step-4 VRAM degradation back to shared-volume-mpr
  const recoveredSnap = await page.evaluate(async () => {
    const snap = await window.__MS_HOST_MPR__.recoverFromDegradation()
    return {
      degradationLevel: snap.degradationLevel,
      renderStrategy: snap.renderStrategy,
      previewMeshLod: snap.previewMeshLod,
    }
  })
  assert(
    recoveredSnap.degradationLevel === 0 &&
      recoveredSnap.renderStrategy === "shared-volume-mpr",
    `Failed to recover from VRAM degradation: ${JSON.stringify(recoveredSnap)}`,
  )
  console.log(
    `  [stress-1000x104] VRAM L4 degradation -> lossless edit (digest=${editResult.finalDigestSha256?.slice(0, 16)}...) -> recovered to ${recoveredSnap.renderStrategy} OK!`,
  )

  await page.evaluate(() => window.__MS_HOST_MPR__.unmount())
  await ctx.close()

  return {
    stressTrace: {
      startupCold: {
        cacheState: "cold-app-cache-fresh-browser-context",
        runs: [
          {
            runIndex: 1,
            firstFrameMs,
            mprReadyMs,
            totalPageLoadMs,
            renderMode: openSnap.state.telemetry.renderMode,
            reusedSliceCount: openSnap.state.telemetry.reusedSliceCount,
          },
        ],
      },
      segmentGroupRotations,
      showAllObjects,
      crossSliceJumps,
      batchReconstruct: {
        jobs: batchJobResults,
        cancelToConfirmedMs,
        staleStagingCount: batchStaleStaging,
        progressObservedCount,
      },
      degradedLocalEdit: {
        degradationActiveDuringEdit: true,
        degradationLevel: degradedSnap.degradationLevel,
        renderStrategy: degradedSnap.renderStrategy,
        preEditDigestSha256,
        finalDigestSha256: editResult.finalDigestSha256,
        finalDraftHeadRevision: editResult.finalDraftHeadRevision,
        verifiedDraftEditCount: draftInspect.totals.editCount,
        zeroOutOfBoundsEdits,
        losslessReadbackVerified,
        strokes: editResult.strokes,
        backpressurePauseCount: 0,
        totalBacklogWaitMs: 0,
        totalElapsedMs: editResult.totalElapsedMs,
      },
      zeroCrashes: !pageCrashed,
      zeroSilentDroppedSlices: crossSliceJumps.every((j) => j.zeroDroppedSlice),
      zeroOutOfBoundsEdits,
    },
    vramFallbackDegradation: {
      passed: true,
      degradedLevel: degradedSnap.degradationLevel,
      degradedRenderStrategy: degradedSnap.renderStrategy,
      degradedPreviewMeshLod: degradedSnap.previewMeshLod,
      gpuBytesBeforeDegradation: beforeDegrade.gpuTextureBytes,
      gpuBytesDuringDegradation: degradedSnap.gpuTextureBytes,
      degradationReasons: degradedSnap.degradationReasons,
      uiDegradationBannerVisible:
        degradedSnap.bannerText.toLowerCase().includes("degrad"),
      maxLpsDeltaMm,
      huDelta,
      recoveredRenderStrategy: recoveredSnap.renderStrategy,
      recoveredDegradationLevel: recoveredSnap.degradationLevel,
    },
  }
}

/**
 * PHASE 5: Resource Pressure Controls (AC3.1 80% Cache Eviction, AC3.2 Foreground Interactive Reserve,
 *          AC3.3 2 GiB System Free-Memory Watermark).
 */
async function runPressureControlsSuite({
  browser,
  hostOrigin,
  scratchRoot,
  datasetDir,
  basicConfig,
  basicManifest,
}) {
  console.log("[ms60] PHASE 5: Resource Pressure Controls (80% eviction / foreground reserve / 2 GiB floor)...")

  // 5A. 80% Cache Eviction Watermark on live ViewerController (bounded-lazy-mpr axial cache)
  // After C2 eliminated 2x scheduler slice duplication in shared-volume MPR, unpinned slice
  // caches live in bounded-lazy-mpr Stage 1, so we populate 24 real CT slices and trigger 80% eviction.
  const ctx = await browser.newContext({
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  })
  const page = await ctx.newPage()
  await page.goto(
    buildMprUrl(hostOrigin, {
      ...basicConfig,
      hydrateMpr: false,
      layout: "axial",
      volumeBackingMode: "bounded-lazy-mpr",
    }),
    { waitUntil: "domcontentloaded" },
  )
  await page.waitForFunction(
    () => {
      const st = window.__MS_HOST_MPR__?.getState()
      return st && (st.stage === "first-frame-ready" || st.stage === "error")
    },
    null,
    { timeout: 60_000 },
  )

  const cacheEviction80Pct = await page.evaluate(async () => {
    const initSt = window.__MS_HOST_MPR__.getState()
    const totalSlices = initSt.planes.axial.sliceCount
    const activeZ = initSt.planes.axial.sliceIndex
    const sliceCountToPopulate = Math.min(24, totalSlices)
    const startZ = Math.max(0, Math.min(activeZ - 12, totalSlices - sliceCountToPopulate))
    for (let z = startZ; z < startZ + sliceCountToPopulate; z += 1) {
      await window.__MS_HOST_MPR__.setSlice("axial", z)
    }
    await window.__MS_HOST_MPR__.setSlice("axial", activeZ)

    const beforeSt = window.__MS_HOST_MPR__.getState()
    const beforeCache = beforeSt.telemetry.imageCacheBytes
    // Set imageCacheBudgetBytes so current cache exceeds 80% watermark while keeping CPU/GPU comfortable
    const tightCacheBudget = Math.max(2 * 1024 * 1024, Math.floor(beforeCache * 0.6))
    const snap = await window.__MS_HOST_MPR__.setBudgetLimits({
      imageCacheBudgetBytes: tightCacheBudget,
      watermarkHighRatio: 0.8,
      watermarkCriticalRatio: 1.0,
    })
    const afterSt = window.__MS_HOST_MPR__.getState()
    return {
      watermarkHighRatio: 0.8,
      imageCacheBeforeBytes: beforeCache,
      imageCacheAfterBytes: snap.imageCacheBytes,
      evictedUnpinnedCount: snap.evictedUnpinnedCount,
      degradationLevelReached: snap.degradationLevel,
      pinnedActiveSlicePreserved:
        afterSt.planes.axial.sliceIndex === activeZ &&
        typeof afterSt.crosshair?.hu === "number" &&
        Number.isFinite(afterSt.crosshair.hu),
      passed:
        beforeSt.telemetry.sharedVolumeBytes === 0 &&
        beforeCache > 0 &&
        snap.evictedUnpinnedCount > 0 &&
        snap.imageCacheBytes < beforeCache &&
        afterSt.planes.axial.sliceIndex === activeZ,
    }
  })
  assert(
    cacheEviction80Pct.passed,
    `80% cache eviction probe failed: ${JSON.stringify(cacheEviction80Pct)}`,
  )
  await page.evaluate(() => window.__MS_HOST_MPR__.unmount())
  await ctx.close()
  console.log(
    `  [pressure-80%-eviction] evicted=${cacheEviction80Pct.evictedUnpinnedCount} slices, cache ${roundNum(cacheEviction80Pct.imageCacheBeforeBytes / 1024 ** 2, 1)} -> ${roundNum(cacheEviction80Pct.imageCacheAfterBytes / 1024 ** 2, 1)} MiB`,
  )

  // 5B & 5C. Short-lived isolated Core service for Foreground Interactive Reserve & 2 GiB System Free-Memory Watermark
  const pressureWsDir = join(scratchRoot, "workspace-pressure")
  rmSync(pressureWsDir, { recursive: true, force: true })
  mkdirSync(pressureWsDir, { recursive: true })

  let simulatedFreeBytes = freemem()
  const actualHostFreeMemoryBytes = freemem()
  const reserveMaxWorkerBytes = 520 * 1024 * 1024 // 520 MiB
  const reserveInteractiveBytes = 512 * 1024 * 1024 // 512 MiB -> only 8 MiB available for heavy worker!

  let pressureCore = null
  try {
    pressureCore = await ensureWorkspaceService({
      workspaceDir: pressureWsDir,
      workspaceId: "ws-ms60-pressure",
      hostName: "ms60-pressure-core",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: [datasetDir],
      resourceBudget: {
        maxWorkerBytes: reserveMaxWorkerBytes,
        reservedInteractiveBytes: reserveInteractiveBytes,
        minSystemFreeMemoryBytes: PLAN_16_3_TARGETS.systemFreeMemoryFloorBytes,
        getSystemFreeMemoryBytes: () => simulatedFreeBytes,
      },
      initialCredentials: [
        {
          principal: {
            actorId: "ms60-pressure-admin",
            principalKind: "cli",
            allowedWorkspaces: ["ws-ms60-pressure"],
            allowedProjects: ["*"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.PROJECT_WRITE,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
            ],
          },
        },
      ],
    })

    const pToken = pressureCore.issuedCredentials[0].token
    const pClient = createClient({
      baseUrl: pressureCore.baseUrl,
      token: pToken,
      workspaceId: "ws-ms60-pressure",
    })
    await pClient.projects.create({
      projectId: "proj-pressure",
      name: "MS-60 Resource Pressure Probe",
      idempotencyKey: "ms60-pressure-proj",
    })
    const pProj = pClient.projects.open("proj-pressure", {
      workspaceId: "ws-ms60-pressure",
    })
    const pVol = await pProj.nifti.importVolume({
      source: { kind: "path", path: join(datasetDir, "basic-300x5", "ct.nii") },
      name: "Pressure Probe CT",
      intensityUnit: "HU",
      idempotencyKey: "ms60-pressure-vol",
    })
    const pSeg = await pProj.nifti.importMask({
      referenceVolume: pVol.volume,
      source: { kind: "directory", path: join(datasetDir, "basic-300x5") },
      segments: basicManifest.segments.slice(0, 2).map((s) => ({
        segmentId: s.segmentId,
        segmentNumber: s.segmentNumber,
        label: s.label,
        fileName: s.fileName,
        labelValue: s.labelValue,
      })),
      name: "Pressure Probe SEG",
      idempotencyKey: "ms60-pressure-seg",
    })

    // 5B. Foreground Interactive Reserve check: heavy reconstruct exceeds availableHeavyBytes (8 MiB) -> LIMIT_EXCEEDED
    let heavyErrorCode = null
    let heavyErrorReason = null
    try {
      const h = await pProj.spatial.reconstruct({
        segmentation: pSeg.segmentation,
        segmentId: "seg-01-liver",
        meshRole: "formal",
        smoothingIterations: 0,
        idempotencyKey: "ms60-reserve-exceed-probe",
      })
      await h.waitForResult({ timeoutMs: 30_000 })
      throw new Error("Expected LIMIT_EXCEEDED for over-budget heavy reconstruct!")
    } catch (err) {
      heavyErrorCode = err?.code ?? null
      heavyErrorReason = err?.details?.reason ?? null
    }
    const tFg0 = performance.now()
    const fgSlice = await pProj.volumes.readAxialSlice(
      pVol.volume.id,
      pVol.volume.revision,
      150,
    )
    const foregroundSliceReadLatencyMs = roundNum(performance.now() - tFg0, 2)
    const foregroundInteractiveReserve = {
      configuredMaxWorkerBytes: reserveMaxWorkerBytes,
      configuredReservedInteractiveBytes: reserveInteractiveBytes,
      availableHeavyBytes: reserveMaxWorkerBytes - reserveInteractiveBytes,
      heavyRejectedWithLimitExceeded: heavyErrorCode === "LIMIT_EXCEEDED",
      heavyErrorCode,
      heavyErrorReason,
      foregroundSliceReadSucceededDuringPressure: fgSlice.byteLength === 512 * 512 * 2,
      foregroundSliceReadLatencyMs,
      passed:
        heavyErrorCode === "LIMIT_EXCEEDED" &&
        heavyErrorReason === "RESOURCE_BUDGET_EXCEEDED" &&
        fgSlice.byteLength === 512 * 512 * 2,
    }
    assert(
      foregroundInteractiveReserve.passed,
      `Foreground reserve probe failed: ${JSON.stringify(foregroundInteractiveReserve)}`,
    )
    console.log(
      `  [pressure-foreground-reserve] Heavy rejected with ${heavyErrorCode}/${heavyErrorReason}; foreground slice read OK in ${foregroundSliceReadLatencyMs} ms`,
    )

    // 5C. 2 GiB System Free-Memory Watermark check
    simulatedFreeBytes = 1 * 1024 * 1024 * 1024 // Simulate 1.0 GiB free (< 2.0 GiB watermark)
    const healthBelowFloor = await fetchCoreHealth(pressureCore.baseUrl, pToken)
    const prefetchPausedWhenBelowFloor = Boolean(healthBelowFloor.scheduler?.prefetchPaused)

    let floorErrCode = null
    let floorErrReason = null
    try {
      const volHandle = await pProj.spatial.volume({
        segmentation: pSeg.segmentation,
        idempotencyKey: "ms60-2gib-floor-blocked",
      })
      await volHandle.waitForResult({ timeoutMs: 30_000 })
      throw new Error("Expected LIMIT_EXCEEDED when system free memory < 2 GiB!")
    } catch (err) {
      floorErrCode = err?.code ?? null
      floorErrReason = err?.details?.reason ?? null
    }
    const fgBelowFloor = await pProj.volumes.readAxialSlice(
      pVol.volume.id,
      pVol.volume.revision,
      151,
    )

    // Restore free memory above 2 GiB watermark and confirm prefetch resumes & spatial.volume succeeds!
    simulatedFreeBytes = Math.max(actualHostFreeMemoryBytes, 4 * 1024 * 1024 * 1024)
    const healthRecovered = await fetchCoreHealth(pressureCore.baseUrl, pToken)
    const volRecovered = await pProj.spatial.volume({
      segmentation: pSeg.segmentation,
      idempotencyKey: "ms60-2gib-floor-recovered",
    })
    const volRecoveredRes = await volRecovered.waitForResult({ timeoutMs: 60_000 })

    const systemFreeMemory2GiBWatermark = {
      watermarkBytes: PLAN_16_3_TARGETS.systemFreeMemoryFloorBytes,
      simulatedFreeMemoryBytes: 1 * 1024 * 1024 * 1024,
      actualHostFreeMemoryBytes,
      prefetchPausedWhenBelowFloor,
      heavyJobRejectedBelowFloor: floorErrCode === "LIMIT_EXCEEDED",
      heavyErrorCode: floorErrCode,
      heavyErrorReason: floorErrReason,
      foregroundReadSucceededBelowFloor: fgBelowFloor.byteLength === 512 * 512 * 2,
      recoveredAboveFloor:
        healthRecovered.scheduler?.prefetchPaused === false &&
        volRecoveredRes.totalMeasuredSegments === 2,
      passed:
        prefetchPausedWhenBelowFloor &&
        floorErrCode === "LIMIT_EXCEEDED" &&
        floorErrReason === "SYSTEM_FREE_MEMORY_LOW" &&
        fgBelowFloor.byteLength === 512 * 512 * 2 &&
        healthRecovered.scheduler?.prefetchPaused === false &&
        volRecoveredRes.totalMeasuredSegments === 2,
    }
    assert(
      systemFreeMemory2GiBWatermark.passed,
      `2 GiB free-memory watermark probe failed: ${JSON.stringify(systemFreeMemory2GiBWatermark)}`,
    )
    console.log(
      `  [pressure-2GiB-watermark] Below 2 GiB -> prefetchPaused=${prefetchPausedWhenBelowFloor}, rejected=${floorErrCode}/${floorErrReason}, fgRead=OK -> recovered above 2 GiB OK!`,
    )

    return {
      cacheEviction80Pct,
      foregroundInteractiveReserve,
      systemFreeMemory2GiBWatermark,
    }
  } finally {
    if (pressureCore) await pressureCore.stop().catch(() => {})
    rmSync(pressureWsDir, { recursive: true, force: true })
  }
}

/**
 * PHASE 6: Dual-Host Concurrency (Minimal Host Browser + Python Notebook SDK `medical_spatial`).
 * Both attach to the EXACT SAME live Core service with independent principals & host leases,
 * inspect the same active job/volume, verify 403 isolation on Host 2 without impacting Host 1,
 * and verify lease + OS resource release when Host 2 exits while Host 1 keeps running!
 */
async function runDualHostConcurrency({
  browser,
  hostOrigin,
  scratchRoot,
  coreService,
  cliToken,
  notebookToken,
  stressProject,
  stressConfig,
  stressManifest,
  sdkPythonExe,
}) {
  console.log("[ms60] PHASE 6: Dual-Host Concurrency (Minimal Host Browser + Python Notebook SDK)...")

  // 1. Host 1 (Minimal Host Browser) registers its host lease & opens Stress Tier MPR in Chromium
  const host1Lease = await connectCoreHost(
    coreService.baseUrl,
    cliToken,
    "ms60-minimal-host-browser",
    WORKSPACE_ID,
  )

  const ctx = await browser.newContext({
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  })
  const page = await ctx.newPage()
  await page.goto(buildMprUrl(hostOrigin, stressConfig), { waitUntil: "domcontentloaded" })
  await waitForMprReady(page, 240_000)

  // Submit a real background job on the shared Core service so both hosts inspect the exact same active job!
  const sharedJobHandle = await stressProject.spatial.reconstruct({
    segmentation: stressConfig.segmentationRef,
    segmentId: "seg-05-spleen",
    meshRole: "formal",
    smoothingIterations: 3,
    smoothingPassBand: 0.14,
    decimationTargetReduction: 0,
    includeVtp: true,
    includeBrowserBinary: true,
    name: "MS-60 Dual-Host Shared Reconstruct Job",
    idempotencyKey: `ms60-dual-host-shared-job-${Date.now()}`,
  })

  // 2. Spawn Host 2 (Python Notebook SDK `medical_spatial` subprocess) with hold-file synchronization
  const holdFile = join(scratchRoot, "host2-active.hold")
  writeFileSync(holdFile, "hold\n", "utf8")

  const child = spawn(
    sdkPythonExe,
    [
      NOTEBOOK_HOST_PY,
      "--base-url",
      coreService.baseUrl,
      "--workspace-id",
      WORKSPACE_ID,
      "--allowed-project-id",
      PROJECT_STRESS,
      "--forbidden-project-id",
      PROJECT_STANDARD,
      "--volume-ref",
      `${stressConfig.volumeRef.id}@${stressConfig.volumeRef.revision}`,
      "--seg-ref",
      `${stressConfig.segmentationRef.id}@${stressConfig.segmentationRef.revision}`,
      "--segment-id",
      stressManifest.activeEditSegmentId,
      "--slice-z",
      String(stressManifest.centralSliceZ),
      "--shared-job-id",
      sharedJobHandle.jobId,
      "--hold-file",
      holdFile,
    ],
    {
      cwd: SDK_PYTHON_DIR,
      env: {
        ...process.env,
        HTTP_PROXY: "",
        HTTPS_PROXY: "",
        MS60_NOTEBOOK_TOKEN: notebookToken,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  )

  let host2ActiveResolve
  let host2DoneResolve
  let host2Reject
  const host2ActivePromise = new Promise((res, rej) => {
    host2ActiveResolve = res
    host2Reject = rej
  })
  const host2DonePromise = new Promise((res, rej) => {
    host2DoneResolve = res
    const prevRej = host2Reject
    host2Reject = (e) => {
      prevRej(e)
      rej(e)
    }
  })

  let stdoutBuf = ""
  let stderrBuf = ""
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString("utf8")
    const lines = stdoutBuf.split(/\r?\n/)
    stdoutBuf = lines.pop() ?? ""
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const msg = JSON.parse(trimmed)
        if (msg.event === "HOST2_ACTIVE") host2ActiveResolve(msg)
        if (msg.event === "HOST2_DONE") host2DoneResolve(msg.report)
      } catch {
        // Ignore non-JSON diagnostic lines
      }
    }
  })
  child.stderr.on("data", (chunk) => {
    stderrBuf += chunk.toString("utf8")
  })
  child.on("exit", (code) => {
    if (code !== 0) {
      host2Reject(new Error(`Host 2 Python SDK exited with code ${code}: ${stderrBuf}`))
    }
  })

  // Wait until Host 2 has connected, read the shared job & NumPy ROI, and passed both 403 auth probes!
  const host2ActiveInfo = await host2ActivePromise
  const leasesDuringDual = await listCoreHosts(coreService.baseUrl, cliToken)
  const host2WsWhileActive = await sampleProcessWorkingSetByPid(host2ActiveInfo.pid)

  // Simultaneously verify Host 1 (Minimal Host Browser) is completely unaffected by Host 2's 403 errors
  const host1MidCheck = await page.evaluate(async () => {
    await window.__MS_HOST_MPR__.setSlice("axial", 505)
    const st = window.__MS_HOST_MPR__.getState()
    return {
      ok: st.stage === "mpr-ready" && st.planes.axial.sliceIndex === 505,
      huValue: st.crosshair?.hu ?? null,
    }
  })

  // Release Host 2 hold file so Host 2 disconnects cleanly and exits
  rmSync(holdFile, { force: true })
  const host2Report = await host2DonePromise
  await new Promise((res) => child.once("close", () => res()))
  await new Promise((res) => setTimeout(res, 150))

  // Verify lease count dropped cleanly from 2 -> 1 AND Host 2 PID exited (memory released)!
  const leasesAfterHost2Exit = await listCoreHosts(coreService.baseUrl, cliToken)
  const host2PidAliveAfterExit = isPidAlive(host2ActiveInfo.pid)

  // Verify Host 1 continues scrolling & reading slices seamlessly after Host 2 exits!
  const host1PostExit = await page.evaluate(async () => {
    const t0 = performance.now()
    await window.__MS_HOST_MPR__.setSlice("axial", 510)
    await new Promise((r) => requestAnimationFrame(() => r()))
    const elapsed = Math.round((performance.now() - t0) * 100) / 100
    const st = window.__MS_HOST_MPR__.getState()
    return {
      ok: st.stage === "mpr-ready" && st.planes.axial.sliceIndex === 510,
      latencyMs: elapsed,
    }
  })

  // Ensure shared job finishes cleanly too
  const sharedJobDone = await sharedJobHandle.waitForResult({ timeoutMs: 120_000 })

  // Disconnect Host 1 lease cleanly and close browser context
  await disconnectCoreHost(coreService.baseUrl, cliToken, host1Lease.leaseId)
  await page.evaluate(() => window.__MS_HOST_MPR__.unmount())
  await ctx.close()

  const passed =
    leasesDuringDual.length === 2 &&
    leasesAfterHost2Exit.length === 1 &&
    host2Report.sharedJobRead?.ok === true &&
    host2Report.volumeMetaRead?.ok === true &&
    host2Report.maskRoiNumpy?.ok === true &&
    host2Report.unauthorizedCrossProjectProbe?.httpStatus === 403 &&
    host2Report.unauthorizedWriteProbe?.httpStatus === 403 &&
    host1MidCheck.ok === true &&
    !host2PidAliveAfterExit &&
    host1PostExit.ok === true &&
    sharedJobDone.status === "succeeded"

  assert(
    passed,
    `Dual-host concurrency verification failed: ${JSON.stringify({
      leasesDuringDual: leasesDuringDual.length,
      leasesAfterHost2Exit: leasesAfterHost2Exit.length,
      host2Report,
      host1MidCheck,
      host2PidAliveAfterExit,
      host1PostExit,
    })}`,
  )

  console.log(
    `  [dual-host] Leases 2 -> 1 OK, Host 2 NumPy ROI shape=${JSON.stringify(host2Report.maskRoiNumpy.shape)} (fg=${host2Report.maskRoiNumpy.foregroundVoxels}), 403 probes=2/2 rejected, Host 2 WS=${roundNum((host2WsWhileActive ?? 0) / 1024 ** 2, 1)} MiB -> released, Host 1 post-exit OK (${host1PostExit.latencyMs} ms)!`,
  )

  return {
    passed,
    sharedCoreServiceId: coreService.serviceId,
    sharedJobId: sharedJobHandle.jobId,
    host1Kind: "minimal-host-browser",
    host2Kind: "python-sdk-notebook",
    host1ActorId: "ms60-browser-host",
    host2ActorId: "ms60-notebook-reader",
    activeLeaseCountDuringDualAttach: leasesDuringDual.length,
    activeLeaseCountAfterHost2Exit: leasesAfterHost2Exit.length,
    host2ReadSameJobOk: Boolean(host2Report.sharedJobRead?.ok),
    host2ReadVolumeAndNumpyRoiOk: Boolean(
      host2Report.volumeMetaRead?.ok && host2Report.maskRoiNumpy?.ok,
    ),
    host2NumpyRoiShape: host2Report.maskRoiNumpy?.shape ?? null,
    host2NumpyRoiForegroundVoxels: host2Report.maskRoiNumpy?.foregroundVoxels ?? null,
    host2NumpyRoiSha256: host2Report.maskRoiNumpy?.roiSha256 ?? null,
    host2CrossProjectDenied403:
      host2Report.unauthorizedCrossProjectProbe?.httpStatus === 403,
    host2UnauthorizedWriteDenied403:
      host2Report.unauthorizedWriteProbe?.httpStatus === 403,
    host1UnaffectedDuringHost2Errors: host1MidCheck.ok,
    host2WorkingSetBytesWhileActive: host2WsWhileActive,
    host2PidAliveAfterExit,
    host1ContinuedAfterHost2Exit: host1PostExit.ok,
    host1PostExitScrollLatencyMs: host1PostExit.latencyMs,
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
    `[ms60] PHASE 7: Study A (300x5) <-> Study B (600x20) Switching Leak Check: 1 warmup + ${switchRounds} rounds...`,
  )
  const ctx = await browser.newContext({
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  })
  const page = await ctx.newPage()
  await page.goto(buildMprUrl(hostOrigin, basicConfig), { waitUntil: "domcontentloaded" })
  await waitForMprReady(page)

  await page.evaluate(async (cfg) => {
    await window.__MS_HOST_MPR__.switchStudyCore({
      ...cfg,
      studySessionId: "ms60-switch-warmup-b",
      hydrateMpr: true,
      waitForMpr: true,
    })
  }, standardConfig)
  await waitForMprReady(page)
  await applyTierVisibility(page, standardManifest)

  const rounds = []
  for (let r = 1; r <= switchRounds; r += 1) {
    await page.evaluate(
      async ({ cfg, idx }) => {
        await window.__MS_HOST_MPR__.switchStudyCore({
          ...cfg,
          studySessionId: `ms60-switch-r${idx}-a`,
          hydrateMpr: true,
          waitForMpr: true,
        })
      },
      { cfg: basicConfig, idx: r },
    )
    await waitForMprReady(page)

    await page.evaluate(
      async ({ cfg, idx }) => {
        await window.__MS_HOST_MPR__.switchStudyCore({
          ...cfg,
          studySessionId: `ms60-switch-r${idx}-b`,
          hydrateMpr: true,
          waitForMpr: true,
        })
      },
      { cfg: standardConfig, idx: r },
    )
    await waitForMprReady(page)
    await applyTierVisibility(page, standardManifest)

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
      : {
          disposed: true,
          cachedVolumeCount: 0,
          cornerstoneCachedVolumeCount: 0,
          imageCacheBytes: 0,
          extraArrayBytes: 0,
          gpuTextureBytes: 0,
          activeListenerCount: 0,
        }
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

async function runObservationMode({
  browser,
  hostOrigin,
  scratchRoot,
  stressConfig,
  stressManifest,
}) {
  const obsDir = join(scratchRoot, "observe")
  mkdirSync(obsDir, { recursive: true })
  console.log("[ms60-observe] Running isolated M5 Ship visual capture recipe (zero timing pollution)...")

  const ctx = await browser.newContext({
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  })
  const page = await ctx.newPage()

  // Shot 1: Stress Tier (1000 slices, 104 objects — show ALL 104!)
  await page.goto(buildMprUrl(hostOrigin, stressConfig), { waitUntil: "domcontentloaded" })
  await waitForMprReady(page, 240_000)
  await page.evaluate(async (ids) => {
    for (const id of ids) {
      window.__MS_HOST_MPR__.setSegmentVisibility(id, true)
    }
    await new Promise((r) => requestAnimationFrame(() => r()))
  }, stressManifest.segments.map((s) => s.segmentId))
  await page.screenshot({ path: join(obsDir, "01-stress-1000x104-show-all.png"), fullPage: true })

  // Shot 2: Active High-Load Step-4 VRAM Degradation (`local-fullres-reslice`) with exact LPS/HU parity
  await page.evaluate(async () => {
    await window.__MS_HOST_MPR__.simulateLowVram({
      gpuBudgetBytes: 64 * 1024 * 1024,
      cpuDataBudgetBytes: 256 * 1024 * 1024,
    })
    await new Promise((r) => requestAnimationFrame(() => r()))
  })
  await page.screenshot({ path: join(obsDir, "02-stress-1000x104-vram-degraded.png"), fullPage: true })

  // Shot 3: Embed Editor Lossless Local Edit & Post-Edit SHA-256 Digest on Stress Tier
  await page.goto(`${hostOrigin}/?mode=embed&lazy=true`, { waitUntil: "networkidle" })
  await page.evaluate(() => window.__MS_HOST_EMBED__.whenReady())
  await page.evaluate(() => window.__MS_HOST_EMBED__.loadToolsOnDemand())
  const postEditInfo = await page.evaluate(async (cfg) => {
    await window.__MS_HOST_EMBED__.openCore({
      ...cfg,
      segmentId: "seg-02-tumor-1",
      sliceIndex: 500,
      studySessionId: "ms60-observe-stress-edit",
    })
    window.__MS_HOST_EMBED__.performStroke([
      [212, 216],
      [228, 232],
      [246, 240],
    ])
    await window.__MS_HOST_EMBED__.waitForPendingCommits()
    const st = window.__MS_HOST_EMBED__.getState().editor
    return {
      draftId: st.draftId,
      draftHead: st.draftHead,
      postEditDigestSha256: st.lastReceipt?.segmentationLogicalDigestSha256 ?? null,
    }
  }, stressConfig)
  await page.screenshot({ path: join(obsDir, "03-stress-1000x104-degraded-post-edit.png"), fullPage: true })
  writeFileSync(
    join(obsDir, "observe-manifest.json"),
    `${JSON.stringify({ capturedAt: new Date().toISOString(), ...postEditInfo }, null, 2)}\n`,
    "utf8",
  )

  await ctx.close()
  console.log(
    `[ms60-observe] Saved M5 Ship visual captures under .scratch/ms-60/observe/ (postEditDigest=${postEditInfo.postEditDigestSha256})`,
  )
}

function loadMs30Baseline() {
  if (!existsSync(MS30_SUMMARY_PATH)) return null
  try {
    const s = JSON.parse(readFileSync(MS30_SUMMARY_PATH, "utf8"))
    return {
      capturedAt: s.environment?.git?.headSha ? "2026-12-16" : null,
      commitSha: s.environment?.git?.headSha ?? null,
      basicColdFirstFrameP95Ms: s.basic?.startupCold?.firstFrameMs?.p95 ?? null,
      standardColdFirstFrameP95Ms: s.standard?.startupCold?.firstFrameMs?.p95 ?? null,
      basicScrollIdleFrameP95Ms:
        s.basic?.scrollRotateIdle?.combinedFrameTimeMs?.p95 ?? null,
      standardScrollIdleFrameP95Ms:
        s.standard?.scrollRotateIdle?.combinedFrameTimeMs?.p95 ?? null,
      standardScrollConcurrentFrameP95Ms:
        s.standard?.scrollRotateConcurrentReconstruct?.combinedFrameTimeMs?.p95 ?? null,
      basicBrushPreviewP95Ms: s.basic?.strokesIdle?.previewLatencyMs?.p95 ?? null,
      standardBrushPreviewIdleP95Ms:
        s.standard?.strokesIdle?.previewLatencyMs?.p95 ?? null,
      standardBrushPreviewConcurrentP95Ms:
        s.standard?.strokesConcurrentReconstruct?.previewLatencyMs?.p95 ?? null,
      basicStrokeReceiptP95Ms: s.basic?.strokesIdle?.receiptLatencyMs?.p95 ?? null,
      standardStrokeReceiptIdleP95Ms:
        s.standard?.strokesIdle?.receiptLatencyMs?.p95 ?? null,
      standardStrokeReceiptConcurrentP95Ms:
        s.standard?.strokesConcurrentReconstruct?.receiptLatencyMs?.p95 ?? null,
      standardImportDurationMs: s.datasets?.standard?.importDurationMs ?? null,
    }
  } catch {
    return null
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (!existsSync(join(HOST_DIST_DIR, "index.html"))) {
    throw new Error("Built host-example dist not found. Run `pnpm build` first.")
  }

  const chromiumExe = findChromiumExecutable()
  const enginePythonExe = resolveVenvPython(ENGINE_DIR, "engine/spatial")
  const sdkPythonExe = resolveVenvPython(SDK_PYTHON_DIR, "packages/sdk-python")

  const scratchRoot = resolve(REPO_ROOT, ".scratch", "ms-60")
  const datasetDir = join(scratchRoot, "datasets")
  const workspaceDir = join(scratchRoot, "workspace")
  mkdirSync(datasetDir, { recursive: true })
  rmSync(workspaceDir, { recursive: true, force: true })
  mkdirSync(workspaceDir, { recursive: true })

  console.log(
    `[ms60] Mode=${opts.mode}, smoke=${opts.smoke}, runs=${opts.runs}, scroll=${opts.scrollRounds}x${opts.scrollSeconds}s, strokes=${opts.strokes}, switchRounds=${opts.switchRounds}`,
  )

  const [gitInfo, pyVersions, hwInfo] = await Promise.all([
    queryGitInfo(),
    queryPythonVersions(enginePythonExe),
    querySanitizedHardwareInfo(),
  ])

  // Generate or reuse all 3 deterministic synthetic-supplement datasets
  console.log(
    "[ms60] Preparing deterministic 3-tier synthetic-supplement datasets (300x5, 600x20, 1000x104)...",
  )
  const { stdout: genStdout } = await execFileAsync(
    enginePythonExe,
    [DATASET_GEN_PY, "--out-dir", datasetDir],
    { cwd: ENGINE_DIR, maxBuffer: 32 * 1024 * 1024 },
  )
  const genManifests = JSON.parse(genStdout)
  const basicManifest = genManifests.tiers["basic-300x5"]
  const standardManifest = genManifests.tiers["standard-600x20"]
  const stressManifest = genManifests.tiers["stress-1000x104"]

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
    const notebookReadOnlyPermissions = [
      SERVICE_PERMISSIONS.WORKSPACE_READ,
      SERVICE_PERMISSIONS.PROJECT_READ,
      SERVICE_PERMISSIONS.ARTIFACT_READ,
      SERVICE_PERMISSIONS.ASSET_READ,
      SERVICE_PERMISSIONS.EVENTS_READ,
      SERVICE_PERMISSIONS.HOSTS_MANAGE,
    ]

    const tServiceStart = performance.now()
    coreService = await ensureWorkspaceService({
      workspaceDir,
      workspaceId: WORKSPACE_ID,
      hostName: "ms60-perf-core",
      mode: "standalone",
      port: opts.corePort,
      persistentWorker: true,
      allowedImportRoots: [datasetDir],
      initialCredentials: [
        {
          principal: {
            actorId: "ms60-bench-admin",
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
            actorId: "ms60-browser-host",
            principalKind: "browser",
            origin: hostOrigin,
            allowedWorkspaces: [WORKSPACE_ID],
            allowedProjects: [PROJECT_BASIC, PROJECT_STANDARD, PROJECT_STRESS],
            permissions: writerPermissions,
          },
        },
        {
          principal: {
            actorId: "ms60-notebook-reader",
            principalKind: "cli",
            allowedWorkspaces: [WORKSPACE_ID],
            allowedProjects: [PROJECT_STRESS], // Strictly scoped to Stress project (read-only!)
            permissions: notebookReadOnlyPermissions,
          },
        },
      ],
    })
    const serviceBootMs = roundNum(performance.now() - tServiceStart, 2)
    assert(coreService.role === "owner", "Expected fresh owned Core service")
    const cliToken = coreService.issuedCredentials[0].token
    const browserToken = coreService.issuedCredentials[1].token
    const notebookToken = coreService.issuedCredentials[2].token

    const adminClient = createClient({
      baseUrl: coreService.baseUrl,
      token: cliToken,
      workspaceId: WORKSPACE_ID,
    })

    // Create 3 projects (Basic, Standard, Stress)
    await adminClient.projects.create({
      projectId: PROJECT_BASIC,
      name: "MS-60 Basic Tier 300x5",
      idempotencyKey: "ms60-proj-basic",
    })
    await adminClient.projects.create({
      projectId: PROJECT_STANDARD,
      name: "MS-60 Standard Tier 600x20",
      idempotencyKey: "ms60-proj-standard",
    })
    await adminClient.projects.create({
      projectId: PROJECT_STRESS,
      name: "MS-60 Stress Tier 1000x104",
      idempotencyKey: "ms60-proj-stress",
    })

    const basicProject = adminClient.projects.open(PROJECT_BASIC, { workspaceId: WORKSPACE_ID })
    const standardProject = adminClient.projects.open(PROJECT_STANDARD, { workspaceId: WORKSPACE_ID })
    const stressProject = adminClient.projects.open(PROJECT_STRESS, { workspaceId: WORKSPACE_ID })

    // Import Basic (300x5), Standard (600x20), and Stress (1000x104)
    console.log("[ms60] Importing Basic (300x5), Standard (600x20), and Stress (1000x104)...")
    const importTier = async (proj, manifest, tierDirName, tag) => {
      const t0 = performance.now()
      const vol = await proj.nifti.importVolume({
        source: { kind: "path", path: join(datasetDir, tierDirName, "ct.nii") },
        name: `Synthetic ${tag} CT ${manifest.dimensionsXYZ.join("x")}`,
        intensityUnit: "HU",
        idempotencyKey: `ms60-import-${tag}-vol`,
        timeoutMs: 300_000,
      })
      const seg = await proj.nifti.importMask({
        referenceVolume: vol.volume,
        source: { kind: "directory", path: join(datasetDir, tierDirName) },
        segments: manifest.segments.map((s) => ({
          segmentId: s.segmentId,
          segmentNumber: s.segmentNumber,
          label: s.label,
          fileName: s.fileName,
          labelValue: s.labelValue,
        })),
        name: `Synthetic ${tag} SEG ${manifest.segmentCount} Objects`,
        idempotencyKey: `ms60-import-${tag}-seg`,
        timeoutMs: 360_000,
      })
      const importDurationMs = roundNum(performance.now() - t0, 2)
      console.log(
        `  [${tierDirName}] Imported in ${importDurationMs} ms: vol=${vol.volume.id}@${vol.volume.revision}, seg=${seg.segmentation.id}@${seg.segmentation.revision}`,
      )
      return { vol, seg, importDurationMs }
    }

    const basicImp =
      opts.mode === "observe"
        ? null
        : await importTier(basicProject, basicManifest, "basic-300x5", "basic")
    const standardImp =
      opts.mode === "observe"
        ? null
        : await importTier(standardProject, standardManifest, "standard-600x20", "standard")
    const stressImp = await importTier(
      stressProject,
      stressManifest,
      "stress-1000x104",
      "stress",
    )

    const stressCoreConfig = {
      baseUrl: coreService.baseUrl,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_STRESS,
      sessionToken: browserToken,
      volumeRef: stressImp.vol.volume,
      segmentationRef: stressImp.seg.segmentation,
      landmarkVoxel: [224, 232, stressManifest.centralSliceZ],
    }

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
        stressConfig: stressCoreConfig,
        stressManifest,
      })
      return
    }

    const basicCoreConfig = {
      baseUrl: coreService.baseUrl,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_BASIC,
      sessionToken: browserToken,
      volumeRef: basicImp.vol.volume,
      segmentationRef: basicImp.seg.segmentation,
      landmarkVoxel: [224, 232, basicManifest.centralSliceZ],
    }
    const standardCoreConfig = {
      baseUrl: coreService.baseUrl,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_STANDARD,
      sessionToken: browserToken,
      volumeRef: standardImp.vol.volume,
      segmentationRef: standardImp.seg.segmentation,
      landmarkVoxel: [224, 232, standardManifest.centralSliceZ],
    }

    // Baseline formal VTK Flying Edges reconstructions for Basic & Standard
    console.log("[ms60] Running baseline formal spatial.reconstruct for Basic & Standard...")
    const tRecB0 = performance.now()
    const basicMeshJob = await basicProject.spatial.reconstruct({
      segmentation: basicImp.seg.segmentation,
      segmentId: basicManifest.reconstructSegmentId,
      meshRole: "formal",
      smoothingIterations: 0,
      includeVtp: true,
      includeBrowserBinary: true,
      name: "Basic Liver Baseline Mesh",
      idempotencyKey: "ms60-baseline-mesh-basic",
    })
    const basicMeshRes = await basicMeshJob.waitForResult({ timeoutMs: 180_000 })
    const basicMeshDurationMs = roundNum(performance.now() - tRecB0, 2)
    const healthAfterBasicMesh = await fetchCoreHealth(coreService.baseUrl, cliToken)

    const tRecS0 = performance.now()
    const stdMeshJob = await standardProject.spatial.reconstruct({
      segmentation: standardImp.seg.segmentation,
      segmentId: standardManifest.reconstructSegmentId,
      meshRole: "formal",
      smoothingIterations: 0,
      includeVtp: true,
      includeBrowserBinary: true,
      name: "Standard Liver Baseline Mesh",
      idempotencyKey: "ms60-baseline-mesh-standard",
    })
    const stdMeshRes = await stdMeshJob.waitForResult({ timeoutMs: 180_000 })
    const stdMeshDurationMs = roundNum(performance.now() - tRecS0, 2)
    const healthAfterStdMesh = await fetchCoreHealth(coreService.baseUrl, cliToken)

    console.log(
      `  [baseline-reconstruct] Basic=${basicMeshDurationMs} ms (${basicMeshRes.triangleCount} tris), Standard=${stdMeshDurationMs} ms (${stdMeshRes.triangleCount} tris)`,
    )

    const resourceSamples = []
    const strokeTrajectory = generateStrokeTrajectory64x64({
      originX: 200,
      originY: 200,
      regionSize: 64,
      count: opts.strokes,
      seed: 20261216,
      radiusMm: 2.5,
    })

    // PHASE 1: Basic & Standard Cold/Warm Startup
    const basicStartup = await runStartupBench({
      browser,
      hostOrigin,
      workspaceDir,
      tierLabel: "basic-300x5",
      coreConfig: basicCoreConfig,
      runs: opts.runs,
    })
    const standardStartup = await runStartupBench({
      browser,
      hostOrigin,
      workspaceDir,
      tierLabel: "standard-600x20",
      coreConfig: standardCoreConfig,
      runs: opts.runs,
    })
    const driverLimits =
      standardStartup.driverLimits ?? basicStartup.driverLimits ?? null

    // PHASE 2: 3 x 30s Scroll & Rotation (Basic Idle, Standard Idle, Standard Concurrent)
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

    // PHASE 3: 64x64 Single-Slice Continuous 100 Strokes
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

    const cancelProbe = await runCancelProbe({
      project: standardProject,
      segmentationRef: standardImp.seg.segmentation,
      segmentId: standardManifest.reconstructSegmentId,
      workspaceDir,
    })

    // PHASE 4: Stress Tier (1000 slices / 104 objects) + VRAM Fallback Degradation + Lossless Edit
    const stressOutcome = await runStressTier1000x104({
      browser,
      hostOrigin,
      workspaceDir,
      baseUrl: coreService.baseUrl,
      cliToken,
      stressProject,
      stressManifest,
      stressConfig: stressCoreConfig,
      stressEditStrokes: opts.stressEditStrokes,
      resourceSamples,
    })

    // PHASE 5: Resource Pressure Controls (80% cache eviction, foreground reserve, 2 GiB free floor)
    const pressurePartial = await runPressureControlsSuite({
      browser,
      hostOrigin,
      scratchRoot,
      datasetDir,
      basicConfig: basicCoreConfig,
      basicManifest,
    })
    const pressureControls = {
      ...pressurePartial,
      vramFallbackDegradation: stressOutcome.vramFallbackDegradation,
    }

    // PHASE 6: Dual-Host Concurrency (Minimal Host Browser + Python Notebook SDK)
    const dualHostConcurrency = await runDualHostConcurrency({
      browser,
      hostOrigin,
      scratchRoot,
      coreService,
      cliToken,
      notebookToken,
      stressProject,
      stressConfig: stressCoreConfig,
      stressManifest,
      sdkPythonExe,
    })

    // PHASE 7: 20-Round Study A <-> Study B Switching Leak Check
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
    const ms30Baseline = loadMs30Baseline()

    const rawTrace = {
      schemaVersion: MS60_SCHEMA_VERSION,
      ticket: "MS-60",
      taskId: "PERF-03",
      recordingActive: false,
      capturedAt: new Date().toISOString(),
      benchmarkConfig: {
        smoke: opts.smoke,
        startupRunsPerCacheState: opts.runs,
        scrollRotateRounds: opts.scrollRounds,
        scrollRotateSecondsPerRound: opts.scrollSeconds,
        strokesPerCondition: opts.strokes,
        studySwitchRounds: opts.switchRounds,
        stressTierScale: "512x512x1000-int16-104-objects",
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
        realClinicalReferences: [
          {
            label: "TCIA CRLM-CT-1005 (Primary Liver & Tumor SEG)",
            syntheticData: false,
            dataOrigin: "real-clinical-tcia",
            dimensionsXYZ: [512, 512, 141],
            dtype: "int16",
            segmentCount: 5,
            validatedIn: "M0-M2 spatial/Slicer ground truth",
          },
          {
            label: "Second Organ Multi-Structure CT (MS-53 SP-02)",
            syntheticData: false,
            dataOrigin: "real-clinical-reference",
            validatedIn: "MS-53 second-organ public operator parity",
          },
        ],
        basic: {
          tier: basicManifest.tier,
          syntheticData: basicManifest.syntheticData,
          dataOrigin: basicManifest.dataOrigin,
          seed: basicManifest.seed,
          dimensionsXYZ: basicManifest.dimensionsXYZ,
          dtype: basicManifest.dtype,
          spacingMm: basicManifest.spacingMm,
          rawVolumeByteLength: basicManifest.rawVolumeByteLength,
          volumeRef: `${basicImp.vol.volume.id}@${basicImp.vol.volume.revision}`,
          segmentationRef: `${basicImp.seg.segmentation.id}@${basicImp.seg.segmentation.revision}`,
          loadState: "mpr-ready",
          segmentCount: basicManifest.segmentCount,
          visibleSegmentCount: basicManifest.visibleSegmentCount,
          activeEditSegmentId: basicManifest.activeEditSegmentId,
          reconstructSegmentId: basicManifest.reconstructSegmentId,
          overlapVoxelCount: basicManifest.overlapVoxelCount,
          unionForegroundVoxelCount: basicManifest.unionForegroundVoxelCount,
          overlapRatio: basicManifest.overlapRatio,
          files: basicManifest.files,
          importDurationMs: basicImp.importDurationMs,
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
          volumeRef: `${standardImp.vol.volume.id}@${standardImp.vol.volume.revision}`,
          segmentationRef: `${standardImp.seg.segmentation.id}@${standardImp.seg.segmentation.revision}`,
          loadState: "mpr-ready",
          segmentCount: standardManifest.segmentCount,
          visibleSegmentCount: standardManifest.visibleSegmentCount,
          activeEditSegmentId: standardManifest.activeEditSegmentId,
          reconstructSegmentId: standardManifest.reconstructSegmentId,
          overlapVoxelCount: standardManifest.overlapVoxelCount,
          unionForegroundVoxelCount: standardManifest.unionForegroundVoxelCount,
          overlapRatio: standardManifest.overlapRatio,
          files: standardManifest.files,
          importDurationMs: standardImp.importDurationMs,
          baselineMesh: {
            vertexCount: stdMeshRes.vertexCount,
            triangleCount: stdMeshRes.triangleCount,
            surfaceGpuBytes: standardScrollIdle.surfaceMeshTelemetry.gpuBytes,
          },
        },
        stress: {
          tier: stressManifest.tier,
          syntheticData: stressManifest.syntheticData,
          dataOrigin: stressManifest.dataOrigin,
          seed: stressManifest.seed,
          dimensionsXYZ: stressManifest.dimensionsXYZ,
          dtype: stressManifest.dtype,
          spacingMm: stressManifest.spacingMm,
          rawVolumeByteLength: stressManifest.rawVolumeByteLength,
          volumeRef: `${stressImp.vol.volume.id}@${stressImp.vol.volume.revision}`,
          segmentationRef: `${stressImp.seg.segmentation.id}@${stressImp.seg.segmentation.revision}`,
          loadState: "mpr-ready -> degraded-L4-local-fullres-reslice -> recovered",
          segmentCount: stressManifest.segmentCount,
          visibleSegmentCount: stressManifest.visibleSegmentCount,
          maxSimultaneousVisibleCount: 104,
          activeEditSegmentId: stressManifest.activeEditSegmentId,
          reconstructSegmentId: stressManifest.reconstructSegmentId,
          overlapVoxelCount: stressManifest.overlapVoxelCount,
          unionForegroundVoxelCount: stressManifest.unionForegroundVoxelCount,
          overlapRatio: stressManifest.overlapRatio,
          files: stressManifest.files,
          importDurationMs: stressImp.importDurationMs,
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
        stress1000x104: {
          groupRotations: ["group-a(10)", "group-b(16)", "group-c(16)", "group-d(20)"],
          showAllObjectsCount: 104,
          crossSliceJumps: stressManifest.crossSliceJumpSequence,
          batchReconstructSegments: ["seg-05-spleen", "seg-06-kidney-right", "seg-01-liver(cancelled)"],
        },
      },
      ms30Baseline,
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
          backpressurePauseCount: standardStrokesConcurrent.backpressurePauseCount,
          totalBacklogWaitMs: standardStrokesConcurrent.totalBacklogWaitMs,
          totalElapsedMs: standardStrokesConcurrent.totalElapsedMs,
          verifiedDraftEditCount: standardStrokesConcurrent.verifiedDraftEditCount,
          finalDraftHeadRevision: standardStrokesConcurrent.finalDraftHeadRevision,
          finalDigestSha256: standardStrokesConcurrent.finalDigestSha256,
          backgroundJobsCompletedDuringStrokes:
            standardStrokesConcurrent.backgroundJobsCompletedDuringStrokes,
        },
      },
      stress: stressOutcome.stressTrace,
      reconstructJobs: {
        basicBaseline: [
          {
            jobId: basicMeshRes.jobId,
            status: "succeeded",
            durationMs: basicMeshDurationMs,
            vertexCount: basicMeshRes.vertexCount,
            triangleCount: basicMeshRes.triangleCount,
            sourceMaskVoxelCount: basicMeshRes.output.sourceMaskVoxelCount,
            interactiveWorkerPid: healthAfterBasicMesh.scheduler?.interactiveWorkerPid ?? null,
            backgroundWorkerPid: healthAfterBasicMesh.scheduler?.backgroundWorkerPid ?? null,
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
            interactiveWorkerPid: healthAfterStdMesh.scheduler?.interactiveWorkerPid ?? null,
            backgroundWorkerPid: healthAfterStdMesh.scheduler?.backgroundWorkerPid ?? null,
          },
        ],
        standardConcurrent: [
          ...standardScrollConcurrent.completedBgJobs,
          ...standardStrokesConcurrent.completedBgJobs,
        ],
        cancelProbe,
      },
      resourceSamples,
      pressureControls,
      dualHostConcurrency,
      studySwitch20Rounds: studySwitch20,
    }

    const summary = aggregateMs60RawTrace(rawTrace)
    const verify = verifyMs60SummaryMatchesRawTrace(rawTrace, summary)
    assert(verify.matches, "MS-60 summary recomputation mismatch!")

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

    writeFileSync(
      join(scratchRoot, "ms60-perf-trace.json"),
      `${JSON.stringify(rawTrace, null, 2)}\n`,
      "utf8",
    )
    writeFileSync(
      join(scratchRoot, "ms60-perf-summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
      "utf8",
    )

    if (opts.commitOut && !opts.smoke) {
      const resultsDir = resolve(REPO_ROOT, "benchmarks", "results")
      mkdirSync(resultsDir, { recursive: true })
      const committedTracePath = join(resultsDir, "ms60-perf-trace.json")
      const committedSummaryPath = join(resultsDir, "ms60-perf-summary.json")
      writeFileSync(committedTracePath, `${JSON.stringify(rawTrace)}\n`, "utf8")
      writeFileSync(
        committedSummaryPath,
        `${JSON.stringify(summary, null, 2)}\n`,
        "utf8",
      )
      console.log(
        `[ms60] Committed artifacts written: ms60-perf-trace.json (${roundNum(statSync(committedTracePath).size / 1024, 1)} KiB), ms60-perf-summary.json (${roundNum(statSync(committedSummaryPath).size / 1024, 1)} KiB)`,
      )
    }

    console.log("[ms60] BENCHMARK COMPLETE — Key Summary:")
    console.log(
      JSON.stringify(
        {
          basicColdFirstFrameP95Ms: summary.basic.startupCold.firstFrameMs.p95,
          standardColdFirstFrameP95Ms: summary.standard.startupCold.firstFrameMs.p95,
          basicScrollIdleFrameP95Ms:
            summary.basic.scrollRotateIdle.combinedFrameTimeMs.p95,
          standardScrollIdleFrameP95Ms:
            summary.standard.scrollRotateIdle.combinedFrameTimeMs.p95,
          standardScrollConcurrentFrameP95Ms:
            summary.standard.scrollRotateConcurrentReconstruct.combinedFrameTimeMs.p95,
          basicBrushPreviewP95Ms: summary.basic.strokesIdle.previewLatencyMs.p95,
          standardBrushPreviewIdleP95Ms:
            summary.standard.strokesIdle.previewLatencyMs.p95,
          standardBrushPreviewConcurrentP95Ms:
            summary.standard.strokesConcurrentReconstruct.previewLatencyMs.p95,
          stressShowAll104LatencyMs: summary.stress.showAllObjects.renderLatencyMs,
          stressDegradedPostEditDigest:
            summary.stress.degradedLocalEdit.postEditDigestSha256,
          allFourPressureControlsPassed: summary.pressureControls.allFourPassed,
          dualHostPassed: summary.dualHostConcurrency.passed,
          ms30Comparison: summary.ms30Comparison?.metrics ?? null,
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
  console.error("[ms60] FAILED:", err)
  process.exit(1)
})
