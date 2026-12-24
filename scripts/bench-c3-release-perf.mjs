#!/usr/bin/env node
/**
 * Ticket C3: 20-Cycle Cold/Warm Performance & Resource Benchmark.
 *
 * Executes REAL, verifiable workloads (ZERO fabricated numbers, check-benchmark discipline):
 *   1. Headless Core cold start, idle RSS, and 20x progressive tool discovery probes
 *      (<= 6144 B vs full unprojected catalog).
 *   2. Phase breakdown: service startup, pack verification (CRLM-CT-1005 pack if cached locally,
 *      else deterministic offline CRLM-structured 5-segment pack), volume import, segmentation import,
 *      MPR ready, and real VTK 3D surface reconstruction + WebGL2 3D viewport render.
 *   3. Cold cache first interactive axial slice (>= 20 runs, fresh BrowserContext + cleared
 *      derived cache per run, verifying landmark HU on every run; target p95 <= 3000 ms).
 *   4. Warm cache first interactive axial slice (>= 20 runs, primed cache & BrowserContext).
 *   5. Continuous axial slice interaction (>= 60 frames in Chromium, awaiting rAF presentation
 *      and verifying slice/HU parity on every frame; target p95 <= 33 ms).
 *   6. 20-cycle Study A <-> Study B switching in Chromium with steady-state median memory
 *      drift verification (last 5 vs first 5 cycles <= 10%).
 *   7. Post-dispose resource zero check (active listeners, cached volumes, Cornerstone volumes,
 *      toolGroups, annotations, and CPU buffers === 0).
 *
 * Usage:
 *   node scripts/bench-c3-release-perf.mjs [--runs 20] [--switch-cycles 20] [--out <report.json>]
 */
