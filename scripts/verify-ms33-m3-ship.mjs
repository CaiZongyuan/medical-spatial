import { execFile } from "node:child_process"
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { homedir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { chromium } from "playwright-core"
import {
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "../packages/contracts/dist/index.js"
import { createClient } from "../packages/sdk/dist/index.js"
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"
import {
  DEFAULT_LOCKED_MANIFEST_PATH,
  PACK_ERROR_CODES,
} from "./default-case-pack.mjs"

const execFileAsync = promisify(execFile)

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const STUDIO_DIST_DIR = resolve(REPO_ROOT, "apps", "studio", "dist")
const CLI_DIST_PATH = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")
const PACK_CLI_PATH = resolve(REPO_ROOT, "scripts", "default-case-pack.mjs")

// Reserved MS-33 port block (43300-43399)
const CORE_PORT = Number(process.env.MS33_CORE_PORT ?? 43301)
const STUDIO_PORT = Number(process.env.MS33_STUDIO_PORT ?? 43302)
const STUDIO_ORIGIN = `http://127.0.0.1:${STUDIO_PORT}`

const WORKSPACE_ID = "ws-m3-ship-alpha1"
const PROJECT_ID = "proj-m3-ship-crlm"
const TARGET_SLICE_Z = 87

const STUDIO_TOKEN = "ms_browser_m3ship_studio_owner_v1"
const CLI_TOKEN = "ms_cli_m3ship_admin_v1"

const FORBIDDEN_OFFLINE_ENV_KEYS = [
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "ANTHROPIC_API_KEY",
  "BAILIAN_TOKEN",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
]

// Independent 3D Slicer 5.12.4 LabelmapSegmentStatisticsPlugin ground truth (docs/evidence/M0/MS-04.md & M3/MS-27.md)
const SLICER_5124_REFERENCE = {
  "seg-1-liver": { label: "Liver", voxels: 1413327, volumeMm3: 1261791.977701, volumeMl: 1261.791978, verts: 141278, tris: 282552 },
  "seg-2-liver-remnant": { label: "Liver Remnant", voxels: 1043907, volumeMm3: 931980.693828, volumeMl: 931.980694 },
  "seg-3-hepatic": { label: "Hepatic", voxels: 15027, volumeMm3: 13415.825247, volumeMl: 13.415825 },
  "seg-4-portal": { label: "Portal", voxels: 10136, volumeMm3: 9049.231697, volumeMl: 9.049232 },
  "seg-5-tumor-1": { label: "Tumor_1", voxels: 52187, volumeMm3: 46591.579967, volumeMl: 46.591580, verts: 15420, tris: 30836 },
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`)
  }
}

function buildOfflineEnv(extra = {}) {
  const env = { ...process.env }
  for (const key of FORBIDDEN_OFFLINE_ENV_KEYS) {
    delete env[key]
  }
  return { ...env, ...extra }
}

function enforceProcessOfflineEnv() {
  const saved = {}
  for (const key of FORBIDDEN_OFFLINE_ENV_KEYS) {
    if (key in process.env) {
      saved[key] = process.env[key]
      delete process.env[key]
    }
  }
  return () => {
    for (const key of FORBIDDEN_OFFLINE_ENV_KEYS) {
      if (key in saved) {
        process.env[key] = saved[key]
      } else {
        delete process.env[key]
      }
    }
  }
}

function hasLeakedPathInJson(value) {
  if (typeof value === "string") {
    return containsLocalFilesystemPath(value)
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasLeakedPathInJson(item))
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value).some((entry) => hasLeakedPathInJson(entry))
  }
  return false
}

function findCrlmSourceDir() {
  const candidates = [
    process.env.MS_CRLM_SOURCE_DIR ? resolve(process.env.MS_CRLM_SOURCE_DIR) : null,
    resolve(REPO_ROOT, ".scratch", "data", "tcia-crlm"),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data", "tcia-crlm"),
  ].filter(Boolean)
  for (const dir of candidates) {
    if (existsSync(join(dir, "ct")) && existsSync(join(dir, "seg"))) {
      return dir
    }
  }
  throw new Error(
    "TCIA CRLM-CT-1005 raw source directory not found under .scratch/data/tcia-crlm (set MS_CRLM_SOURCE_DIR).",
  )
}

function findScratchShipRoot() {
  if (process.env.MS33_SCRATCH_DIR) {
    return resolve(process.env.MS33_SCRATCH_DIR)
  }
  const parentScratch = resolve(REPO_ROOT, "..", "..", ".scratch")
  if (existsSync(parentScratch)) {
    return join(parentScratch, "m3-ship")
  }
  return resolve(REPO_ROOT, ".scratch", "m3-ship")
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
    case ".woff2":
      return "font/woff2"
    case ".wasm":
      return "application/wasm"
    default:
      return "application/octet-stream"
  }
}

function startStaticServer(distDir, port, spaFallback = true) {
  return new Promise((resolveStart, rejectStart) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0]
      const relPath = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "")
      const fullPath = resolve(distDir, relPath)
      if (!fullPath.startsWith(distDir) || !existsSync(fullPath) || !statSync(fullPath).isFile()) {
        if (spaFallback) {
          const html = readFileSync(join(distDir, "index.html"))
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Length": String(html.byteLength),
            "Cache-Control": "no-store",
          })
          res.end(html)
          return
        }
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
      resolveStart({
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

async function runPackCliJson(args, expectSuccess = true) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [PACK_CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
      env: buildOfflineEnv(),
    })
    assert(expectSuccess, `Expected pack CLI to fail for args: ${args.join(" ")}`)
    const parsed = JSON.parse(stdout)
    assert(!hasLeakedPathInJson(parsed), `Pack CLI stdout leaked local path`)
    assert(!containsLocalFilesystemPath(stderr), `Pack CLI stderr leaked local path`)
    return { exitCode: 0, parsed }
  } catch (err) {
    if (expectSuccess) throw err
    const exitCode = Number(err.code ?? 1)
    assert(exitCode !== 0, "Expected non-zero exit code for failing pack CLI")
    const parsed = JSON.parse(String(err.stdout ?? "{}"))
    assert(!hasLeakedPathInJson(parsed), "Failing pack CLI stdout leaked local path")
    assert(!containsLocalFilesystemPath(String(err.stderr ?? "")), "Failing pack CLI stderr leaked local path")
    return { exitCode, parsed }
  }
}

async function runMedicalCliJson(args, env) {
  const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_DIST_PATH, ...args], {
    cwd: REPO_ROOT,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
    env: buildOfflineEnv(env),
  })
  const parsed = JSON.parse(stdout)
  assert(!hasLeakedPathInJson(parsed), `CLI output leaked local path for args: ${args.join(" ")}`)
  assert(!containsLocalFilesystemPath(stderr), `CLI stderr leaked local path`)
  return parsed
}

function isLocalOfflineAllowedUrl(rawUrl) {
  if (rawUrl.startsWith("data:") || rawUrl.startsWith("blob:") || rawUrl.startsWith("about:")) {
    return true
  }
  try {
    const u = new URL(rawUrl)
    return u.hostname === "127.0.0.1" || u.hostname === "localhost"
  } catch {
    return false
  }
}

async function attachStrictOfflineGuard(context, externalRequestsLog) {
  await context.route("**/*", async (route) => {
    const url = route.request().url()
    if (!isLocalOfflineAllowedUrl(url)) {
      externalRequestsLog.push({
        url,
        method: route.request().method(),
        resourceType: route.request().resourceType(),
      })
      await route.abort("internetdisconnected")
      return
    }
    await route.continue()
  })
}

async function mapImagePixelToPageCoords(page, plane, u, v) {
  return page.evaluate(
    ({ p, imgU, imgV }) => {
      const vp = document.querySelector(`[data-testid="mpr-viewport-${p}"]`)
      const canvas = vp?.querySelector("canvas")
      if (!vp || !canvas) throw new Error(`Viewport ${p} not found`)
      const rect = canvas.getBoundingClientRect()
      const drawX = Number(vp.getAttribute("data-draw-x"))
      const drawY = Number(vp.getAttribute("data-draw-y"))
      const drawW = Number(vp.getAttribute("data-draw-w"))
      const drawH = Number(vp.getAttribute("data-draw-h"))
      const imgW = Number(vp.getAttribute("data-img-w"))
      const imgH = Number(vp.getAttribute("data-img-h"))
      const localX = drawX + ((imgU + 0.5) / imgW) * drawW
      const localY = drawY + ((imgV + 0.5) / imgH) * drawH
      return {
        clientX: rect.left + localX,
        clientY: rect.top + localY,
      }
    },
    { p: plane, imgU: u, imgV: v },
  )
}

async function sampleWebglNonBackgroundPixels(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector('[data-testid="surface-3d-canvas"]')
    if (!canvas || !(canvas instanceof HTMLCanvasElement)) {
      return { ok: false, nonBgCount: 0, width: 0, height: 0 }
    }
    const gl = canvas.getContext("webgl2")
    if (!gl) return { ok: false, nonBgCount: 0, width: canvas.width, height: canvas.height }
    const w = canvas.width
    const h = canvas.height
    const buf = new Uint8Array(w * h * 4)
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf)
    let nonBgCount = 0
    for (let i = 0; i < buf.length; i += 4) {
      if (
        Math.abs(buf[i] - 10) > 15 ||
        Math.abs(buf[i + 1] - 14) > 15 ||
        Math.abs(buf[i + 2] - 19) > 15
      ) {
        nonBgCount += 1
      }
    }
    return { ok: true, nonBgCount, width: w, height: h }
  })
}

async function saveRecordedVideo(page, destPath) {
  const video = page.video()
  await page.close()
  if (video) {
    const src = await video.path()
    copyFileSync(src, destPath)
  }
}

async function fetchCoreHealth(baseUrl, token) {
  const res = await fetch(`${baseUrl}/v1/health`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  assert(res.ok, `GET /v1/health failed with ${res.status}`)
  const body = await res.json()
  return body.data ?? body
}

function buildCoreCredentials() {
  const fullPerms = [
    SERVICE_PERMISSIONS.WORKSPACE_READ,
    SERVICE_PERMISSIONS.WORKSPACE_WRITE,
    SERVICE_PERMISSIONS.PROJECT_READ,
    SERVICE_PERMISSIONS.PROJECT_WRITE,
    SERVICE_PERMISSIONS.ARTIFACT_READ,
    SERVICE_PERMISSIONS.ARTIFACT_WRITE,
    SERVICE_PERMISSIONS.ASSET_READ,
    SERVICE_PERMISSIONS.EVENTS_READ,
    SERVICE_PERMISSIONS.HOSTS_MANAGE,
  ]
  return [
    {
      token: CLI_TOKEN,
      principal: {
        actorId: "m3ship-cli-offline-verifier",
        principalKind: "cli",
        allowedWorkspaces: [WORKSPACE_ID],
        allowedProjects: ["*"],
        permissions: fullPerms,
      },
    },
    {
      token: STUDIO_TOKEN,
      principal: {
        actorId: "m3ship-studio-offline-researcher",
        principalKind: "browser",
        origin: STUDIO_ORIGIN,
        allowedWorkspaces: [WORKSPACE_ID],
        allowedProjects: ["*"],
        permissions: fullPerms,
      },
    },
  ]
}

async function launchHeadlessChromium(chromiumExe) {
  return chromium.launch({
    executablePath: chromiumExe,
    headless: true,
    args: [
      "--use-gl=angle",
      "--enable-webgl",
      "--ignore-gpu-blocklist",
      "--no-sandbox",
      "--disable-gpu-sandbox",
    ],
  })
}

async function ensureSliceZ(page, z) {
  await page.locator('[data-testid="slice-slider"]').fill(String(z))
  await page.waitForFunction(
    (targetZ) =>
      document.querySelector('[data-testid="slice-indicator"]')?.textContent?.includes(`层 ${targetZ + 1} /`),
    z,
    { timeout: 10_000 },
  )
}

async function main() {
  const restoreEnv = enforceProcessOfflineEnv()
  const prevStepDelay = process.env.MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS
  // Deterministic small worker step delay so mid-job cancel & concurrent slice probes are 100% reliable
  process.env.MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS = "180"

  assert(existsSync(join(STUDIO_DIST_DIR, "index.html")), "Build apps/studio first (`pnpm build`)")
  assert(existsSync(CLI_DIST_PATH), "Build packages/cli first (`pnpm build`)")

  const rawCrlmDir = findCrlmSourceDir()
  const chromiumExe = findChromiumExecutable()
  const shipScratch = findScratchShipRoot()
  const liveDir = join(shipScratch, "live-runs")
  const packDir = join(liveDir, "default-case-pack")
  const tamperDir = join(liveDir, "default-case-pack-tamper")
  const workspaceDir = join(liveDir, "workspace-m3-ship")
  const videoTmpDir = join(liveDir, "video-tmp")
  const shotsDir = join(liveDir, "shots")
  const reportPath = join(liveDir, "m3-ship-live-receipts.json")

  rmSync(packDir, { recursive: true, force: true })
  rmSync(tamperDir, { recursive: true, force: true })
  rmSync(workspaceDir, { recursive: true, force: true })
  rmSync(videoTmpDir, { recursive: true, force: true })
  mkdirSync(workspaceDir, { recursive: true })
  mkdirSync(videoTmpDir, { recursive: true })
  mkdirSync(shotsDir, { recursive: true })

  let studioServer = null
  let coreService = null
  let browser = null

  const consoleErrors = []
  const pageErrors = []
  const externalRequests = []

  const attachErrorListeners = (p) => {
    p.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text())
    })
    p.on("pageerror", (err) => pageErrors.push(err.message))
  }

  const recordLog = (tag, payload) => {
    console.log(`[ms33-ship] ${tag}: ${JSON.stringify(payload)}`)
  }

  try {
    // Verify 0 model/proxy env vars
    const remainingForbidden = FORBIDDEN_OFFLINE_ENV_KEYS.filter(
      (k) => process.env[k] !== undefined && process.env[k] !== "",
    )
    assert(remainingForbidden.length === 0, `Forbidden offline env keys remain: ${remainingForbidden.join(", ")}`)

    // =========================================================================
    // CH 01 PART A (MS-32): Locked Default Case Pack Build, Verify & 3 Negative Tamper Checks
    // =========================================================================
    const buildCli = await runPackCliJson(
      ["build", "--source", rawCrlmDir, "--out", packDir, "--json"],
      true,
    )
    assert(buildCli.parsed.ok === true && buildCli.parsed.verifiedDicomFiles === 142, "Default case pack build failed")
    assert(buildCli.parsed.verifiedTotalBytes === 87_112_054, `Unexpected total bytes: ${buildCli.parsed.verifiedTotalBytes}`)

    const verifyCli = await runPackCliJson(
      ["verify", "--pack", packDir, "--manifest", DEFAULT_LOCKED_MANIFEST_PATH, "--json"],
      true,
    )
    assert(verifyCli.parsed.ok === true, "Default case pack verify failed")

    // Negative checks: corrupt CT, wrong version, missing SEG
    cpSync(packDir, tamperDir, { recursive: true })
    const packManifest = JSON.parse(readFileSync(join(packDir, "pack-manifest.json"), "utf8"))
    const firstCtRel = packManifest.files.ct[0].relativePath
    const segRel = packManifest.files.seg[0].relativePath

    const tamperedCtPath = join(tamperDir, firstCtRel)
    const origCtBytes = readFileSync(tamperedCtPath)
    const flipped = Buffer.from(origCtBytes)
    flipped[128] ^= 0xff
    writeFileSync(tamperedCtPath, flipped)
    const corruptCheck = await runPackCliJson(
      ["verify", "--pack", tamperDir, "--manifest", DEFAULT_LOCKED_MANIFEST_PATH, "--json"],
      false,
    )
    assert(
      corruptCheck.parsed.ok === false &&
        corruptCheck.parsed.issues.some((i) => i.code === PACK_ERROR_CODES.FILE_DIGEST_MISMATCH),
      "Expected FILE_DIGEST_MISMATCH",
    )
    writeFileSync(tamperedCtPath, origCtBytes)

    const tamperManifestPath = join(tamperDir, "pack-manifest.json")
    const origManifestText = readFileSync(tamperManifestPath, "utf8")
    const wrongVer = JSON.parse(origManifestText)
    wrongVer.packVersion = "9.9.9"
    wrongVer.manifestSchemaVersion = 99
    writeFileSync(tamperManifestPath, JSON.stringify(wrongVer, null, 2), "utf8")
    const wrongVerCheck = await runPackCliJson(
      ["verify", "--pack", tamperDir, "--manifest", DEFAULT_LOCKED_MANIFEST_PATH, "--json"],
      false,
    )
    assert(
      wrongVerCheck.parsed.ok === false &&
        wrongVerCheck.parsed.issues.some((i) => i.code === PACK_ERROR_CODES.PACK_VERSION_MISMATCH),
      "Expected PACK_VERSION_MISMATCH",
    )
    writeFileSync(tamperManifestPath, origManifestText, "utf8")

    unlinkSync(join(tamperDir, segRel))
    const missingSegCheck = await runPackCliJson(
      ["verify", "--pack", tamperDir, "--manifest", DEFAULT_LOCKED_MANIFEST_PATH, "--json"],
      false,
    )
    assert(
      missingSegCheck.parsed.ok === false &&
        missingSegCheck.parsed.issues.some((i) => i.code === PACK_ERROR_CODES.MISSING_PACK_FILE),
      "Expected MISSING_PACK_FILE",
    )
    rmSync(tamperDir, { recursive: true, force: true })

    const ch01PackReceipt = {
      packId: buildCli.parsed.packId,
      packVersion: buildCli.parsed.packVersion,
      ctFileCount: buildCli.parsed.ctFileCount,
      segFileCount: buildCli.parsed.segFileCount,
      verifiedDicomFiles: buildCli.parsed.verifiedDicomFiles,
      verifiedTotalBytes: buildCli.parsed.verifiedTotalBytes,
      aggregateInventorySha256: buildCli.parsed.aggregateInventorySha256,
      clearedEnvKeysCount: FORBIDDEN_OFFLINE_ENV_KEYS.length,
      negativeChecks: {
        corruptCt: PACK_ERROR_CODES.FILE_DIGEST_MISMATCH,
        wrongVersion: PACK_ERROR_CODES.PACK_VERSION_MISMATCH,
        missingSeg: PACK_ERROR_CODES.MISSING_PACK_FILE,
      },
    }
    recordLog("ch01_pack_verified", ch01PackReceipt)

    // =========================================================================
    // Start brand-new offline Core + Studio static server & ingest Default Case Pack
    // =========================================================================
    studioServer = await startStaticServer(STUDIO_DIST_DIR, STUDIO_PORT, true)
    coreService = await ensureWorkspaceService({
      workspaceDir,
      workspaceId: WORKSPACE_ID,
      hostName: "m3ship-alpha1-offline-core",
      mode: "standalone",
      port: CORE_PORT,
      persistentWorker: true,
      allowedImportRoots: [packDir],
      allowedBrowserOrigins: [STUDIO_ORIGIN],
      initialCredentials: buildCoreCredentials(),
    })

    const bootHealth = await fetchCoreHealth(coreService.baseUrl, CLI_TOKEN)
    assert(bootHealth.status === "ok", "Boot health not ok")

    const sdk = createClient({
      baseUrl: coreService.baseUrl,
      workspaceId: WORKSPACE_ID,
      token: CLI_TOKEN,
    })
    await sdk.projects.create({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      name: "CRLM-CT-1005 离线 Alpha 1 默认案例",
      idempotencyKey: "m3ship-proj-create",
    })
    const proj = sdk.projects.open(PROJECT_ID, { workspaceId: WORKSPACE_ID })

    const packCtDir = join(packDir, "ct")
    const packSegFile = join(packDir, segRel)
    const initialSceneJson = JSON.parse(readFileSync(join(packDir, "initial-display-scene.json"), "utf8"))

    const studyOut = await proj.studies.importFromDirectory({
      directoryPath: packCtDir,
      name: "CRLM-CT-1005",
      idempotencyKey: "m3ship-import-ct",
    })
    const segOut = await proj.segmentations.importFromDirectory({
      volume: studyOut.volume,
      path: packSegFile,
      name: "CRLM-CT-1005 参考分割",
      idempotencyKey: "m3ship-import-seg",
    })

    const liverSeg = segOut.segments.find((s) => s.label.toLowerCase() === "liver") ?? segOut.segments[0]
    const tumorSeg = segOut.segments.find((s) => s.label.toLowerCase().includes("tumor")) ?? segOut.segments[segOut.segments.length - 1]

    const volRev1Before = await proj.artifacts.getRevision(studyOut.volume.id, 1)
    const segRev1Before = await proj.artifacts.getRevision(segOut.segmentation.id, 1)
    const segInspect1 = await proj.segmentations.inspect(segOut.segmentation.id, 1)

    // Independent 5-segment baseline spatial.volume check vs 3D Slicer 5.12.4 (MS-27)
    const allSegVolJob = await proj.spatial.volume({
      segmentation: segOut.segmentation,
      idempotencyKey: "m3ship-slicer-5seg-baseline",
    })
    const allSegVolOut = await allSegVolJob.waitForResult({ timeoutMs: 60_000 })
    const slicerParityRows = allSegVolOut.output.segments.map((s) => {
      const ref = SLICER_5124_REFERENCE[s.segmentId]
      assert(ref, `Missing Slicer reference for ${s.segmentId}`)
      const voxelDiff = s.voxelCount - ref.voxels
      const volDiffMm3 = Math.abs(s.volumeMm3 - ref.volumeMm3)
      assert(voxelDiff === 0, `Slicer voxel mismatch on ${s.segmentId}: ${voxelDiff}`)
      assert(volDiffMm3 <= 1e-5, `Slicer mm3 mismatch on ${s.segmentId}: ${volDiffMm3}`)
      return {
        segmentId: s.segmentId,
        label: s.label,
        coreVoxels: s.voxelCount,
        slicerVoxels: ref.voxels,
        voxelDiff,
        coreVolumeMm3: Number(s.volumeMm3.toFixed(6)),
        slicerVolumeMm3: ref.volumeMm3,
        diffMm3: Number(volDiffMm3.toExponential(2)),
        coreVolumeMl: Number(s.volumeMl.toFixed(6)),
        slicerVolumeMl: ref.volumeMl,
        maskSha256Prefix: s.sourceLogicalMaskSha256.slice(0, 16),
      }
    })
    recordLog("ch02_slicer_5seg_parity_verified", {
      measurementRef: `${allSegVolOut.output.measurement.id}@${allSegVolOut.output.measurement.revision}`,
      voxelVolumeMm3: allSegVolOut.output.segments[0].voxelVolumeMm3,
      rows: slicerParityRows.length,
    })

    // Save verified patient-LPS landmark from locked manifest
    const tumorLandmarkSpec = packManifest.landmarks.find((l) => l.id === "tumor_1_interior")
    assert(tumorLandmarkSpec, "Missing tumor_1_interior landmark")
    const landmarkRes = await proj.annotations.createPoint({
      label: "Tumor_1_Interior_LPS",
      description: tumorLandmarkSpec.description,
      pointLPS: tumorLandmarkSpec.lpsMm,
      frameId: packManifest.regularGrid.spatial.frameId,
      dicomFrameOfReferenceUID: packManifest.regularGrid.spatial.dicomFrameOfReferenceUID,
      referenceArtifact: segOut.segmentation,
      segmentId: tumorSeg.segmentId,
      idempotencyKey: "m3ship-landmark-tumor1",
    })
    const landmarkRef = landmarkRes.annotation
    const landmarkRefStr = `${landmarkRef.id}@${landmarkRef.revision}`

    // Save initial display scene (for Ch 01 origin badge demo — later we also save formal Scene 1 with @1 3D mesh!)
    const initialSegmentAppearance = segOut.segments.map((s) => {
      const match = initialSceneJson.segmentAppearance.find((a) => a.segmentNumber === s.segmentNumber)
      return {
        segmentId: s.segmentId,
        visible: match?.visible ?? true,
        opacity: match?.opacity ?? 0.65,
      }
    })
    const initSceneSave = await proj.scenes.save({
      name: initialSceneJson.name,
      description: "随附案例初始显示场景（仅展示状态，独立于医学修订）",
      volumeRef: studyOut.volume,
      segmentationRef: segOut.segmentation,
      meshRefs: [],
      measurementRefs: [],
      draftId: null,
      viewport: {
        layout: initialSceneJson.layout,
        show3DPanel: initialSceneJson.show3DPanel,
        windowWidth: initialSceneJson.windowWidth,
        windowLevel: initialSceneJson.windowLevel,
        crosshairVoxel: initialSceneJson.crosshairVoxel,
        activePlane: "axial",
        selectedSegmentId: tumorSeg.segmentId,
        camera3D: initialSceneJson.camera3D,
        segmentAppearance: initialSegmentAppearance,
      },
      idempotencyKey: "m3ship-initial-scene-seed",
    })
    const initSceneRef = initSceneSave.scene
    const initSceneRefStr = `${initSceneRef.id}@${initSceneRef.revision}`

    // =========================================================================
    // Launch Chromium with STRICT OFFLINE GUARD
    // =========================================================================
    browser = await launchHeadlessChromium(chromiumExe)

    // -------------------------------------------------------------------------
    // RECORDING 1 — CH 01 (MS-32): Brand-new Offline Studio Workbench -> Study -> 5 Origin Badges
    // -------------------------------------------------------------------------
    const ctxCh01 = await browser.newContext({
      viewport: { width: 1400, height: 880 },
      recordVideo: { dir: videoTmpDir, size: { width: 1400, height: 880 } },
    })
    await attachStrictOfflineGuard(ctxCh01, externalRequests)
    const pageCh01 = await ctxCh01.newPage()
    attachErrorListeners(pageCh01)

    const workbenchUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreService.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(STUDIO_TOKEN)}`
    await pageCh01.goto(workbenchUrl, { waitUntil: "networkidle" })
    await pageCh01.waitForSelector('[data-testid="workbench-view"]', { timeout: 25_000 })
    await pageCh01.waitForSelector(`[data-testid="directory-project-row-${PROJECT_ID}"]`, { timeout: 20_000 })
    assert(!pageCh01.url().includes(STUDIO_TOKEN), "Session token not scrubbed from URL")
    await pageCh01.waitForTimeout(900)
    await pageCh01.screenshot({ path: join(shotsDir, "ch01-01-workbench-offline.png") })

    await pageCh01.click(`[data-testid="directory-project-row-${PROJECT_ID}"]`)
    await pageCh01.waitForSelector('[data-testid="directory-inspect-project-btn"]', { timeout: 20_000 })
    await pageCh01.click('[data-testid="directory-inspect-project-btn"]')
    await pageCh01.waitForSelector(`[data-testid="open-study-${studyOut.volume.id}"]`, { timeout: 20_000 })
    await pageCh01.waitForTimeout(600)
    await pageCh01.click(`[data-testid="open-study-${studyOut.volume.id}"]`)
    await pageCh01.waitForSelector('[data-testid="study-workspace-view"]', { timeout: 25_000 })
    await pageCh01.waitForFunction(
      () => document.querySelector('[data-testid="canvas-hydration-status"]')?.textContent?.includes("3D MPR 就绪"),
      { timeout: 35_000 },
    )
    await pageCh01.waitForSelector(`[data-testid="scene-reopen-${initSceneRef.id}"]`, { timeout: 20_000 })
    await pageCh01.click(`[data-testid="scene-reopen-${initSceneRef.id}"]`)
    await pageCh01.waitForFunction(
      (expected) =>
        document.querySelector('[data-testid="active-restored-scene-banner"]')?.getAttribute("data-scene-ref") ===
        expected,
      initSceneRefStr,
      { timeout: 15_000 },
    )
    await pageCh01.waitForSelector(`[data-testid="landmark-item-${landmarkRef.id}"]`, { timeout: 15_000 })
    await pageCh01.waitForSelector('[data-testid="inspector-mask-digest"]', { timeout: 15_000 })

    const originBadgesR1 = await pageCh01.evaluate(() => ({
      originalImaging: document.querySelector('[data-testid="origin-tag-original-imaging"]')?.textContent?.trim(),
      referenceSeg: document.querySelector('[data-testid="origin-tag-reference-segmentation"]')?.textContent?.trim(),
      initialScene: document.querySelector('[data-testid="origin-tag-initial-scene"]')?.textContent?.trim(),
      manualEdit: document.querySelector('[data-testid="origin-tag-manual-edit"]')?.textContent?.trim(),
      manualEditHas: document.querySelector('[data-testid="origin-tag-manual-edit"]')?.getAttribute("data-has-manual-edit"),
      prediction: document.querySelector('[data-testid="origin-tag-prediction"]')?.textContent?.trim(),
      predictionStatus: document.querySelector('[data-testid="origin-tag-prediction"]')?.getAttribute("data-prediction-status"),
    }))
    assert(originBadgesR1.originalImaging?.includes("原始影像"), "Missing 原始影像")
    assert(originBadgesR1.referenceSeg?.includes("参考分割") && originBadgesR1.referenceSeg?.includes("@1"), "Missing 参考分割 @1")
    assert(originBadgesR1.initialScene?.includes("初始场景"), "Missing 初始场景")
    assert(originBadgesR1.manualEdit?.includes("人工草稿") && originBadgesR1.manualEditHas === "false", "Missing 人工草稿 未修改")
    assert(originBadgesR1.prediction?.includes("无模型预测") && originBadgesR1.predictionStatus === "none", "Missing 无模型预测")

    await pageCh01.waitForTimeout(1000)
    await pageCh01.screenshot({ path: join(shotsDir, "ch01-02-study-origin-badges.png") })
    await saveRecordedVideo(pageCh01, join(liveDir, "ch01-offline-workbench-origins.webm"))
    await ctxCh01.close()
    recordLog("ch01_origins_verified", { originBadgesR1, externalRequestsSoFar: externalRequests.length })

    // -------------------------------------------------------------------------
    // RECORDING 2 — CH 02 (MS-27, MS-31, MS-32):
    //   @1 Baseline Volume & @1 Formal 3D -> Save Scene 1 (@1) ->
    //   Personal Draft -> Brush ADD (@1 -> @2) + Eraser SAME REGION (@2 -> @3) ->
    //   @1 Marked Historical -> Recompute @3 Volume & Exact Net Delta Parity!
    // -------------------------------------------------------------------------
    const ctxCh02 = await browser.newContext({
      viewport: { width: 1400, height: 880 },
      recordVideo: { dir: videoTmpDir, size: { width: 1400, height: 880 } },
    })
    await attachStrictOfflineGuard(ctxCh02, externalRequests)
    const pageCh02 = await ctxCh02.newPage()
    attachErrorListeners(pageCh02)

    const studyUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreService.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(STUDIO_TOKEN)}&projectId=${encodeURIComponent(PROJECT_ID)}&volumeId=${encodeURIComponent(studyOut.volume.id)}&sliceIndex=${TARGET_SLICE_Z}`
    await pageCh02.goto(studyUrl, { waitUntil: "networkidle" })
    await pageCh02.waitForSelector('[data-testid="study-workspace-view"]', { timeout: 25_000 })
    await pageCh02.waitForFunction(
      () => document.querySelector('[data-testid="canvas-hydration-status"]')?.textContent?.includes("3D MPR 就绪"),
      { timeout: 35_000 },
    )
    await ensureSliceZ(pageCh02, TARGET_SLICE_Z)
    await pageCh02.click(`[data-testid="segment-select-${tumorSeg.segmentId}"]`)
    await pageCh02.waitForTimeout(450)

    // 1. Compute @1 baseline volume in Studio
    await pageCh02.click('[data-testid="spatial-compute-volume-btn"]')
    await pageCh02.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="spatial-volume-card"]')?.getAttribute("data-source-ref") === expectedRef,
      `${segOut.segmentation.id}@1`,
      { timeout: 30_000 },
    )
    const r1VolumeCard = await pageCh02.evaluate(() => ({
      sourceRef: document.querySelector('[data-testid="spatial-volume-card"]')?.getAttribute("data-source-ref"),
      measRef: document.querySelector('[data-testid="spatial-volume-card"]')?.getAttribute("data-measurement-ref"),
      historical: document.querySelector('[data-testid="spatial-volume-card"]')?.getAttribute("data-historical"),
      auditBasis: document.querySelector('[data-testid="volume-audit-basis"]')?.textContent?.trim(),
      mlText: document.querySelector('[data-testid="volume-value-ml"]')?.textContent?.trim(),
      mm3Text: document.querySelector('[data-testid="volume-value-mm3"]')?.textContent?.trim(),
      voxelsText: document.querySelector('[data-testid="volume-voxel-count"]')?.textContent?.trim(),
    }))
    assert(r1VolumeCard.auditBasis === "掩膜口径", `Expected 掩膜口径, got ${r1VolumeCard.auditBasis}`)

    // 2. Reconstruct baseline @1 formal 3D surface (so we have historical @1 mesh & Scene 1 with 3D mesh!)
    await pageCh02.click('[data-testid="spatial-reconstruct-btn"]')
    await pageCh02.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-source-ref") === expectedRef &&
        Number(document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-rendered-surfaces") ?? "0") >= 1,
      `${segOut.segmentation.id}@1`,
      { timeout: 60_000 },
    )
    await pageCh02.waitForTimeout(500)
    const r1MeshRefStr = await pageCh02.getAttribute('[data-testid="surface-3d-panel"]', "data-mesh-ref")
    const r1MeshTriangles = Number(await pageCh02.getAttribute('[data-testid="surface-3d-panel"]', "data-mesh-triangles"))
    assert(r1MeshTriangles === 30836, `Expected 30,836 tris matching Slicer 5.12.4, got ${r1MeshTriangles}`)
    const r1WebglPixels = await sampleWebglNonBackgroundPixels(pageCh02)
    assert(r1WebglPixels.ok && r1WebglPixels.nonBgCount > 50, "Expected non-blank @1 WebGL2 3D surface")

    // 3. Save Scene 1 on @1 (MPR + 3D, W/L 150/30, Liver visible, anterior 3D camera)
    await pageCh02.click('[data-testid="wl-preset-liver-narrow"]')
    await pageCh02.click('[data-testid="camera3d-preset-anterior"]')
    await pageCh02.fill('[data-testid="scene-name-input"]', "场景 1 · 肝脏全景 MPR (@1)")
    await pageCh02.click('[data-testid="scene-save-btn"]')
    await pageCh02.waitForFunction(
      () => document.querySelectorAll('[data-testid^="scene-item-"]').length >= 2,
      { timeout: 15_000 },
    )
    const scene1RefStr = await pageCh02.getAttribute('[data-testid="study-workspace-view"]', "data-active-scene-ref")
    assert(scene1RefStr && scene1RefStr.includes("@1"), `Expected Scene 1 ref, got ${scene1RefStr}`)

    // Confirm saving Scene 1 did NOT increment seg.latestRevision
    const segArtAfterScene1 = (await proj.artifacts.list({ kind: "segmentation" })).items.find(
      (a) => a.id === segOut.segmentation.id,
    )
    assert(segArtAfterScene1?.latestRevision === 1, "Saving Scene 1 mutated seg revision!")
    await pageCh02.screenshot({ path: join(shotsDir, "ch02-01-baseline-r1-volume-3d-scene1.png") })

    // 4. Create personal draft -> Brush ADD (@1 -> @2) + Eraser SAME REGION (@2 -> @3)
    await pageCh02.click('[data-testid="study-create-draft-btn"]')
    await pageCh02.waitForSelector('[data-testid="study-drafts-list"] button', { timeout: 20_000 })
    await pageCh02.waitForTimeout(450)

    // Press 'b' -> auto-enter Single-Slice + 5-tile Strip Refine on z=87
    await pageCh02.keyboard.press("b")
    await pageCh02.waitForSelector('[data-testid="single-slice-refine-view"]', { timeout: 5_000 })
    await pageCh02.waitForTimeout(450)

    // Stroke 1: Brush ADD on Tumor_1 east margin (140, 175) -> (160, 175) -> @2
    const addStart = await mapImagePixelToPageCoords(pageCh02, "axial", 140, 175)
    const addEnd = await mapImagePixelToPageCoords(pageCh02, "axial", 160, 175)
    await pageCh02.mouse.move(addStart.clientX, addStart.clientY)
    await pageCh02.mouse.down()
    await pageCh02.mouse.move((addStart.clientX + addEnd.clientX) / 2, addStart.clientY, { steps: 5 })
    await pageCh02.mouse.move(addEnd.clientX, addEnd.clientY, { steps: 5 })
    await pageCh02.mouse.up()

    await pageCh02.waitForFunction(
      () =>
        document.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state") === "saved" &&
        document.querySelector('[data-testid="status-current-revision"]')?.textContent?.includes("@2"),
      { timeout: 25_000 },
    )
    await pageCh02.waitForTimeout(600)

    // Stroke 2: Switch to Eraser on the EXACT SAME REGION overlapping both added voxels & Tumor_1 boundary -> @3!
    await pageCh02.click('[data-testid="tool-erase-btn"]')
    await pageCh02.waitForTimeout(350)
    const eraseStart = await mapImagePixelToPageCoords(pageCh02, "axial", 132, 172)
    const eraseEnd = await mapImagePixelToPageCoords(pageCh02, "axial", 148, 172)
    await pageCh02.mouse.move(eraseStart.clientX, eraseStart.clientY)
    await pageCh02.mouse.down()
    await pageCh02.mouse.move((eraseStart.clientX + eraseEnd.clientX) / 2, eraseStart.clientY, { steps: 5 })
    await pageCh02.mouse.move(eraseEnd.clientX, eraseEnd.clientY, { steps: 5 })
    await pageCh02.mouse.up()

    await pageCh02.waitForFunction(
      () =>
        document.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state") === "saved" &&
        document.querySelector('[data-testid="status-current-revision"]')?.textContent?.includes("@3"),
      { timeout: 25_000 },
    )
    await pageCh02.waitForTimeout(550)
    await pageCh02.screenshot({ path: join(shotsDir, "ch02-02-refine-add-erase-r3.png") })

    // Return to MPR -> verify @1 volume & @1 surface immediately marked 历史版本!
    await pageCh02.click('[data-testid="mode-mpr-btn"]')
    await pageCh02.waitForSelector('[data-testid="mpr-3plane-grid"]', { timeout: 5_000 })
    await pageCh02.waitForTimeout(550)

    const historicalCheck = await pageCh02.evaluate(() => ({
      volHistorical: document.querySelector('[data-testid="spatial-volume-card"]')?.getAttribute("data-historical"),
      volHistBadge: document.querySelector('[data-testid="volume-historical-badge"]')?.textContent?.trim(),
      meshHistorical: document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-historical"),
      meshHistBadge: document.querySelector('[data-testid="surface-3d-historical-badge"]')?.textContent?.trim(),
      manualOriginText: document.querySelector('[data-testid="origin-tag-manual-edit"]')?.textContent?.trim(),
      refOriginText: document.querySelector('[data-testid="origin-tag-reference-segmentation"]')?.textContent?.trim(),
    }))
    assert(historicalCheck.volHistorical === "true" && historicalCheck.volHistBadge?.includes("历史"), "Expected @1 volume historical")
    assert(historicalCheck.meshHistorical === "true" && historicalCheck.meshHistBadge?.includes("历史"), "Expected @1 mesh historical")

    // Recompute @3 volume -> verify exact net delta parity (added > 0, removed > 0, net = added - removed)!
    await pageCh02.click('[data-testid="spatial-compute-volume-btn"]')
    await pageCh02.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="spatial-volume-card"]')?.getAttribute("data-source-ref") === expectedRef &&
        document.querySelector('[data-testid="spatial-volume-delta-card"]') !== null,
      `${segOut.segmentation.id}@3`,
      { timeout: 30_000 },
    )
    await pageCh02.waitForTimeout(900)

    const r3MeasRefStr = await pageCh02.getAttribute('[data-testid="spatial-volume-card"]', "data-measurement-ref")
    const deltaCardCh02 = await pageCh02.evaluate(() => ({
      fromRef: document.querySelector('[data-testid="spatial-volume-delta-card"]')?.getAttribute("data-from-ref"),
      toRef: document.querySelector('[data-testid="spatial-volume-delta-card"]')?.getAttribute("data-to-ref"),
      parityOk: document.querySelector('[data-testid="spatial-volume-delta-card"]')?.getAttribute("data-parity-ok"),
      added: document.querySelector('[data-testid="delta-added-voxels"]')?.textContent?.trim(),
      removed: document.querySelector('[data-testid="delta-removed-voxels"]')?.textContent?.trim(),
      net: document.querySelector('[data-testid="delta-net-voxels"]')?.textContent?.trim(),
      deltaMm3: document.querySelector('[data-testid="delta-volume-mm3"]')?.textContent?.trim(),
      deltaMl: document.querySelector('[data-testid="delta-volume-ml"]')?.textContent?.trim(),
      expectedMm3: document.querySelector('[data-testid="delta-expected-mm3"]')?.textContent?.trim(),
    }))
    assert(deltaCardCh02.parityOk === "true", `Delta parity failed: ${JSON.stringify(deltaCardCh02)}`)

    // Inspect exact @1->@2, @2->@3, and net @1->@3 via Core history.diff!
    const diff12 = (await proj.history.diff({ from: { id: segOut.segmentation.id, revision: 1 }, to: { id: segOut.segmentation.id, revision: 2 } })).segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const diff23 = (await proj.history.diff({ from: { id: segOut.segmentation.id, revision: 2 }, to: { id: segOut.segmentation.id, revision: 3 } })).segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const diff13 = (await proj.history.diff({ from: { id: segOut.segmentation.id, revision: 1 }, to: { id: segOut.segmentation.id, revision: 3 } })).segments.find((s) => s.segmentId === tumorSeg.segmentId)
    assert(diff12.addedVoxels > 0 && diff23.removedVoxels > 0, "Expected non-zero add then erase")
    assert(diff13.addedVoxels > 0 && diff13.removedVoxels > 0 && diff13.netDeltaVoxels !== 0, `Expected non-zero net add+erase @1->@3: ${JSON.stringify(diff13)}`)

    await pageCh02.screenshot({ path: join(shotsDir, "ch02-03-r3-net-delta-parity.png") })
    await saveRecordedVideo(pageCh02, join(liveDir, "ch02-baseline-add-erase-delta.webm"))
    await ctxCh02.close()

    const voxelVolMm3 = allSegVolOut.output.segments[0].voxelVolumeMm3
    const ch02Receipt = {
      baselineRef: `${segOut.segmentation.id}@1`,
      afterAddRef: `${segOut.segmentation.id}@2`,
      afterEraseRef: `${segOut.segmentation.id}@3`,
      r1VolumeCard,
      r1MeshRef: r1MeshRefStr,
      r1MeshTriangles,
      r3MeasRef: r3MeasRefStr,
      historicalCheck,
      deltaCardCh02,
      stepAdd12: {
        before: diff12.voxelCountBefore,
        after: diff12.voxelCountAfter,
        added: diff12.addedVoxels,
        removed: diff12.removedVoxels,
        net: diff12.netDeltaVoxels,
        deltaMm3: Number(diff12.volumeDeltaMm3.toFixed(6)),
      },
      stepErase23: {
        before: diff23.voxelCountBefore,
        after: diff23.voxelCountAfter,
        added: diff23.addedVoxels,
        removed: diff23.removedVoxels,
        net: diff23.netDeltaVoxels,
        deltaMm3: Number(diff23.volumeDeltaMm3.toFixed(6)),
      },
      net13: {
        before: diff13.voxelCountBefore,
        after: diff13.voxelCountAfter,
        added: diff13.addedVoxels,
        removed: diff13.removedVoxels,
        net: diff13.netDeltaVoxels,
        voxelVolumeMm3: Number(voxelVolMm3.toFixed(9)),
        formulaNetTimesVoxelMm3: Number((diff13.netDeltaVoxels * voxelVolMm3).toFixed(6)),
        coreVolumeDeltaMm3: Number(diff13.volumeDeltaMm3.toFixed(6)),
        residualMm3: Number(Math.abs(diff13.volumeDeltaMm3 - diff13.netDeltaVoxels * voxelVolMm3).toExponential(2)),
        afterVolumeMm3: Number(diff13.volumeAfterMm3.toFixed(6)),
        afterVolumeMl: Number((diff13.volumeAfterMm3 / 1000).toFixed(6)),
      },
      slicerParityRows,
    }
    recordLog("ch02_delta_verified", ch02Receipt.net13)

    // -------------------------------------------------------------------------
    // CH 03 PART A (MS-29 Live Dual-Pool Probe): Concurrent Foreground Slice Latency During Heavy VTK Liver Job
    // -------------------------------------------------------------------------
    const healthBeforeHeavy = await fetchCoreHealth(coreService.baseUrl, CLI_TOKEN)
    const heavyLiverJob = await proj.spatial.reconstruct({
      segmentation: segOut.segmentation,
      segmentId: liverSeg.segmentId,
      meshRole: "formal",
      smoothingIterations: 0,
      includeVtp: true,
      includeBrowserBinary: true,
      name: "CRLM-CT-1005 Liver Formal Baseline",
      idempotencyKey: "m3ship-liver-dualpool-probe",
    })
    // Probe 4 foreground axial slices while background Liver VTK job runs in isolated pool!
    const concurrentSliceLatenciesMs = []
    let healthDuringHeavy = null
    for (const zProbe of [60, 80, 87, 100]) {
      const t0 = performance.now()
      await proj.observations.slice({ volume: studyOut.volume, plane: "axial", sliceIndex: zProbe })
      concurrentSliceLatenciesMs.push(Number((performance.now() - t0).toFixed(2)))
      if (!healthDuringHeavy) {
        const h = await fetchCoreHealth(coreService.baseUrl, CLI_TOKEN)
        if (h.scheduler?.backgroundWorkerPid) healthDuringHeavy = h
      }
    }
    const heavyLiverRes = await heavyLiverJob.waitForResult({ timeoutMs: 120_000 })
    const healthAfterHeavy = await fetchCoreHealth(coreService.baseUrl, CLI_TOKEN)
    assert(heavyLiverRes.output.vertexCount === 141278 && heavyLiverRes.output.triangleCount === 282552, "Liver VTK topology mismatch vs Slicer 5.12.4")
    assert(
      healthAfterHeavy.scheduler.interactiveWorkerPid === healthBeforeHeavy.scheduler.interactiveWorkerPid,
      "Interactive worker PID changed during heavy VTK job!",
    )
    assert(
      healthAfterHeavy.scheduler.backgroundWorkerPid &&
        healthAfterHeavy.scheduler.backgroundWorkerPid !== healthAfterHeavy.scheduler.interactiveWorkerPid,
      "Expected distinct backgroundWorkerPid from interactiveWorkerPid",
    )

    // -------------------------------------------------------------------------
    // RECORDING 3 — CH 03 (MS-28, MS-29, MS-31):
    //   Reconstruct @3 Formal 3D Surface -> Active Cancel (jobs.cancel, 0 unpublished artifacts) ->
    //   Click Open Historical @1 Surface -> Return to Current @3 -> Delayed @1 Completion Guard!
    // -------------------------------------------------------------------------
    const ctxCh03 = await browser.newContext({
      viewport: { width: 1400, height: 880 },
      recordVideo: { dir: videoTmpDir, size: { width: 1400, height: 880 } },
    })
    await attachStrictOfflineGuard(ctxCh03, externalRequests)
    const pageCh03 = await ctxCh03.newPage()
    attachErrorListeners(pageCh03)

    await pageCh03.goto(studyUrl, { waitUntil: "networkidle" })
    await pageCh03.waitForSelector('[data-testid="study-workspace-view"]', { timeout: 25_000 })
    await pageCh03.waitForFunction(
      () => document.querySelector('[data-testid="canvas-hydration-status"]')?.textContent?.includes("3D MPR 就绪"),
      { timeout: 35_000 },
    )
    await ensureSliceZ(pageCh03, TARGET_SLICE_Z)
    await pageCh03.click(`[data-testid="segment-select-${tumorSeg.segmentId}"]`)
    await pageCh03.waitForTimeout(500)

    // 1. Reconstruct @3 formal 3D VTK surface
    await pageCh03.click('[data-testid="spatial-reconstruct-btn"]')
    await pageCh03.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-source-ref") === expectedRef &&
        document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-historical") === "false" &&
        Number(document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-rendered-surfaces") ?? "0") >= 1,
      `${segOut.segmentation.id}@3`,
      { timeout: 60_000 },
    )
    await pageCh03.waitForTimeout(700)
    const r3MeshRefStr = await pageCh03.getAttribute('[data-testid="surface-3d-panel"]', "data-mesh-ref")
    assert(r3MeshRefStr && r3MeshRefStr !== r1MeshRefStr, `Expected distinct @3 mesh ref, got ${r3MeshRefStr}`)
    const r3WebglPixels = await sampleWebglNonBackgroundPixels(pageCh03)
    assert(r3WebglPixels.ok && r3WebglPixels.nonBgCount > 50, "Expected non-blank @3 WebGL2 surface")
    await pageCh03.screenshot({ path: join(shotsDir, "ch03-01-r3-formal-3d.png") })

    // 2. Actively cancel a running smoothed formal reconstruction (jobs.cancel) -> "cancelled" & 0 unpublished artifacts!
    const meshCountBeforeCancel = (await proj.artifacts.list({ kind: "mesh", limit: 100 })).items.length
    const totalArtifactsBeforeCancel = (await proj.artifacts.list({ limit: 200 })).items.length
    const interactivePidBeforeCancel = (await fetchCoreHealth(coreService.baseUrl, CLI_TOKEN)).scheduler.interactiveWorkerPid

    await pageCh03.selectOption('[data-testid="spatial-smoothing-select"]', "10")
    await pageCh03.click('[data-testid="spatial-reconstruct-btn"]')
    await pageCh03.waitForSelector('[data-testid="spatial-cancel-job-btn"]', { timeout: 15_000 })
    const activeJobTestId = await pageCh03.getAttribute('[data-testid^="spatial-job-"]', "data-testid")
    const cancelledJobId = activeJobTestId ? activeJobTestId.replace(/^spatial-job-/, "") : null
    assert(cancelledJobId, "Could not capture active reconstruct jobId before cancel")
    await pageCh03.waitForTimeout(300)

    const tCancel0 = performance.now()
    await pageCh03.click('[data-testid="spatial-cancel-job-btn"]')
    await pageCh03.waitForFunction(
      () =>
        document.querySelector('[data-testid="spatial-active-jobs"]') === null &&
        document.querySelector('[data-testid="spatial-notice-banner"]')?.getAttribute("data-notice-code") === "CANCELLED",
      { timeout: 30_000 },
    )
    const cancelConfirmedMs = Number((performance.now() - tCancel0).toFixed(1))

    const cancelledJobRecord = await sdk.getJob(cancelledJobId, { workspaceId: WORKSPACE_ID })
    assert(cancelledJobRecord.status === "cancelled", `Expected cancelled status, got ${cancelledJobRecord.status}`)
    const meshCountAfterCancel = (await proj.artifacts.list({ kind: "mesh", limit: 100 })).items.length
    const totalArtifactsAfterCancel = (await proj.artifacts.list({ limit: 200 })).items.length
    assert(meshCountAfterCancel === meshCountBeforeCancel, "Cancelled job leaked a mesh artifact!")
    assert(totalArtifactsAfterCancel === totalArtifactsBeforeCancel, "Cancelled job leaked an intermediate artifact!")
    const interactivePidAfterCancel = (await fetchCoreHealth(coreService.baseUrl, CLI_TOKEN)).scheduler.interactiveWorkerPid
    assert(interactivePidAfterCancel === interactivePidBeforeCancel, "Interactive worker PID changed after cancel!")
    assert(
      (await pageCh03.getAttribute('[data-testid="surface-3d-panel"]', "data-mesh-ref")) === r3MeshRefStr,
      "Active @3 surface altered by cancel!",
    )
    await pageCh03.selectOption('[data-testid="spatial-smoothing-select"]', "0")
    await pageCh03.waitForTimeout(700)
    await pageCh03.screenshot({ path: join(shotsDir, "ch03-02-mid-job-cancelled.png") })

    // 3. Click open historical @1 formal surface (历史版本) -> inspect -> Return to current @3 (当前修订)
    const r1MeshItemTestId = `mesh-history-item-${r1MeshRefStr.replace("@", "-r")}`
    await pageCh03.click(`[data-testid="${r1MeshItemTestId}"]`)
    await pageCh03.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-ref") === expectedRef &&
        document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-historical") === "true",
      r1MeshRefStr,
      { timeout: 15_000 },
    )
    await pageCh03.waitForTimeout(800)
    await pageCh03.screenshot({ path: join(shotsDir, "ch03-03-historical-r1-inspected.png") })

    await pageCh03.click('[data-testid="surface-3d-return-current-btn"]')
    await pageCh03.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-ref") === expectedRef &&
        document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-historical") === "false",
      r3MeshRefStr,
      { timeout: 15_000 },
    )
    await pageCh03.waitForTimeout(600)

    // 4. Delayed older-revision (@1) completion guard (STALE_COMPLETION_GUARDED) while @3 is active!
    let rewrittenToR1 = false
    await pageCh03.route("**/v1/operations/spatial.reconstruct", async (route) => {
      if (!rewrittenToR1 && route.request().method() === "POST") {
        rewrittenToR1 = true
        const body = JSON.parse(route.request().postData() ?? "{}")
        body.input = {
          ...body.input,
          segmentation: { id: segOut.segmentation.id, revision: 1 },
          smoothingIterations: 10,
        }
        await route.continue({ postData: JSON.stringify(body) })
        return
      }
      await route.continue()
    })
    await pageCh03.click('[data-testid="spatial-reconstruct-btn"]')
    await pageCh03.waitForFunction(
      () =>
        Number(
          document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-guarded-late-completions") ??
            "0",
        ) >= 1,
      { timeout: 60_000 },
    )
    await pageCh03.unroute("**/v1/operations/spatial.reconstruct")
    const guardedCount = Number(
      await pageCh03.getAttribute('[data-testid="study-workspace-view"]', "data-guarded-late-completions"),
    )
    assert(
      (await pageCh03.getAttribute('[data-testid="surface-3d-panel"]', "data-mesh-ref")) === r3MeshRefStr,
      "Delayed @1 completion overwrote active @3 surface!",
    )
    await pageCh03.waitForTimeout(700)
    await pageCh03.screenshot({ path: join(shotsDir, "ch03-04-stale-guard-preserved.png") })

    await saveRecordedVideo(pageCh03, join(liveDir, "ch03-vtk-3d-cancel-history.webm"))
    await ctxCh03.close()

    const [r3MeshId, r3MeshRevRaw] = r3MeshRefStr.split("@")
    const r3MeshRefObj = { id: r3MeshId, revision: Number(r3MeshRevRaw) }
    const preRestartMesh3 = await proj.spatial.inspectMesh(r3MeshRefObj)

    const ch03Receipt = {
      r1MeshRef: r1MeshRefStr,
      r3MeshRef: r3MeshRefStr,
      r3Triangles: preRestartMesh3.triangleCount,
      r3Vertices: preRestartMesh3.vertexCount,
      r3SourceMaskVolumeMm3: Number(preRestartMesh3.sourceMaskVolumeMm3.toFixed(6)),
      r3WebglPixels,
      liverFormalMesh: {
        meshRef: `${heavyLiverRes.output.mesh.id}@${heavyLiverRes.output.mesh.revision}`,
        vertices: heavyLiverRes.output.vertexCount,
        triangles: heavyLiverRes.output.triangleCount,
        slicerParityExact: true,
      },
      dualPoolTelemetry: {
        totalLogicalCores: healthAfterHeavy.scheduler.totalLogicalCores,
        reservedInteractiveCores: healthAfterHeavy.scheduler.reservedInteractiveCores,
        maxNativeThreads: healthAfterHeavy.scheduler.maxNativeThreads,
        maxBackgroundConcurrency: healthAfterHeavy.scheduler.maxBackgroundConcurrency,
        interactivePoolLazyModulesLoaded: healthAfterHeavy.scheduler.interactivePoolLazyModulesLoaded,
        distinctWorkerPids:
          healthAfterHeavy.scheduler.interactiveWorkerPid !== healthAfterHeavy.scheduler.backgroundWorkerPid,
        interactivePidPreservedAcrossCancel: interactivePidBeforeCancel === interactivePidAfterCancel,
        concurrentSliceLatenciesMs,
      },
      cancelDrill: {
        cancelledJobId,
        terminalStatus: cancelledJobRecord.status,
        cancelConfirmedMs,
        meshCountBeforeCancel,
        meshCountAfterCancel,
        totalArtifactsBeforeCancel,
        totalArtifactsAfterCancel,
        unpublishedIntermediateArtifacts: totalArtifactsAfterCancel - totalArtifactsBeforeCancel,
      },
      lateCompletionGuard: {
        guardedLateCompletionCount: guardedCount,
        preservedActiveMeshRef: r3MeshRefStr,
      },
    }
    recordLog("ch03_vtk_cancel_guard_verified", ch03Receipt)

    // -------------------------------------------------------------------------
    // RECORDING 4 — CH 04 (MS-31):
    //   Save Distinct Scene 2 (@3, refine + 3D, W/L 400/40, Liver hidden, lateral) ->
    //   Switch Live Between Scene 1 (@1) and Scene 2 (@3) -> Verify medicalDigestUnchanged: true!
    // -------------------------------------------------------------------------
    const ctxCh04 = await browser.newContext({
      viewport: { width: 1400, height: 880 },
      recordVideo: { dir: videoTmpDir, size: { width: 1400, height: 880 } },
    })
    await attachStrictOfflineGuard(ctxCh04, externalRequests)
    const pageCh04 = await ctxCh04.newPage()
    attachErrorListeners(pageCh04)

    await pageCh04.goto(studyUrl, { waitUntil: "networkidle" })
    await pageCh04.waitForSelector('[data-testid="study-workspace-view"]', { timeout: 25_000 })
    await pageCh04.waitForFunction(
      () => document.querySelector('[data-testid="canvas-hydration-status"]')?.textContent?.includes("3D MPR 就绪"),
      { timeout: 35_000 },
    )
    await ensureSliceZ(pageCh04, TARGET_SLICE_Z)
    await pageCh04.click(`[data-testid="segment-select-${tumorSeg.segmentId}"]`)
    await pageCh04.waitForFunction(
      (expectedMesh) =>
        document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-ref") === expectedMesh &&
        Number(document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-rendered-surfaces") ?? "0") >= 1,
      r3MeshRefStr,
      { timeout: 35_000 },
    )
    await pageCh04.waitForTimeout(500)

    // Configure & Save Scene 2 (refine + 3D, W/L 400/40, Liver hidden, lateral camera, @3)
    await pageCh04.click('[data-testid="mode-refine-btn"]')
    await pageCh04.waitForTimeout(450)
    await pageCh04.click('[data-testid="wl-preset-abdomen"]')
    await pageCh04.waitForTimeout(350)
    await pageCh04.click(`[data-testid="segment-vis-${liverSeg.segmentId}"]`)
    await pageCh04.waitForTimeout(350)
    await pageCh04.click('[data-testid="camera3d-preset-lateral"]')
    await pageCh04.waitForTimeout(450)
    await pageCh04.fill('[data-testid="scene-name-input"]', "场景 2 · 病灶精修视图 (@3)")
    await pageCh04.click('[data-testid="scene-save-btn"]')
    await pageCh04.waitForFunction(
      () => document.querySelectorAll('[data-testid^="scene-item-"]').length >= 3,
      { timeout: 15_000 },
    )
    const scene2RefStr = await pageCh04.getAttribute('[data-testid="study-workspace-view"]', "data-active-scene-ref")
    assert(scene2RefStr && scene2RefStr !== scene1RefStr, `Expected distinct Scene 2 ref, got ${scene2RefStr}`)

    // Confirm saving Scene 2 NEVER mutated medical segmentation revision count!
    const segArtAfterScene2 = (await proj.artifacts.list({ kind: "segmentation" })).items.find(
      (a) => a.id === segOut.segmentation.id,
    )
    assert(segArtAfterScene2?.latestRevision === 3, `Saving Scene 2 mutated seg revision to ${segArtAfterScene2?.latestRevision}`)
    await pageCh04.waitForTimeout(600)
    await pageCh04.screenshot({ path: join(shotsDir, "ch04-01-scene2-saved.png") })

    const scene1Id = scene1RefStr.split("@")[0]
    const scene2Id = scene2RefStr.split("@")[0]

    // Switch to Scene 1 -> verify MPR, Liver visible, anterior camera, @1 pinned, medicalDigestUnchanged=true
    await pageCh04.click(`[data-testid="scene-reopen-${scene1Id}"]`)
    await pageCh04.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="active-restored-scene-banner"]')?.getAttribute("data-scene-ref") === expectedRef,
      scene1RefStr,
      { timeout: 15_000 },
    )
    await pageCh04.waitForTimeout(900)
    const ch04Restored1 = await pageCh04.evaluate((liverId) => ({
      viewMode: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-view-mode"),
      displayedSegRef: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-displayed-seg-ref"),
      liverVisible: document.querySelector(`[data-testid="segment-row-${liverId}"]`)?.getAttribute("data-visible"),
      cameraAzimuth: document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-camera-azimuth"),
      digestUnchanged: document.querySelector('[data-testid="active-restored-scene-banner"]')?.getAttribute("data-digest-unchanged"),
      pinnedBannerVisible: document.querySelector('[data-testid="pinned-scene-revision-banner"]') !== null,
    }), liverSeg.segmentId)
    assert(ch04Restored1.viewMode === "mpr" && ch04Restored1.liverVisible === "true" && ch04Restored1.digestUnchanged === "true", "Scene 1 switch check failed")
    await pageCh04.screenshot({ path: join(shotsDir, "ch04-02-scene1-switched.png") })

    // Switch back to Scene 2 -> verify refine, Liver hidden, lateral camera, @3 active, medicalDigestUnchanged=true
    await pageCh04.click(`[data-testid="scene-reopen-${scene2Id}"]`)
    await pageCh04.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="active-restored-scene-banner"]')?.getAttribute("data-scene-ref") === expectedRef,
      scene2RefStr,
      { timeout: 15_000 },
    )
    await pageCh04.waitForTimeout(900)
    const ch04Restored2 = await pageCh04.evaluate((liverId) => ({
      viewMode: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-view-mode"),
      displayedSegRef: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-displayed-seg-ref"),
      liverVisible: document.querySelector(`[data-testid="segment-row-${liverId}"]`)?.getAttribute("data-visible"),
      cameraAzimuth: document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-camera-azimuth"),
      digestUnchanged: document.querySelector('[data-testid="active-restored-scene-banner"]')?.getAttribute("data-digest-unchanged"),
    }), liverSeg.segmentId)
    assert(ch04Restored2.viewMode === "refine" && ch04Restored2.liverVisible === "false" && ch04Restored2.digestUnchanged === "true", "Scene 2 switch check failed")
    assert(ch04Restored2.cameraAzimuth !== ch04Restored1.cameraAzimuth, "Scene 1 & 2 camera azimuths matched!")
    await pageCh04.screenshot({ path: join(shotsDir, "ch04-03-scene2-switched.png") })

    await saveRecordedVideo(pageCh04, join(liveDir, "ch04-two-scenes-digest-parity.webm"))
    await ctxCh04.close()

    const ch04Receipt = {
      scene1Ref: scene1RefStr,
      scene2Ref: scene2RefStr,
      segLatestRevisionAfterSaves: segArtAfterScene2.latestRevision,
      restored1: ch04Restored1,
      restored2: ch04Restored2,
    }
    recordLog("ch04_two_scenes_verified", ch04Receipt)

    // Snapshot pre-restart ground truth from Core before full shutdown
    const preRestartSeg3 = await proj.segmentations.inspect(segOut.segmentation.id, 3)
    const preRestartTumor3 = preRestartSeg3.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const preRestartDiff13 = (await proj.history.diff({
      from: { id: segOut.segmentation.id, revision: 1 },
      to: { id: segOut.segmentation.id, revision: 3 },
    })).segments.find((s) => s.segmentId === tumorSeg.segmentId)

    const [r3MeasId, r3MeasRevRaw] = r3MeasRefStr.split("@")
    const r3MeasRefObj = { id: r3MeasId, revision: Number(r3MeasRevRaw) }
    const scene1RefObj = { id: scene1Id, revision: Number(scene1RefStr.split("@")[1]) }
    const scene2RefObj = { id: scene2Id, revision: Number(scene2RefStr.split("@")[1]) }

    // =========================================================================
    // CH 05 (MS-32): COMPLETE SHUTDOWN (Browser + Core) -> VERIFY PORT DOWN ->
    //   OFFLINE RESTART -> 3-ENTRYPOINT EXACT PARITY (CLI == TS SDK == Web Studio)
    // =========================================================================
    assert(externalRequests.length === 0, `Pre-restart Chromium made external requests: ${JSON.stringify(externalRequests)}`)
    const oldBaseUrl = coreService.baseUrl
    await browser.close()
    browser = null
    await coreService.stop()
    coreService = null

    let coreDownVerified = false
    try {
      await fetch(`${oldBaseUrl}/v1/health`, { signal: AbortSignal.timeout(1500) })
    } catch {
      coreDownVerified = true
    }
    assert(coreDownVerified, "Core server still responded after stop()!")

    // Restart Core completely offline on the exact same workspaceDir
    coreService = await ensureWorkspaceService({
      workspaceDir,
      workspaceId: WORKSPACE_ID,
      hostName: "m3ship-alpha1-offline-restarted",
      mode: "standalone",
      port: CORE_PORT,
      persistentWorker: true,
      allowedImportRoots: [packDir],
      allowedBrowserOrigins: [STUDIO_ORIGIN],
      initialCredentials: buildCoreCredentials(),
    })
    const restartedHealth = await fetchCoreHealth(coreService.baseUrl, CLI_TOKEN)
    assert(restartedHealth.status === "ok", "Restarted Core health failed")

    // --- Entrypoint 1: CLI (fresh offline process) ---
    const cliEnv = {
      MS_SERVICE_URL: coreService.baseUrl,
      MS_TOKEN: CLI_TOKEN,
      MS_WORKSPACE_ID: WORKSPACE_ID,
      MS_PROJECT_ID: PROJECT_ID,
    }
    const cliSeg3 = await runMedicalCliJson(
      ["segmentation", "inspect", "--segmentation", `${segOut.segmentation.id}@3`, "--json"],
      cliEnv,
    )
    const cliDiff13 = await runMedicalCliJson(
      ["history", "diff", "--artifact", segOut.segmentation.id, "--from", "1", "--to", "3", "--json"],
      cliEnv,
    )
    const cliMeas3 = await runMedicalCliJson(["artifacts", "get", r3MeasRefStr, "--json"], cliEnv)
    const cliLandmark = await runMedicalCliJson(["artifacts", "get", landmarkRefStr, "--json"], cliEnv)
    const cliMesh3 = await runMedicalCliJson(["spatial", "inspect-mesh", "--mesh", r3MeshRefStr, "--json"], cliEnv)
    const cliScene1 = await runMedicalCliJson(["scene", "inspect", "--scene", scene1RefStr, "--json"], cliEnv)
    const cliScene2 = await runMedicalCliJson(["scene", "inspect", "--scene", scene2RefStr, "--json"], cliEnv)
    const cliCancelledJob = await runMedicalCliJson(["jobs", "status", cancelledJobId, "--json"], cliEnv)
    assert(cliCancelledJob.ok === true && cliCancelledJob.data.status === "cancelled", "CLI cancelled job check failed")

    // --- Entrypoint 2: TypeScript SDK (fresh offline client) ---
    const sdkAfter = createClient({
      baseUrl: coreService.baseUrl,
      workspaceId: WORKSPACE_ID,
      token: CLI_TOKEN,
    })
    const projAfter = sdkAfter.projects.open(PROJECT_ID, { workspaceId: WORKSPACE_ID })
    const sdkSeg3 = await projAfter.segmentations.inspect(segOut.segmentation.id, 3)
    const sdkDiff13 = await projAfter.history.diff({
      from: { id: segOut.segmentation.id, revision: 1 },
      to: { id: segOut.segmentation.id, revision: 3 },
    })
    const sdkMeas3 = await projAfter.artifacts.getRevision(r3MeasRefObj.id, r3MeasRefObj.revision)
    const sdkLandmark = await projAfter.artifacts.getRevision(landmarkRef.id, landmarkRef.revision)
    const sdkMesh3 = await projAfter.spatial.inspectMesh(r3MeshRefObj)
    const sdkScene1 = await projAfter.scenes.inspect(scene1RefObj)
    const sdkScene2 = await projAfter.scenes.inspect(scene2RefObj)

    // --- Entrypoint 3: Fresh Offline Chromium Web Studio (RECORDING 5 — CH 05) ---
    browser = await launchHeadlessChromium(chromiumExe)
    const ctxCh05 = await browser.newContext({
      viewport: { width: 1400, height: 880 },
      recordVideo: { dir: videoTmpDir, size: { width: 1400, height: 880 } },
    })
    await attachStrictOfflineGuard(ctxCh05, externalRequests)
    const pageCh05 = await ctxCh05.newPage()
    attachErrorListeners(pageCh05)

    const postRestartUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreService.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(STUDIO_TOKEN)}&projectId=${encodeURIComponent(PROJECT_ID)}&volumeId=${encodeURIComponent(studyOut.volume.id)}&sliceIndex=${TARGET_SLICE_Z}`
    await pageCh05.goto(postRestartUrl, { waitUntil: "networkidle" })
    await pageCh05.waitForSelector('[data-testid="study-workspace-view"]', { timeout: 25_000 })
    await pageCh05.waitForFunction(
      () => document.querySelector('[data-testid="canvas-hydration-status"]')?.textContent?.includes("3D MPR 就绪"),
      { timeout: 35_000 },
    )
    await ensureSliceZ(pageCh05, TARGET_SLICE_Z)
    await pageCh05.click(`[data-testid="segment-select-${tumorSeg.segmentId}"]`)
    await pageCh05.waitForFunction(
      ({ expectedSegRef, expectedMeshRef, expectedLmId }) => {
        const digestEl = document.querySelector('[data-testid="inspector-mask-digest"]')
        const volEl = document.querySelector('[data-testid="spatial-volume-card"]')
        const deltaEl = document.querySelector('[data-testid="spatial-volume-delta-card"]')
        const panelEl = document.querySelector('[data-testid="surface-3d-panel"]')
        const lmEl = document.querySelector(`[data-testid="landmark-item-${expectedLmId}"]`)
        const scenesCount = document.querySelectorAll('[data-testid^="scene-item-"]').length
        return (
          Boolean(digestEl?.getAttribute("data-seg-logical-digest")) &&
          Boolean(digestEl?.getAttribute("data-segment-mask-digest")) &&
          volEl?.getAttribute("data-source-ref") === expectedSegRef &&
          deltaEl?.getAttribute("data-parity-ok") === "true" &&
          panelEl?.getAttribute("data-mesh-ref") === expectedMeshRef &&
          Number(panelEl?.getAttribute("data-rendered-surfaces") ?? "0") >= 1 &&
          lmEl !== null &&
          scenesCount >= 3
        )
      },
      {
        expectedSegRef: `${segOut.segmentation.id}@3`,
        expectedMeshRef: r3MeshRefStr,
        expectedLmId: landmarkRef.id,
      },
      { timeout: 45_000 },
    )
    await pageCh05.waitForTimeout(900)
    const postRestartWebglPixels = await sampleWebglNonBackgroundPixels(pageCh05)
    assert(postRestartWebglPixels.ok && postRestartWebglPixels.nonBgCount > 50, "Post-restart WebGL2 surface blank!")

    const webStudioState = await pageCh05.evaluate((lmId) => {
      const digestEl = document.querySelector('[data-testid="inspector-mask-digest"]')
      const volEl = document.querySelector('[data-testid="spatial-volume-card"]')
      const deltaEl = document.querySelector('[data-testid="spatial-volume-delta-card"]')
      const panelEl = document.querySelector('[data-testid="surface-3d-panel"]')
      const lmEl = document.querySelector(`[data-testid="landmark-item-${lmId}"]`)
      return {
        currentRevisionText: document.querySelector('[data-testid="status-current-revision"]')?.textContent?.trim(),
        segLogicalDigest: digestEl?.getAttribute("data-seg-logical-digest"),
        tumorMaskDigest: digestEl?.getAttribute("data-segment-mask-digest"),
        volumeSourceRef: volEl?.getAttribute("data-source-ref"),
        volumeMeasRef: volEl?.getAttribute("data-measurement-ref"),
        volumeAuditBasis: document.querySelector('[data-testid="volume-audit-basis"]')?.textContent?.trim(),
        volumeVoxelsText: document.querySelector('[data-testid="volume-voxel-count"]')?.textContent?.trim(),
        volumeMm3Text: document.querySelector('[data-testid="volume-value-mm3"]')?.textContent?.trim(),
        volumeMlText: document.querySelector('[data-testid="volume-value-ml"]')?.textContent?.trim(),
        deltaParityOk: deltaEl?.getAttribute("data-parity-ok"),
        deltaAddedText: document.querySelector('[data-testid="delta-added-voxels"]')?.textContent?.trim(),
        deltaRemovedText: document.querySelector('[data-testid="delta-removed-voxels"]')?.textContent?.trim(),
        deltaNetText: document.querySelector('[data-testid="delta-net-voxels"]')?.textContent?.trim(),
        deltaMm3Text: document.querySelector('[data-testid="delta-volume-mm3"]')?.textContent?.trim(),
        meshRef: panelEl?.getAttribute("data-mesh-ref"),
        meshSourceRef: panelEl?.getAttribute("data-mesh-source-ref"),
        meshRole: panelEl?.getAttribute("data-mesh-role"),
        meshTriangles: Number(panelEl?.getAttribute("data-mesh-triangles") ?? "0"),
        meshSourceMaskVolumeMm3: Number(panelEl?.getAttribute("data-mesh-source-mask-volume-mm3") ?? "0"),
        landmarkRef: lmEl?.getAttribute("data-landmark-ref"),
        landmarkLabel: lmEl?.getAttribute("data-landmark-label"),
        landmarkPointLpsRaw: lmEl?.getAttribute("data-point-lps"),
      }
    }, landmarkRef.id)
    await pageCh05.screenshot({ path: join(shotsDir, "ch05-01-post-restart-studio-r3.png") })

    // Reopen Scene 1 & Scene 2 after restart
    await pageCh05.click(`[data-testid="scene-reopen-${scene1Id}"]`)
    await pageCh05.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="active-restored-scene-banner"]')?.getAttribute("data-scene-ref") === expectedRef,
      scene1RefStr,
      { timeout: 15_000 },
    )
    await pageCh05.waitForTimeout(700)
    const postWebScene1 = await pageCh05.evaluate((liverId) => ({
      layout: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-view-mode"),
      liverVisible: document.querySelector(`[data-testid="segment-row-${liverId}"]`)?.getAttribute("data-visible"),
      digestUnchanged: document.querySelector('[data-testid="active-restored-scene-banner"]')?.getAttribute("data-digest-unchanged"),
    }), liverSeg.segmentId)

    await pageCh05.click(`[data-testid="scene-reopen-${scene2Id}"]`)
    await pageCh05.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="active-restored-scene-banner"]')?.getAttribute("data-scene-ref") === expectedRef,
      scene2RefStr,
      { timeout: 15_000 },
    )
    await pageCh05.waitForTimeout(700)
    const postWebScene2 = await pageCh05.evaluate((liverId) => ({
      layout: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-view-mode"),
      liverVisible: document.querySelector(`[data-testid="segment-row-${liverId}"]`)?.getAttribute("data-visible"),
      digestUnchanged: document.querySelector('[data-testid="active-restored-scene-banner"]')?.getAttribute("data-digest-unchanged"),
    }), liverSeg.segmentId)
    await pageCh05.screenshot({ path: join(shotsDir, "ch05-02-post-restart-scene2.png") })

    await saveRecordedVideo(pageCh05, join(liveDir, "ch05-post-restart-offline-studio.webm"))
    await ctxCh05.close()

    // Strict Item-by-Item 3-Entrypoint Parity Assertions (Pre-Restart == CLI == SDK == Web Studio)
    const cliTumor3 = cliSeg3.data.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const sdkTumor3 = sdkSeg3.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const cliTumorDiff = cliDiff13.data.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const sdkTumorDiff = sdkDiff13.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const cliMeas3Seg = cliMeas3.data.payload.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const sdkMeas3Seg = sdkMeas3.payload.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const webVoxelsParsed = Number(webStudioState.volumeVoxelsText.replace(/[^\d]/g, ""))
    const webDeltaNetParsed = Number(webStudioState.deltaNetText.replace(/[^\d+-]/g, ""))
    const webDeltaMm3Parsed = Number.parseFloat(webStudioState.deltaMm3Text.replace(/[^\d.+-]/g, ""))
    const webLandmarkLps = webStudioState.landmarkPointLpsRaw.split(",").map(Number)

    assert(
      preRestartSeg3.segmentationLogicalDigestSha256 === cliSeg3.data.segmentationLogicalDigestSha256 &&
        cliSeg3.data.segmentationLogicalDigestSha256 === sdkSeg3.segmentationLogicalDigestSha256 &&
        sdkSeg3.segmentationLogicalDigestSha256 === webStudioState.segLogicalDigest,
      "segmentationLogicalDigestSha256 mismatch across 3 entrypoints!",
    )
    assert(
      preRestartTumor3.logicalMaskSha256 === cliTumor3.logicalMaskSha256 &&
        cliTumor3.logicalMaskSha256 === sdkTumor3.logicalMaskSha256 &&
        sdkTumor3.logicalMaskSha256 === webStudioState.tumorMaskDigest,
      "Tumor_1 logicalMaskSha256 mismatch across 3 entrypoints!",
    )
    assert(
      preRestartTumor3.voxelCount === cliTumor3.voxelCount &&
        cliTumor3.voxelCount === sdkTumor3.voxelCount &&
        sdkTumor3.voxelCount === cliMeas3Seg.voxelCount &&
        sdkMeas3Seg.voxelCount === webVoxelsParsed,
      "Tumor_1 @3 voxelCount mismatch across 3 entrypoints!",
    )
    assert(
      preRestartDiff13.netDeltaVoxels === cliTumorDiff.netDeltaVoxels &&
        cliTumorDiff.netDeltaVoxels === sdkTumorDiff.netDeltaVoxels &&
        sdkTumorDiff.netDeltaVoxels === webDeltaNetParsed,
      "Tumor_1 netDeltaVoxels mismatch across 3 entrypoints!",
    )
    const exactFormulaDeltaMm3 = sdkTumorDiff.netDeltaVoxels * sdkMeas3Seg.voxelVolumeMm3
    assert(
      Math.abs(cliTumorDiff.volumeDeltaMm3 - exactFormulaDeltaMm3) <= 1e-4 &&
        Math.abs(sdkTumorDiff.volumeDeltaMm3 - exactFormulaDeltaMm3) <= 1e-4 &&
        Math.abs(webDeltaMm3Parsed - exactFormulaDeltaMm3) <= 0.01 &&
        webStudioState.deltaParityOk === "true",
      "Volume delta formula parity mismatch across 3 entrypoints!",
    )
    const cliLps = cliLandmark.data.payload.pointLPS
    const sdkLps = sdkLandmark.payload.pointLPS
    for (let i = 0; i < 3; i += 1) {
      assert(
        Math.abs(cliLps[i] - tumorLandmarkSpec.lpsMm[i]) <= 1e-6 &&
          Math.abs(sdkLps[i] - tumorLandmarkSpec.lpsMm[i]) <= 1e-6 &&
          Math.abs(webLandmarkLps[i] - tumorLandmarkSpec.lpsMm[i]) <= 1e-6,
        `LPS landmark axis ${i} mismatch!`,
      )
    }
    assert(
      preRestartMesh3.mesh.id === cliMesh3.data.mesh.id &&
        cliMesh3.data.mesh.id === sdkMesh3.mesh.id &&
        `${sdkMesh3.mesh.id}@${sdkMesh3.mesh.revision}` === webStudioState.meshRef &&
        cliMesh3.data.sourceSegmentation.revision === 3 &&
        sdkMesh3.sourceSegmentation.revision === 3 &&
        webStudioState.meshSourceRef === `${segOut.segmentation.id}@3` &&
        cliMesh3.data.meshRole === "formal" &&
        sdkMesh3.meshRole === "formal" &&
        webStudioState.meshRole === "formal" &&
        cliMesh3.data.triangleCount === sdkMesh3.triangleCount &&
        sdkMesh3.triangleCount === webStudioState.meshTriangles &&
        Math.abs(cliMesh3.data.sourceMaskVolumeMm3 - sdkMesh3.sourceMaskVolumeMm3) <= 1e-6 &&
        Math.abs(sdkMesh3.sourceMaskVolumeMm3 - webStudioState.meshSourceMaskVolumeMm3) <= 1e-6,
      "Formal 3D surface provenance mismatch across 3 entrypoints!",
    )
    assert(
      cliScene1.data.medicalDigestUnchanged === true &&
        sdkScene1.medicalDigestUnchanged === true &&
        postWebScene1.digestUnchanged === "true" &&
        cliScene2.data.medicalDigestUnchanged === true &&
        sdkScene2.medicalDigestUnchanged === true &&
        postWebScene2.digestUnchanged === "true",
      "Saved scenes post-restart parity failed!",
    )
    const volRev1Final = await projAfter.artifacts.getRevision(studyOut.volume.id, 1)
    const segRev1Final = await projAfter.artifacts.getRevision(segOut.segmentation.id, 1)
    assert(volRev1Final.contentSha256 === volRev1Before.contentSha256, "Original CT digest mutated!")
    assert(segRev1Final.contentSha256 === segRev1Before.contentSha256, "Reference seg@1 digest mutated!")
    assert(externalRequests.length === 0, `External requests detected: ${JSON.stringify(externalRequests)}`)
    assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join(" | ")}`)
    assert(pageErrors.length === 0, `Page errors: ${pageErrors.join(" | ")}`)

    const ch05Receipt = {
      coreDownVerified,
      restartedHealthOk: restartedHealth.status === "ok",
      externalBrowserRequests: externalRequests.length,
      pinnedSegmentationRef: `${segOut.segmentation.id}@3`,
      segmentationLogicalDigestSha256: sdkSeg3.segmentationLogicalDigestSha256,
      tumorLogicalMaskSha256: sdkTumor3.logicalMaskSha256,
      voxelCounts: {
        baselineR1: preRestartDiff13.voxelCountBefore,
        editedR3: sdkTumor3.voxelCount,
        added: sdkTumorDiff.addedVoxels,
        removed: sdkTumorDiff.removedVoxels,
        net: sdkTumorDiff.netDeltaVoxels,
        cli: cliTumor3.voxelCount,
        sdk: sdkTumor3.voxelCount,
        webStudio: webVoxelsParsed,
      },
      volumeAndDeltaMm3: {
        r3VolumeMm3: Number(sdkMeas3Seg.volumeMm3.toFixed(6)),
        r3VolumeMl: Number(sdkMeas3Seg.volumeMl.toFixed(6)),
        exactFormulaDeltaMm3: Number(exactFormulaDeltaMm3.toFixed(6)),
        cliDeltaMm3: Number(cliTumorDiff.volumeDeltaMm3.toFixed(6)),
        sdkDeltaMm3: Number(sdkTumorDiff.volumeDeltaMm3.toFixed(6)),
        webStudioDeltaMm3: webDeltaMm3Parsed,
      },
      savedLpsLandmark: {
        ref: landmarkRefStr,
        label: "Tumor_1_Interior_LPS",
        cliLps,
        sdkLps,
        webStudioLps: webLandmarkLps,
      },
      formal3DSurface: {
        meshRef: r3MeshRefStr,
        sourceSegmentation: `${segOut.segmentation.id}@3`,
        meshRole: sdkMesh3.meshRole,
        triangles: sdkMesh3.triangleCount,
        sourceMaskVolumeMm3: Number(sdkMesh3.sourceMaskVolumeMm3.toFixed(6)),
        postRestartWebglNonBgPixels: postRestartWebglPixels.nonBgCount,
      },
      savedScenes: {
        scene1Ref: scene1RefStr,
        scene2Ref: scene2RefStr,
        cliScene1Unchanged: cliScene1.data.medicalDigestUnchanged,
        sdkScene1Unchanged: sdkScene1.medicalDigestUnchanged,
        webScene1: postWebScene1,
        cliScene2Unchanged: cliScene2.data.medicalDigestUnchanged,
        sdkScene2Unchanged: sdkScene2.medicalDigestUnchanged,
        webScene2: postWebScene2,
      },
      cancelledJobPostRestartStatus: cliCancelledJob.data.status,
    }
    recordLog("ch05_three_entry_restart_parity_verified", {
      pinnedRef: ch05Receipt.pinnedSegmentationRef,
      segDigest: ch05Receipt.segmentationLogicalDigestSha256.slice(0, 16),
      externalRequests: ch05Receipt.externalBrowserRequests,
    })

    const finalReceipts = {
      ok: true,
      ticket: "MS-33",
      issue: "#35",
      planTask: "SHIP-3",
      integratedCommit: "2ff14770aaff7bcf70639a89b9ed1ef250574a65",
      dataset: "TCIA CRLM-CT-1005 (CC BY 4.0, DOI 10.7937/QXK2-QG03)",
      offlineGuarantees: {
        clearedEnvKeys: FORBIDDEN_OFFLINE_ENV_KEYS,
        externalBrowserRequests: externalRequests.length,
        modelApiCalls: 0,
      },
      resources: {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        volumeRef: `${studyOut.volume.id}@${studyOut.volume.revision}`,
        segmentationBaseRef: `${segOut.segmentation.id}@1`,
        segmentationFinalRef: `${segOut.segmentation.id}@3`,
        volRev1Sha256: volRev1Before.contentSha256,
        segRev1Sha256: segRev1Before.contentSha256,
        seg1LogicalDigestSha256: segInspect1.segmentationLogicalDigestSha256,
        tumorSegId: tumorSeg.segmentId,
        liverSegId: liverSeg.segmentId,
      },
      ch01: { pack: ch01PackReceipt, origins: originBadgesR1 },
      ch02: ch02Receipt,
      ch03: ch03Receipt,
      ch04: ch04Receipt,
      ch05: ch05Receipt,
      consoleErrors,
      pageErrors,
    }

    assert(!hasLeakedPathInJson(finalReceipts), "M3 Ship live receipts leaked a local host path!")
    writeFileSync(reportPath, `${JSON.stringify(finalReceipts, null, 2)}\n`, "utf8")
    console.log("[ms33-ship] ALL 5 LIVE CHAPTERS + 3-ENTRY RESTART PARITY PASSED! Zero path leaks, zero browser errors.")
  } finally {
    if (prevStepDelay === undefined) {
      delete process.env.MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS
    } else {
      process.env.MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS = prevStepDelay
    }
    restoreEnv()
    if (browser) await browser.close().catch(() => {})
    if (coreService) await coreService.stop().catch(() => {})
    if (studioServer) await studioServer.close().catch(() => {})
  }
}

main().catch((err) => {
  console.error("[ms33-ship] FAILED:", err)
  process.exitCode = 1
})