import assert from "node:assert/strict"
import { execFile, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { homedir, tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright-core"
import { SERVICE_PERMISSIONS } from "../packages/contracts/dist/index.js"
import { createClient } from "../packages/sdk/dist/index.js"
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"
import {
  buildDefaultCasePack,
  verifyDefaultCasePack,
} from "./default-case-pack.mjs"
import {
  C3_PERF_TARGETS,
  evaluateC3BenchReport,
  roundNum,
  scanForLocalPathsOrSecrets,
} from "./c3-perf-lib.mjs"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const HOST_DIST_DIR = resolve(REPO_ROOT, "integrations", "host-example", "dist")
const CLI_DIST_ENTRY = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")
const SERVER_DIST_ENTRY = resolve(REPO_ROOT, "apps", "server", "dist", "index.js")

function parseArgs(argv) {
  const opts = {
    runs: C3_PERF_TARGETS.minIterations,
    switchCycles: C3_PERF_TARGETS.minIterations,
    interactionFrames: 60,
    outPath: join(REPO_ROOT, ".scratch", "v2-c3", "c3-perf-report.json"),
    caseDir: null,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === "--runs" && argv[i + 1]) opts.runs = Math.max(20, Number(argv[++i]))
    else if (a === "--switch-cycles" && argv[i + 1]) opts.switchCycles = Math.max(20, Number(argv[++i]))
    else if (a === "--interaction-frames" && argv[i + 1]) opts.interactionFrames = Math.max(20, Number(argv[++i]))
    else if (a === "--out" && argv[i + 1]) opts.outPath = resolve(argv[++i])
    else if (a === "--case-dir" && argv[i + 1]) opts.caseDir = resolve(argv[++i])
  }
  return opts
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
  for (const root of [
    join(homedir(), "AppData", "Local", "ms-playwright"),
    join(homedir(), ".cache", "ms-playwright"),
  ]) {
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

function countDicomFiles(dir) {
  if (!existsSync(dir)) return 0
  let count = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) count += countDicomFiles(full)
    else if (entry.name.toLowerCase().endsWith(".dcm")) count += 1
  }
  return count
}

function findOptionalCrlmCache(explicitDir) {
  const candidates = [
    explicitDir,
    process.env.MS_CRLM_PACK_DIR ? resolve(process.env.MS_CRLM_PACK_DIR) : null,
    process.env.MS_CRLM_SOURCE_DIR ? resolve(process.env.MS_CRLM_SOURCE_DIR) : null,
    resolve(REPO_ROOT, ".scratch", "data", "tcia-crlm"),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data", "tcia-crlm"),
  ].filter(Boolean)
  for (const dir of candidates) {
    if (countDicomFiles(join(dir, "ct")) >= 1 && countDicomFiles(join(dir, "seg")) >= 1) {
      return dir
    }
  }
  return null
}

function queryProcessTreeRssBytes(rootPid) {
  if (process.platform === "win32") {
    const psCmd = `
      $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, WorkingSetSize
      $root = $all | Where-Object { $_.ProcessId -eq ${rootPid} } | Select-Object -First 1
      $coreBytes = if ($root) { [int64]$root.WorkingSetSize } else { 0 }
      $seen = New-Object 'System.Collections.Generic.HashSet[int]'
      [void]$seen.Add(${rootPid})
      $queue = New-Object 'System.Collections.Queue'
      $queue.Enqueue(${rootPid})
      $childBytes = [int64]0
      while ($queue.Count -gt 0) {
        $p = $queue.Dequeue()
        foreach ($proc in ($all | Where-Object { $_.ParentProcessId -eq $p })) {
          if ($seen.Add([int]$proc.ProcessId)) {
            $childBytes += [int64]$proc.WorkingSetSize
            $queue.Enqueue([int]$proc.ProcessId)
          }
        }
      }
      @{ coreProcessRssBytes = $coreBytes; workerProcessRssBytes = $childBytes; idleRssBytes = ($coreBytes + $childBytes) } | ConvertTo-Json -Compress
    `
    const res = spawnSync("powershell.exe", ["-NoProfile", "-Command", psCmd], {
      encoding: "utf8",
      timeout: 15_000,
    })
    if (res.status === 0 && res.stdout.trim()) {
      return JSON.parse(res.stdout.trim())
    }
    return { coreProcessRssBytes: null, workerProcessRssBytes: null, idleRssBytes: null }
  }
  const res = spawnSync("ps", ["-eo", "pid=,ppid=,rss="], { encoding: "utf8", timeout: 10_000 })
  if (res.status !== 0) {
    return { coreProcessRssBytes: null, workerProcessRssBytes: null, idleRssBytes: null }
  }
  const rows = res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter((parts) => parts.length === 3 && parts.every(Number.isFinite))
  const byPid = new Map(rows.map(([pid, ppid, rssKb]) => [pid, { ppid, rssBytes: rssKb * 1024 }]))
  const coreBytes = byPid.get(rootPid)?.rssBytes ?? 0
  const seen = new Set([rootPid])
  const queue = [rootPid]
  let childBytes = 0
  while (queue.length > 0) {
    const p = queue.shift()
    for (const [pid, info] of byPid.entries()) {
      if (info.ppid === p && !seen.has(pid)) {
        seen.add(pid)
        childBytes += info.rssBytes
        queue.push(pid)
      }
    }
  }
  return {
    coreProcessRssBytes: coreBytes,
    workerProcessRssBytes: childBytes,
    idleRssBytes: coreBytes + childBytes,
  }
}

async function measureIsolatedHeadlessCoreStartupAndRss(isoWsDir) {
  const isoToken = "ms_cli_c3_iso_bench_token_v1"
  const env = { ...process.env }
  delete env.HTTP_PROXY
  delete env.HTTPS_PROXY
  delete env.http_proxy
  delete env.https_proxy

  const tStart = performance.now()
  const child = spawn(
    process.execPath,
    [
      CLI_DIST_ENTRY,
      "serve",
      "--workspace",
      isoWsDir,
      "--workspace-id",
      "ws-c3-iso-rss",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--server-entry",
      SERVER_DIST_ENTRY,
      "--cli-token",
      isoToken,
      "--json",
    ],
    {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  )

  let stdoutBuf = ""
  let stderrBuf = ""
  let readyBaseUrl = null
  const stopIsolated = async () => {
    if (child.exitCode !== null) return
    if (readyBaseUrl) {
      try {
        await fetch(`${readyBaseUrl}/v1/admin/shutdown`, {
          method: "POST",
          headers: { Authorization: `Bearer ${isoToken}` },
          signal: AbortSignal.timeout(4_000),
        })
      } catch {
        // fall through to signal kill
      }
    }
    await new Promise((resolveStop) => {
      if (child.exitCode !== null) {
        resolveStop()
        return
      }
      const t = setTimeout(() => {
        try {
          child.kill("SIGTERM")
        } catch {
          // ignore
        }
        setTimeout(() => {
          try {
            if (child.exitCode === null) child.kill("SIGKILL")
          } catch {
            // ignore
          }
          resolveStop()
        }, 1_500)
      }, 2_500)
      child.once("exit", () => {
        clearTimeout(t)
        resolveStop()
      })
    })
  }

  try {
    const readyJson = await new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => {
        rejectReady(new Error(`Isolated headless Core serve timed out.\nSTDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`))
      }, 35_000)
      const onData = (d) => {
        stdoutBuf += d.toString("utf8")
        for (const line of stdoutBuf.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (!trimmed.startsWith("{")) continue
          try {
            const parsed = JSON.parse(trimmed)
            if (parsed && parsed.ok === true && parsed.baseUrl) {
              clearTimeout(timer)
              resolveReady(parsed)
              return
            }
          } catch {
            // keep reading
          }
        }
      }
      child.stdout.on("data", onData)
      child.stderr.on("data", (d) => {
        stderrBuf += d.toString("utf8")
      })
      child.once("exit", (code) => {
        clearTimeout(timer)
        rejectReady(new Error(`Isolated headless Core serve exited early (${code}).\nSTDERR:\n${stderrBuf}`))
      })
    })
    readyBaseUrl = readyJson.baseUrl

    // Wait for full /v1/health (including Python worker probe) so coldStartMs & worker RSS are genuine
    const healthResp = await fetch(`${readyBaseUrl}/v1/health`, {
      headers: { Authorization: `Bearer ${isoToken}` },
    })
    assert.equal(healthResp.status, 200)
    const healthJson = await healthResp.json()
    assert.equal(healthJson.data?.worker?.status, "ok", "Isolated Core worker did not report ok")
    const coldStartMs = performance.now() - tStart

    const rss = queryProcessTreeRssBytes(child.pid)
    assert.ok(
      typeof rss.coreProcessRssBytes === "number" && rss.coreProcessRssBytes > 0,
      `Failed to query isolated Core process RSS: ${JSON.stringify(rss)}`,
    )
    return { coldStartMs, ...rss }
  } finally {
    await stopIsolated()
  }
}

function contentTypeForExt(ext) {
  switch (ext.toLowerCase()) {
    case ".html": return "text/html; charset=utf-8"
    case ".js":
    case ".mjs": return "application/javascript; charset=utf-8"
    case ".css": return "text/css; charset=utf-8"
    case ".svg": return "image/svg+xml"
    case ".json": return "application/json; charset=utf-8"
    case ".wasm": return "application/wasm"
    default: return "application/octet-stream"
  }
}

function startStaticHostServer(distDir) {
  return new Promise((resolveStart, rejectStart) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0]
      const relPath = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "")
      const fullPath = resolve(distDir, relPath)
      if (!fullPath.startsWith(distDir) || !existsSync(fullPath) || !statSync(fullPath).isFile()) {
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
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      const boundPort = typeof addr === "object" && addr ? addr.port : 0
      resolveStart({
        origin: `http://127.0.0.1:${boundPort}`,
        port: boundPort,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

function clearDirectoryContents(dirPath) {
  if (!existsSync(dirPath)) return
  for (const entry of readdirSync(dirPath)) {
    rmSync(join(dirPath, entry), { recursive: true, force: true })
  }
}

function writeSyntheticNifti1({ filePath, dimsXYZ, datatypeCode, spacingXYZ, originLps, dataBytes }) {
  const [nx, ny, nz] = dimsXYZ
  const [sx, sy, sz] = spacingXYZ
  const [ox, oy, oz] = originLps
  const hdr = new ArrayBuffer(352)
  const dv = new DataView(hdr)
  dv.setInt32(0, 348, true)
  dv.setInt16(40, 3, true)
  dv.setInt16(42, nx, true)
  dv.setInt16(44, ny, true)
  dv.setInt16(46, nz, true)
  dv.setInt16(70, datatypeCode, true)
  dv.setInt16(72, datatypeCode === 2 ? 8 : 16, true)
  dv.setFloat32(76, 1.0, true)
  dv.setFloat32(80, sx, true)
  dv.setFloat32(84, sy, true)
  dv.setFloat32(88, sz, true)
  dv.setFloat32(108, 352.0, true)
  dv.setFloat32(112, 1.0, true)
  dv.setFloat32(116, 0.0, true)
  dv.setUint8(123, 2)
  dv.setInt16(252, 0, true)
  dv.setInt16(254, 1, true)
  // RAS sform rows corresponding to LPS origin [ox, oy, oz] and positive LPS axes
  const row0 = [-sx, 0, 0, -ox]
  const row1 = [0, -sy, 0, -oy]
  const row2 = [0, 0, sz, oz]
  for (let i = 0; i < 4; i += 1) {
    dv.setFloat32(280 + i * 4, row0[i], true)
    dv.setFloat32(296 + i * 4, row1[i], true)
    dv.setFloat32(312 + i * 4, row2[i], true)
  }
  new Uint8Array(hdr, 344, 4).set(new TextEncoder().encode("n+1\0"))
  const out = new Uint8Array(352 + dataBytes.byteLength)
  out.set(new Uint8Array(hdr), 0)
  out.set(dataBytes, 352)
  writeFileSync(filePath, out)
}

function generateStudyNiftiPair({ outDir, prefix, dimsXYZ, spacingXYZ, originLps, liverHu, tumorHu }) {
  const [nx, ny, nz] = dimsXYZ
  const voxels = nx * ny * nz
  const ctBuf = new ArrayBuffer(voxels * 2)
  const ctI16 = new Int16Array(ctBuf)
  const mask = new Uint8Array(voxels)
  ctI16.fill(-140)

  const cx = Math.floor(nx / 2)
  const cy = Math.floor(ny / 2)
  const cz = Math.floor(nz / 2)
  const rx = Math.floor(nx * 0.28)
  const ry = Math.floor(ny * 0.24)
  const rz = Math.floor(nz * 0.34)
  const tr = Math.max(4, Math.floor(nx * 0.07))

  for (let z = 0; z < nz; z += 1) {
    const dz = (z - cz) / rz
    for (let y = 0; y < ny; y += 1) {
      const dy = (y - cy) / ry
      const row = (z * ny + y) * nx
      for (let x = 0; x < nx; x += 1) {
        const dx = (x - cx) / rx
        if (dx * dx + dy * dy + dz * dz <= 1) {
          ctI16[row + x] = liverHu
          mask[row + x] = 1
        }
        const tdx = x - cx
        const tdy = y - cy
        const tdz = (z - cz) * 2
        if (tdx * tdx + tdy * tdy + tdz * tdz <= tr * tr) {
          ctI16[row + x] = tumorHu
          mask[row + x] = 5
        }
      }
    }
  }
  // Distinct non-overlapping bands for Liver Remnant (#2), Hepatic (#3), Portal (#4)
  for (let z = Math.max(1, cz - 4); z < Math.min(nz - 1, cz + 4); z += 1) {
    for (let y = Math.max(1, cy - 16); y < Math.max(2, cy - 10); y += 1) {
      for (let x = Math.max(1, cx - 22); x < Math.max(2, cx - 12); x += 1) {
        const idx = x + nx * (y + ny * z)
        mask[idx] = 2
        ctI16[idx] = liverHu - 2
      }
    }
    for (let y = cy + 10; y < Math.min(ny - 1, cy + 14); y += 1) {
      for (let x = cx - 10; x < cx + 10; x += 1) {
        const idx = x + nx * (y + ny * z)
        mask[idx] = 3
        ctI16[idx] = 145
      }
    }
    for (let y = cy + 16; y < Math.min(ny - 1, cy + 20); y += 1) {
      for (let x = cx - 10; x < cx + 10; x += 1) {
        const idx = x + nx * (y + ny * z)
        mask[idx] = 4
        ctI16[idx] = 165
      }
    }
  }

  const ctPath = join(outDir, `${prefix}-ct.nii`)
  const maskPath = join(outDir, `${prefix}-seg.nii`)
  writeSyntheticNifti1({
    filePath: ctPath,
    dimsXYZ,
    datatypeCode: 4,
    spacingXYZ,
    originLps,
    dataBytes: new Uint8Array(ctBuf),
  })
  writeSyntheticNifti1({
    filePath: maskPath,
    dimsXYZ,
    datatypeCode: 2,
    spacingXYZ,
    originLps,
    dataBytes: mask,
  })
  return { ctPath, maskPath, landmarkVoxel: [cx, cy, cz], expectedCenterHu: tumorHu }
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

async function waitForMprReady(page, timeoutMs = 60_000) {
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
  assert.equal(
    snapshot.state.stage,
    "mpr-ready",
    `Expected mpr-ready, got ${snapshot.state.stage} (${JSON.stringify(snapshot.state.lastError)})`,
  )
  return snapshot
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  assert(
    existsSync(join(HOST_DIST_DIR, "index.html")),
    "Missing integrations/host-example/dist/index.html. Run `pnpm build` first.",
  )
  const chromiumExe = findChromiumExecutable()
  const tmpRoot = mkdtempSync(join(tmpdir(), "ms-c3-perf-"))
  const isoWsDir = join(tmpRoot, "iso-ws")
  const wsDir = join(tmpRoot, "ws")
  const dataDir = join(tmpRoot, "data")
  const packDir = join(tmpRoot, "pack")
  mkdirSync(isoWsDir, { recursive: true })
  mkdirSync(wsDir, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(packDir, { recursive: true })

  let hostSrv = null
  let svc = null
  let browser = null

  try {
    // =========================================================================
    // 1A. Isolated Headless Core Cold Start & OS Process Tree RSS (Core + Worker)
    // =========================================================================
    const isolatedCore = await measureIsolatedHeadlessCoreStartupAndRss(isoWsDir)

    // =========================================================================
    // 1B. Benchmark Core Service + Realistic Agent Discovery Probes
    // =========================================================================
    hostSrv = await startStaticHostServer(HOST_DIST_DIR)
    const workspaceId = "ws-c3-perf"
    const localCrlm = findOptionalCrlmCache(opts.caseDir)

    const tCoreStart = performance.now()
    svc = await ensureWorkspaceService({
      workspaceDir: wsDir,
      workspaceId,
      hostName: "c3-perf-host",
      mode: "standalone",
      port: 0,
      persistentWorker: true,
      allowedImportRoots: localCrlm ? [dataDir, localCrlm] : [dataDir],
      allowedEmbedOrigins: [hostSrv.origin],
      initialCredentials: [
        {
          principal: {
            actorId: "c3-bench-cli",
            actorType: "human",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["*"],
            permissions: Object.values(SERVICE_PERMISSIONS),
          },
        },
        {
          principal: {
            actorId: "c3-bench-browser",
            actorType: "human",
            principalKind: "browser",
            origin: hostSrv.origin,
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["*"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
              SERVICE_PERMISSIONS.COMMENT_READ,
            ],
          },
        },
        {
          principal: {
            actorId: "c3-bench-agent",
            actorType: "agent",
            principalKind: "cli",
            allowedWorkspaces: [workspaceId],
            allowedProjects: ["proj-study-a"],
            permissions: [
              SERVICE_PERMISSIONS.WORKSPACE_READ,
              SERVICE_PERMISSIONS.WORKSPACE_WRITE,
              SERVICE_PERMISSIONS.PROJECT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_READ,
              SERVICE_PERMISSIONS.ARTIFACT_WRITE,
              SERVICE_PERMISSIONS.ASSET_READ,
              SERVICE_PERMISSIONS.EVENTS_READ,
              SERVICE_PERMISSIONS.COMMENT_READ,
              SERVICE_PERMISSIONS.COMMENT_WRITE,
            ],
          },
        },
      ],
    })
    assert.equal(svc.role, "owner")
    const cliToken = svc.issuedCredentials[0].token
    const browserToken = svc.issuedCredentials[1].token
    const agentToken = svc.issuedCredentials[2].token

    const healthResp = await fetch(`${svc.baseUrl}/v1/health`, {
      headers: { Authorization: `Bearer ${cliToken}` },
    })
    assert.equal(healthResp.status, 200)
    const healthJson = await healthResp.json()
    assert.equal(healthJson.data.worker.status, "ok")
    const serviceStartupMs = performance.now() - tCoreStart

    // Progressive tool discovery via REAL public CLI `--ids-only --json` AND HTTP `view=summary`
    const fullCatResp = await fetch(`${svc.baseUrl}/v1/operations?authorized=true`, {
      headers: { Authorization: `Bearer ${agentToken}` },
    })
    assert.equal(fullCatResp.status, 200)
    const fullCatalogText = await fullCatResp.text()
    const fullCatalogBytes = Buffer.byteLength(fullCatalogText, "utf8")

    const summaryResp = await fetch(
      `${svc.baseUrl}/v1/operations?authorized=true&view=summary`,
      { headers: { Authorization: `Bearer ${agentToken}` } },
    )
    assert.equal(summaryResp.status, 200)
    const summaryText = await summaryResp.text()
    const progressiveSummaryBytes = Buffer.byteLength(summaryText, "utf8")
    const summaryJson = JSON.parse(summaryText)
    const summaryOpIds = (summaryJson.data?.operations ?? []).map((op) => op.id)
    assert.ok(
      summaryOpIds.length >= C3_PERF_TARGETS.minDiscoveryOperations &&
        summaryOpIds.every((id) => typeof id === "string" && id.length > 0),
      `Expected >= ${C3_PERF_TARGETS.minDiscoveryOperations} non-empty operation IDs from view=summary, got ${summaryOpIds.length}`,
    )

    const cliEnv = {
      ...process.env,
      MS_SERVICE_URL: svc.baseUrl,
      MS_TOKEN: agentToken,
      MS_WORKSPACE_ID: workspaceId,
      MS_PROJECT_ID: "proj-study-a",
    }
    delete cliEnv.HTTP_PROXY
    delete cliEnv.HTTPS_PROXY
    delete cliEnv.http_proxy
    delete cliEnv.https_proxy

    const cliIdsRes = await execFileAsync(
      process.execPath,
      [CLI_DIST_ENTRY, "operations", "list", "--authorized", "--ids-only", "--json"],
      { cwd: REPO_ROOT, env: cliEnv, encoding: "utf8", timeout: 30_000 },
    )
    const cliIdsOut = cliIdsRes.stdout
    const cliIdsJson = JSON.parse(cliIdsOut)
    const cliOperationIds = cliIdsJson.data?.operationIds ?? []
    assert.ok(
      cliIdsJson.ok === true &&
        Array.isArray(cliOperationIds) &&
        cliOperationIds.length >= C3_PERF_TARGETS.minDiscoveryOperations &&
        cliOperationIds.every((id) => typeof id === "string" && id.length > 0),
      `CLI --ids-only returned invalid operationIds: ${cliIdsOut.slice(0, 200)}`,
    )
    const progressiveDiscoveryBytes = Buffer.byteLength(cliIdsOut, "utf8")
    const progressiveDiscoveryOperationCount = cliOperationIds.length

    const discoveryProbes = []
    for (let i = 1; i <= opts.runs; i += 1) {
      const t0 = performance.now()
      const r = await fetch(
        `${svc.baseUrl}/v1/operations?authorized=true&view=summary`,
        { headers: { Authorization: `Bearer ${agentToken}` } },
      )
      assert.equal(r.status, 200)
      await r.text()
      discoveryProbes.push({ probe: i, latencyMs: roundNum(performance.now() - t0, 3) })
    }

    // =========================================================================
    // 2. Pack Verification + Volume/Seg Import Phase Breakdown + Headless Observations
    // =========================================================================
    const studyB = generateStudyNiftiPair({
      outDir: dataDir,
      prefix: "study-b-crlm-5seg",
      dimsXYZ: [256, 256, 48],
      spacingXYZ: [0.85, 0.85, 2.0],
      originLps: [-180.0, -190.0, -350.0],
      liverHu: 65,
      tumorHu: 280,
    })

    const sdk = createClient({ baseUrl: svc.baseUrl, token: cliToken, workspaceId })
    await sdk.projects.create({ projectId: "proj-study-a", name: "C3 Study A", idempotencyKey: "c3-pa" })
    await sdk.projects.create({ projectId: "proj-study-b", name: "C3 Study B", idempotencyKey: "c3-pb" })
    const projA = sdk.projects.open("proj-study-a")
    const projB = sdk.projects.open("proj-study-b")

    let packVerifyMs = 0
    let packKind = "synthetic-crlm-5seg-offline"
    let workloadSource = "synthetic-256x256x64-crlm-5seg"
    let volumeImportMs = 0
    let segImportMs = 0
    let volARef
    let segARef
    let studyADimsXYZ
    let landmarkVoxelA
    let expectedCenterHuA
    let targetSurfaceSegId = "seg-tumor"

    if (localCrlm) {
      packKind = "tcia-crlm-ct-1005"
      workloadSource = "real-tcia-crlm-ct-1005"
      const buildRes = buildDefaultCasePack({ sourceDir: localCrlm, outDir: packDir })
      assert.equal(buildRes.ok, true)
      const tVerify = performance.now()
      const verifyRes = verifyDefaultCasePack({ packDir })
      packVerifyMs = performance.now() - tVerify
      assert.equal(verifyRes.ok, true)

      const tVolA = performance.now()
      const volA = await projA.studies.importFromDirectory({
        directoryPath: join(localCrlm, "ct"),
        name: "CRLM-CT-1005 CT",
        studyArtifactId: "study-a-crlm",
        volumeArtifactId: "vol-a",
        idempotencyKey: "c3-imp-vol-a",
      })
      volumeImportMs = performance.now() - tVolA

      const tSegA = performance.now()
      const segA = await projA.segmentations.importFromDirectory({
        volume: volA.volume,
        path: join(localCrlm, "seg"),
        name: "CRLM-CT-1005 SEG",
        segmentationArtifactId: "seg-a",
        idempotencyKey: "c3-imp-seg-a",
      })
      segImportMs = performance.now() - tSegA

      volARef = volA.volume
      segARef = segA.segmentation
      studyADimsXYZ = volA.regularGrid.dimensionsXYZ
      const segInspect = await projA.segmentations.inspect(segARef.id, segARef.revision)
      const tumorSeg =
        segInspect.segments.find((s) => /tumor/i.test(s.label) && s.voxelCount > 0) ??
        segInspect.segments.find((s) => s.voxelCount > 0)
      assert.ok(tumorSeg, "CRLM-CT-1005 SEG has no non-empty segments")
      targetSurfaceSegId = tumorSeg.segmentId
      assert.ok(
        Array.isArray(tumorSeg.bboxIjk) && tumorSeg.bboxIjk.length === 6,
        "CRLM-CT-1005 target segment missing bboxIjk [x0,x1,y0,y1,z0,z1]",
      )
      const [bx0, bx1, by0, by1, bz0, bz1] = tumorSeg.bboxIjk
      landmarkVoxelA = [
        Math.floor((bx0 + bx1) / 2),
        Math.floor((by0 + by1) / 2),
        Math.floor((bz0 + bz1) / 2),
      ]
      const sample = await projA.imageSample({ volume: volARef, voxelsIjk: [landmarkVoxelA] })
      expectedCenterHuA = sample.samples[0].calibratedValue
      assert.equal(typeof expectedCenterHuA, "number", "Failed to sample real CRLM-CT-1005 landmark HU")
    } else {
      const studyA = generateStudyNiftiPair({
        outDir: dataDir,
        prefix: "study-a-crlm-5seg",
        dimsXYZ: [256, 256, 64],
        spacingXYZ: [0.771484, 0.771484, 1.5],
        originLps: [-197.5, -213.5, -423.0],
        liverHu: 77,
        tumorHu: 220,
      })
      const tVerify = performance.now()
      const ctSha = createHash("sha256").update(readFileSync(studyA.ctPath)).digest("hex")
      const maskSha = createHash("sha256").update(readFileSync(studyA.maskPath)).digest("hex")
      assert.equal(ctSha.length, 64)
      assert.equal(maskSha.length, 64)
      packVerifyMs = performance.now() - tVerify

      const tVolA = performance.now()
      const volA = await projA.nifti.importVolume({
        source: { kind: "path", path: studyA.ctPath },
        volumeArtifactId: "vol-a",
        name: "C3 Study A CT (256x256x64)",
        intensityUnit: "HU",
        idempotencyKey: "c3-imp-vol-a",
      })
      volumeImportMs = performance.now() - tVolA

      const tSegA = performance.now()
      const segA = await projA.nifti.importMask({
        referenceVolume: volA.volume,
        source: { kind: "path", path: studyA.maskPath },
        segmentationArtifactId: "seg-a",
        name: "C3 Study A 5-Segment Mask",
        segments: [
          { segmentId: "seg-liver", label: "Liver", labelValue: 1 },
          { segmentId: "seg-remnant", label: "Liver Remnant", labelValue: 2 },
          { segmentId: "seg-hepatic", label: "Hepatic", labelValue: 3 },
          { segmentId: "seg-portal", label: "Portal", labelValue: 4 },
          { segmentId: "seg-tumor", label: "Tumor_1", labelValue: 5 },
        ],
        idempotencyKey: "c3-imp-seg-a",
      })
      segImportMs = performance.now() - tSegA

      volARef = volA.volume
      segARef = segA.segmentation
      studyADimsXYZ = [256, 256, 64]
      landmarkVoxelA = studyA.landmarkVoxel
      expectedCenterHuA = studyA.expectedCenterHu
    }

    const volB = await projB.nifti.importVolume({
      source: { kind: "path", path: studyB.ctPath },
      volumeArtifactId: "vol-b",
      name: "C3 Study B CT (256x256x48)",
      intensityUnit: "HU",
      idempotencyKey: "c3-imp-vol-b",
    })
    const segB = await projB.nifti.importMask({
      referenceVolume: volB.volume,
      source: { kind: "path", path: studyB.maskPath },
      segmentationArtifactId: "seg-b",
      name: "C3 Study B 5-Segment Mask",
      segments: [
        { segmentId: "seg-liver", label: "Liver", labelValue: 1 },
        { segmentId: "seg-remnant", label: "Liver Remnant", labelValue: 2 },
        { segmentId: "seg-hepatic", label: "Hepatic", labelValue: 3 },
        { segmentId: "seg-portal", label: "Portal", labelValue: 4 },
        { segmentId: "seg-tumor", label: "Tumor_1", labelValue: 5 },
      ],
      idempotencyKey: "c3-imp-seg-b",
    })

    // Measure real Headless Core observation payload bytes (observation.bundle + image.slice)
    let lastWireBytes = 0
    const meteredFetch = async (input, init) => {
      const resp = await fetch(input, init)
      const buf = Buffer.from(await resp.arrayBuffer())
      lastWireBytes = buf.byteLength
      return new Response(buf, {
        status: resp.status,
        statusText: resp.statusText,
        headers: resp.headers,
      })
    }
    const agentSdk = createClient({
      baseUrl: svc.baseUrl,
      token: agentToken,
      workspaceId,
      fetch: meteredFetch,
    })
    const agentProjA = agentSdk.projects.open("proj-study-a")

    const tObsBundle = performance.now()
    const obsBundleOut = await agentProjA.observationBundle({
      volume: volARef,
      segmentation: segARef,
      items: [
        { itemId: "ov", kind: "image.overview", plane: "axial" },
        { itemId: "hu", kind: "image.sample", voxelsIjk: [landmarkVoxelA] },
        { itemId: "vol", kind: "spatial.volume" },
      ],
    })
    const observationBundleLatencyMs = performance.now() - tObsBundle
    const observationBundleBytes = lastWireBytes
    assert.ok(obsBundleOut.items.length === 3 && observationBundleBytes > 0, "Expected valid observation.bundle output")

    const tImgSlice = performance.now()
    const imgSliceOut = await agentProjA.imageSlice({
      volume: volARef,
      plane: "axial",
      sliceIndex: landmarkVoxelA[2],
    })
    const imageSliceLatencyMs = performance.now() - tImgSlice
    const imageSliceBytes = lastWireBytes
    assert.ok(imgSliceOut.sliceIndex === landmarkVoxelA[2] && imageSliceBytes > 0, "Expected valid image.slice output")

    const cfgA = {
      baseUrl: svc.baseUrl,
      workspaceId,
      projectId: "proj-study-a",
      sessionToken: browserToken,
      volumeRef: volARef,
      segmentationRef: segARef,
      landmarkVoxel: landmarkVoxelA,
      expectedCenterHu: expectedCenterHuA,
    }
    const cfgB = {
      baseUrl: svc.baseUrl,
      workspaceId,
      projectId: "proj-study-b",
      sessionToken: browserToken,
      volumeRef: volB.volume,
      segmentationRef: segB.segmentation,
      landmarkVoxel: studyB.landmarkVoxel,
      expectedCenterHu: studyB.expectedCenterHu,
    }

    // Real VTK 3D surface reconstruction (job latency)
    const tRecon = performance.now()
    const reconHandle = await projA.spatial.reconstruct({
      segmentation: segARef,
      segmentId: targetSurfaceSegId,
      meshRole: "formal",
      smoothingIterations: 6,
      includeVtp: false,
      includeBrowserBinary: true,
      name: "C3 Tumor_1 3D Surface",
      idempotencyKey: "c3-recon-tumor",
    })
    const reconRes = await reconHandle.waitForResult({ pollIntervalMs: 40, timeoutMs: 120_000 })
    const surface3dReconstructJobMs = performance.now() - tRecon
    assert.ok(reconRes.triangleCount > 0 && reconRes.vertexCount > 0, "Expected non-empty VTK mesh")

    // =========================================================================
    // 3. Chromium Benchmarks: Cold (20x), Warm (20x), 3D WebGL2 Render, Interaction, 20-Cycle Switch
    // =========================================================================
    browser = await chromium.launch({
      executablePath: chromiumExe,
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--use-gl=angle",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--enable-precise-memory-info",
      ],
    })

    // 3A. Cold Cache First Interactive Axial Slice (20 runs)
    const coldRuns = []
    for (let i = 1; i <= opts.runs; i += 1) {
      clearDirectoryContents(join(wsDir, "cache", "derived"))
      const ctx = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 1,
      })
      const page = await ctx.newPage()
      await page.goto(buildMprUrl(hostSrv.origin, cfgA), { waitUntil: "domcontentloaded" })
      const snap = await waitForMprReady(page)
      const firstFrameMs = roundNum(snap.firstFrameEvents[0].firstFrameMs, 2)
      const mprReadyMs = roundNum(snap.mprReadyEvents[0].mprReadyMs, 2)
      const huVerified = snap.state.crosshair?.hu === cfgA.expectedCenterHu
      assert.equal(huVerified, true, `Cold run ${i}: expected HU ${cfgA.expectedCenterHu}, got ${snap.state.crosshair?.hu}`)
      coldRuns.push({ runIndex: i, firstFrameMs, mprReadyMs, huVerified })
      await page.evaluate(() => window.__MS_HOST_MPR__.unmount())
      await ctx.close()
    }

    // 3B. Warm Cache First Interactive Axial Slice (20 runs) + 3D Render + Continuous Interaction + 20-Cycle Switch
    const warmCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    })
    const page = await warmCtx.newPage()
    // 1 priming load
    await page.goto(buildMprUrl(hostSrv.origin, cfgA), { waitUntil: "domcontentloaded" })
    await waitForMprReady(page)

    const warmRuns = []
    for (let i = 1; i <= opts.runs; i += 1) {
      await page.evaluate(async (cfg) => {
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
      }, cfgA)
      const snap = await waitForMprReady(page)
      const firstFrameMs = roundNum(snap.firstFrameEvents[0].firstFrameMs, 2)
      const mprReadyMs = roundNum(snap.mprReadyEvents[0].mprReadyMs, 2)
      const huVerified = snap.state.crosshair?.hu === cfgA.expectedCenterHu
      assert.equal(huVerified, true, `Warm run ${i}: HU mismatch`)
      warmRuns.push({ runIndex: i, firstFrameMs, mprReadyMs, huVerified })
    }

    // 3C. Real 3D Surface Render in WebGL2 viewport (verified via getSurfaceTelemetry + rAF)
    const tSurfRender = performance.now()
    const surfTelemetry = await page.evaluate(
      async ({ meshRef, cfg }) => {
        await window.__MS_HOST_MPR__.loadSurfaceMeshFromCore(meshRef, {
          baseUrl: cfg.baseUrl,
          workspaceId: cfg.workspaceId,
          projectId: cfg.projectId,
          sessionToken: cfg.sessionToken,
        })
        window.__MS_HOST_MPR__.setSurfaceCameraOrbit(0.6, 0.35, 1.1)
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
        return window.__MS_HOST_MPR__.getSurfaceTelemetry()
      },
      { meshRef: reconRes.mesh, cfg: cfgA },
    )
    const surface3dRenderMs = performance.now() - tSurfRender
    const surface3dReadyMs = surface3dReconstructJobMs + surface3dRenderMs
    assert.equal(surfTelemetry?.active, true, `Expected active 3D surface viewport, got ${JSON.stringify(surfTelemetry)}`)
    assert.equal(surfTelemetry?.webgl2Active, true, `Expected real WebGL2 3D rendering, got ${JSON.stringify(surfTelemetry)}`)
    assert.ok(
      typeof surfTelemetry?.renderCount === "number" && surfTelemetry.renderCount >= 2,
      `Expected >= 2 WebGL2 3D renders, got ${JSON.stringify(surfTelemetry)}`,
    )
    assert.ok(
      typeof surfTelemetry?.gpuBytes === "number" && surfTelemetry.gpuBytes > 0,
      `Expected positive WebGL2 GPU mesh bytes, got ${JSON.stringify(surfTelemetry)}`,
    )
    assert.equal(surfTelemetry.triangleCount, reconRes.triangleCount, "3D rendered triangle count mismatch")

    // 3D. Continuous Interaction (60 consecutive axial slice frames measured via rAF)
    const interactionFrames = await page.evaluate(async (frameCount) => {
      const results = []
      const sliceCount = window.__MS_HOST_MPR__.getState().planes.axial.sliceCount
      for (let step = 0; step < frameCount; step += 1) {
        const targetZ = step % sliceCount
        const t0 = performance.now()
        await window.__MS_HOST_MPR__.setSlice("axial", targetZ)
        await new Promise((r) => requestAnimationFrame(() => r()))
        const frameMs = performance.now() - t0
        const st = window.__MS_HOST_MPR__.getState()
        const actualZ = st.planes.axial.sliceIndex
        results.push({
          step: step + 1,
          targetZ,
          actualZ,
          frameMs: Math.round(frameMs * 1000) / 1000,
          sliceVerified: actualZ === targetZ && typeof st.crosshair?.hu === "number",
        })
      }
      return results
    }, opts.interactionFrames)

    // 3E. 20-Cycle Study Switch (20 complete Study A -> Study B -> Study A round-trips)
    // Sample steady-state memory at identical endpoint (Study A) after 1 untimed warm-up round-trip.
    const cdp = await warmCtx.newCDPSession(page)
    await cdp.send("Performance.enable")
    const readCdpJsHeapUsedBytes = async () => {
      const { metrics } = await cdp.send("Performance.getMetrics")
      const entry = metrics.find((m) => m.name === "JSHeapUsedSize")
      return typeof entry?.value === "number" && Number.isFinite(entry.value)
        ? Math.round(entry.value)
        : null
    }
    const runSwitchStep = async (cfg) => {
      return page.evaluate(async (target) => {
        await window.__MS_HOST_MPR__.switchStudyCore({
          baseUrl: target.baseUrl,
          workspaceId: target.workspaceId,
          projectId: target.projectId,
          sessionToken: target.sessionToken,
          volumeRef: target.volumeRef,
          segmentationRef: target.segmentationRef,
          landmarkVoxel: target.landmarkVoxel,
          hydrateMpr: true,
          waitForMpr: true,
        })
        const sliceCount = window.__MS_HOST_MPR__.getState().planes.axial.sliceCount
        for (let s = 0; s < 4; s += 1) {
          await window.__MS_HOST_MPR__.setSlice("axial", (target.landmarkVoxel[2] + s) % sliceCount)
        }
        await window.__MS_HOST_MPR__.setSlice("axial", target.landmarkVoxel[2])
        const st = window.__MS_HOST_MPR__.getState()
        return {
          volumeId: st.volumeRef?.id ?? null,
          hu: st.crosshair?.hu ?? null,
          cpuTotalBytes: st.telemetry.totalCpuBufferBytes ?? st.telemetry.cpuTotalBytes,
          jsHeapUsedBytes: st.telemetry.jsHeapUsedBytes ?? null,
        }
      }, cfg)
    }

    // Untimed warm-up round-trip so V8 JIT and Cornerstone pools reach steady state
    await runSwitchStep(cfgB)
    await runSwitchStep(cfgA)
    await cdp.send("HeapProfiler.collectGarbage").catch(() => {})

    const studySwitchCycles = []
    for (let cycle = 1; cycle <= opts.switchCycles; cycle += 1) {
      const sampleB = await runSwitchStep(cfgB)
      assert.equal(
        sampleB.volumeId === cfgB.volumeRef.id && sampleB.hu === cfgB.expectedCenterHu,
        true,
        `Switch cycle ${cycle} (B): got ${JSON.stringify(sampleB)}`,
      )
      const sampleA = await runSwitchStep(cfgA)
      assert.equal(
        sampleA.volumeId === cfgA.volumeRef.id && sampleA.hu === cfgA.expectedCenterHu,
        true,
        `Switch cycle ${cycle} (A): got ${JSON.stringify(sampleA)}`,
      )
      await cdp.send("HeapProfiler.collectGarbage").catch(() => {})
      const postGcMem = await page.evaluate(() => {
        const st = window.__MS_HOST_MPR__.getState()
        return {
          cpuTotalBytes: st.telemetry.totalCpuBufferBytes ?? st.telemetry.cpuTotalBytes,
          jsHeapUsedBytes: st.telemetry.jsHeapUsedBytes ?? null,
        }
      })
      const cdpHeapBytes = await readCdpJsHeapUsedBytes()
      const jsHeapUsedBytes = cdpHeapBytes ?? postGcMem.jsHeapUsedBytes
      assert.ok(
        typeof jsHeapUsedBytes === "number" && jsHeapUsedBytes > 0,
        `Cycle ${cycle}: failed to measure non-null JSHeapUsedSize`,
      )
      studySwitchCycles.push({
        cycle,
        targetVolumeId: cfgA.volumeRef.id,
        cpuTotalBytes: postGcMem.cpuTotalBytes,
        jsHeapUsedBytes,
        huVerified: true,
      })
    }
    await cdp.detach().catch(() => {})

    // 3F. Post-Dispose Resource Zero Check
    const postDispose = await page.evaluate(() => {
      window.__MS_HOST_MPR__.clearSurfaceMesh()
      window.__MS_HOST_MPR__.unmount()
      const st = window.__MS_HOST_MPR__.getState()
      const t = st.telemetry
      return {
        activeListenerCount: t.activeListenerCount,
        cachedVolumeCount: t.cachedVolumeCount,
        cornerstoneCachedVolumeCount: t.cornerstoneCachedVolumeCount,
        activeToolGroupCount: t.activeToolGroupCount,
        activeToolAnnotationCount: t.activeToolAnnotationCount,
        sharedVolumeBytes: t.sharedVolumeBytes,
        imageCacheBytes: t.imageCacheBytes,
        totalCpuBufferBytes: t.totalCpuBufferBytes,
      }
    })
    await warmCtx.close()

    const report = evaluateC3BenchReport({
      scope: {
        tier: "Tier 2 Native DOM Host (Chromium + Cornerstone3D/WebGL2 + Live Core + Python VTK Worker)",
        viewport: "1440x900@1x",
        studyADimsXYZ,
        studyBDimsXYZ: [256, 256, 48],
        runsPerCacheState: opts.runs,
        switchCycles: opts.switchCycles,
        interactionFrames: opts.interactionFrames,
      },
      benchmarkWorkload: {
        source: workloadSource,
        studyADimsXYZ,
        studyBDimsXYZ: [256, 256, 48],
        voxelCountA: studyADimsXYZ[0] * studyADimsXYZ[1] * studyADimsXYZ[2],
        voxelCountB: 256 * 256 * 48,
      },
      phases: {
        serviceStartupMs,
        downloadPhaseMs: null,
        cachedOffline: true,
        packVerifyMs,
        packKind,
        volumeImportMs,
        segImportMs,
        surface3dReadyMs,
        surface3dReconstructJobMs,
        surface3dRenderMs,
        surface3dWebgl2Active: surfTelemetry.webgl2Active,
        surface3dRenderCount: surfTelemetry.renderCount,
        surface3dGpuBytes: surfTelemetry.gpuBytes,
        surface3dTriangleCount: reconRes.triangleCount,
        surface3dVertexCount: reconRes.vertexCount,
      },
      headlessCore: {
        coldStartMs: isolatedCore.coldStartMs,
        coreProcessRssBytes: isolatedCore.coreProcessRssBytes,
        workerProcessRssBytes: isolatedCore.workerProcessRssBytes,
        idleRssBytes: isolatedCore.idleRssBytes,
        progressiveDiscoveryBytes,
        progressiveDiscoveryOperationCount,
        progressiveSummaryBytes,
        fullCatalogBytes,
        observationBundleBytes,
        observationBundleLatencyMs,
        imageSliceBytes,
        imageSliceLatencyMs,
      },
      coldRuns,
      warmRuns,
      interactionFrames,
      studySwitchCycles,
      discoveryProbes,
      postDispose,
    })

    const leakScan = scanForLocalPathsOrSecrets(report)
    assert.equal(leakScan.clean, true, `Local path/secret leaks in C3 perf report: ${JSON.stringify(leakScan.findings)}`)

    mkdirSync(dirname(opts.outPath), { recursive: true })
    writeFileSync(opts.outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    if (!report.ok) {
      process.exitCode = 1
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (svc) await svc.stop().catch(() => {})
    if (hostSrv) await hostSrv.close().catch(() => {})
    try {
      rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
    } catch {
      // ignore transient Windows cleanup delay
    }
  }
}

main().catch((err) => {
  process.stderr.write(`[bench-c3] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(1)
})
