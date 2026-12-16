import { execFile } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { homedir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { chromium } from "playwright-core"
import {
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "../packages/contracts/dist/index.js"
import { createClient } from "../packages/sdk/dist/index.js"
import {
  pixelToWorldLPS,
  voxelToWorldLPS,
  worldLPSToPixel,
  worldLPSToVoxel,
} from "../packages/spatial/dist/index.js"
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"

const execFileAsync = promisify(execFile)
const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const CLI_DIST = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")
const STUDIO_DIST_DIR = resolve(REPO_ROOT, "apps", "studio", "dist")
const HOST_DIST_DIR = resolve(REPO_ROOT, "integrations", "host-example", "dist")

const CORE_PORT = Number(process.env.MS26_CORE_PORT ?? 42601)
const STUDIO_PORT = Number(process.env.MS26_STUDIO_PORT ?? 42602)
const HOST_PORT = Number(process.env.MS26_HOST_PORT ?? 42603)
const STUDIO_ORIGIN = `http://127.0.0.1:${STUDIO_PORT}`
const HOST_ORIGIN = `http://127.0.0.1:${HOST_PORT}`

const WORKSPACE_ID = "ws-m2-ship"
const PROJECT_A_ID = "proj-m2ship-a"
const PROJECT_B_ID = "proj-m2ship-b"
const TARGET_SLICE_Z = 87
const LANDMARK_VOXEL = [124, 167, 87]

const CLI_TOKEN = "ms_cli_m2ship_admin_token_v1"
const STUDIO_TOKEN = "ms_browser_m2ship_studio_owner_token_v1"
const HOST_TOKEN = "ms_browser_m2ship_host_owner_token_v1"

function findCrlmData() {
  const candidates = [
    resolve(REPO_ROOT, ".scratch", "data"),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data"),
  ]
  for (const dataRoot of candidates) {
    const ctDir = join(dataRoot, "tcia-crlm", "ct")
    const segDir = join(dataRoot, "tcia-crlm", "seg")
    if (existsSync(ctDir) && existsSync(segDir)) {
      const ctFiles = readdirSync(ctDir)
        .filter((f) => f.toLowerCase().endsWith(".dcm"))
        .sort()
        .map((f) => join(ctDir, f))
      const segFiles = readdirSync(segDir)
        .filter((f) => f.toLowerCase().endsWith(".dcm"))
        .sort()
        .map((f) => join(segDir, f))
      if (ctFiles.length >= 2 && segFiles.length >= 1) {
        return { dataRoot, ctDir, ctFiles, segFile: segFiles[0] }
      }
    }
  }
  throw new Error("TCIA CRLM-CT-1005 data not found under .scratch/data/tcia-crlm")
}

function findScratchShipRoot() {
  if (process.env.MS26_SCRATCH_DIR) {
    return resolve(process.env.MS26_SCRATCH_DIR)
  }
  const parentScratch = resolve(REPO_ROOT, "..", "..", ".scratch")
  if (existsSync(parentScratch)) {
    return join(parentScratch, "m2-ship")
  }
  return resolve(REPO_ROOT, ".scratch", "m2-ship")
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
  throw new Error("Pre-installed Playwright Chromium not found. Set MS_CHROMIUM_PATH.")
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

function startStaticServer(distDir, port, spaFallback = false) {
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

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`)
}

function euclid3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

function xorSliceDiffCount(a, b) {
  assert(a.length === b.length, `Mask length mismatch: ${a.length} vs ${b.length}`)
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    if ((a[i] ? 1 : 0) !== (b[i] ? 1 : 0)) diff += 1
  }
  return diff
}

async function runCliJson(args, { allowNonZero = false } = {}) {
  try {
    const res = await execFileAsync(process.execPath, [CLI_DIST, ...args], {
      cwd: REPO_ROOT,
      maxBuffer: 32 * 1024 * 1024,
    })
    return { exitCode: 0, parsed: JSON.parse(res.stdout), rawStdout: res.stdout }
  } catch (err) {
    if (allowNonZero) {
      let parsed = null
      try {
        parsed = JSON.parse(err.stdout || "{}")
      } catch {
        parsed = null
      }
      return {
        exitCode: typeof err.code === "number" ? err.code : 1,
        parsed,
        rawStdout: err.stdout || "",
        rawStderr: err.stderr || "",
      }
    }
    throw err
  }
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
        actorId: "m2ship-cli-verifier",
        principalKind: "cli",
        allowedWorkspaces: [WORKSPACE_ID],
        allowedProjects: ["*"],
        permissions: fullPerms,
      },
    },
    {
      token: STUDIO_TOKEN,
      principal: {
        actorId: "m2ship-studio-researcher",
        principalKind: "browser",
        origin: STUDIO_ORIGIN,
        allowedWorkspaces: [WORKSPACE_ID],
        allowedProjects: ["*"],
        permissions: fullPerms,
      },
    },
    {
      token: HOST_TOKEN,
      principal: {
        actorId: "m2ship-minimal-host",
        principalKind: "browser",
        origin: HOST_ORIGIN,
        allowedWorkspaces: [WORKSPACE_ID],
        allowedProjects: [PROJECT_A_ID, PROJECT_B_ID],
        permissions: fullPerms,
      },
    },
  ]
}

async function startCore(workspaceDir, allowedImportRoots) {
  const svc = await ensureWorkspaceService({
    workspaceDir,
    workspaceId: WORKSPACE_ID,
    hostName: "m2ship-integrated-core",
    mode: "standalone",
    port: CORE_PORT,
    persistentWorker: true,
    allowedImportRoots,
    initialCredentials: buildCoreCredentials(),
  })
  assert(svc.role === "owner", "Expected fresh owned Core service instance")
  return svc
}

async function checkHudNonOcclusion(page, planes) {
  return page.evaluate((planeList) => {
    const rectsOverlap = (a, b) =>
      !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom)
    const violations = []
    for (const plane of planeList) {
      const protectedIds = [
        `orient-${plane}-top`,
        `orient-${plane}-bottom`,
        `orient-${plane}-left`,
        `orient-${plane}-right`,
        `scale-bar-${plane}`,
      ]
      const hudIds = [
        `hud-topleft-${plane}`,
        `hud-topright-${plane}`,
        `hud-tool-feedback-${plane}`,
      ]
      for (const pid of protectedIds) {
        const pel = document.querySelector(`[data-testid="${pid}"]`)
        if (!pel) {
          violations.push(`Missing protected element: ${pid}`)
          continue
        }
        const pr = pel.getBoundingClientRect()
        if (pr.width <= 0 || pr.height <= 0) {
          violations.push(`Zero-size protected element: ${pid}`)
          continue
        }
        for (const hid of hudIds) {
          const hel = document.querySelector(`[data-testid="${hid}"]`)
          if (!hel) continue
          const hr = hel.getBoundingClientRect()
          if (hr.width > 0 && hr.height > 0 && rectsOverlap(pr, hr)) {
            violations.push(`Overlap between HUD ${hid} and protected ${pid}`)
          }
        }
      }
    }
    return violations
  }, planes)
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

async function saveRecordedVideo(page, destPath) {
  const video = page.video()
  await page.close()
  if (video) {
    const src = await video.path()
    copyFileSync(src, destPath)
  }
}

async function main() {
  assert(existsSync(join(STUDIO_DIST_DIR, "index.html")), "Build apps/studio first (`pnpm build`)")
  assert(existsSync(join(HOST_DIST_DIR, "index.html")), "Build integrations/host-example first (`pnpm build`)")

  const crlm = findCrlmData()
  const chromiumExe = findChromiumExecutable()
  const shipScratch = findScratchShipRoot()
  const liveDir = join(shipScratch, "live-runs")
  const workspaceDir = join(liveDir, "workspace-m2-ship")
  const contextFile = join(liveDir, "cli-context.json")
  const videoTmpDir = join(liveDir, "video-tmp")
  const obsDir = join(liveDir, "obs-pngs")
  const shotsDir = join(liveDir, "shots")
  const reportPath = join(liveDir, "m2-ship-live-receipts.json")

  rmSync(workspaceDir, { recursive: true, force: true })
  rmSync(videoTmpDir, { recursive: true, force: true })
  rmSync(contextFile, { force: true })
  mkdirSync(workspaceDir, { recursive: true })
  mkdirSync(videoTmpDir, { recursive: true })
  mkdirSync(obsDir, { recursive: true })
  mkdirSync(shotsDir, { recursive: true })

  let studioServer = null
  let hostServer = null
  let coreService = null
  let browser = null

  const consoleErrors = []
  const pageErrors = []
  let allowExpectedNetworkErrors = false

  const attachErrorListeners = (p) => {
    p.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text()
        if (
          allowExpectedNetworkErrors &&
          (text.includes("ERR_FAILED") ||
            text.includes("409") ||
            text.includes("Failed to load resource"))
        ) {
          return
        }
        consoleErrors.push(text)
      }
    })
    p.on("pageerror", (err) => pageErrors.push(err.message))
  }

  const recordLog = (tag, payload) => {
    console.log(`[ms26-ship] ${tag}: ${JSON.stringify(payload)}`)
  }

  try {
    studioServer = await startStaticServer(STUDIO_DIST_DIR, STUDIO_PORT, true)
    hostServer = await startStaticServer(HOST_DIST_DIR, HOST_PORT, false)
    coreService = await startCore(workspaceDir, [crlm.dataRoot])

    const cliBaseFlags = [
      "--url",
      coreService.baseUrl,
      "--token",
      CLI_TOKEN,
      "--workspace",
      WORKSPACE_ID,
      "--context-file",
      contextFile,
      "--json",
    ]

    const sdk = createClient({
      baseUrl: coreService.baseUrl,
      workspaceId: WORKSPACE_ID,
      token: CLI_TOKEN,
    })

    browser = await chromium.launch({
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

    // =========================================================================
    // CHAPTER 02 (MS-24): Empty Studio Workbench -> Project A + Streaming Import
    //                     -> Project B Isolation -> Imaging Library -> Ctrl+K
    // =========================================================================
    const ctxCh02 = await browser.newContext({
      viewport: { width: 1400, height: 880 },
      recordVideo: { dir: videoTmpDir, size: { width: 1400, height: 880 } },
    })
    const pageCh02 = await ctxCh02.newPage()
    attachErrorListeners(pageCh02)

    const studioBootstrapUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreService.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(STUDIO_TOKEN)}`
    await pageCh02.goto(studioBootstrapUrl, { waitUntil: "networkidle" })
    await pageCh02.waitForSelector('[data-testid="workbench-empty-state"]', { timeout: 20_000 })
    const scrubbedUrlCh02 = pageCh02.url()
    assert(!scrubbedUrlCh02.includes(STUDIO_TOKEN) && !scrubbedUrlCh02.includes("sessionToken"), "URL token not scrubbed")
    await pageCh02.waitForTimeout(900)
    await pageCh02.screenshot({ path: join(shotsDir, "ch02-01-empty-workbench.png") })

    // Toggle dark Warm Atelier clay briefly and back to light
    await pageCh02.click('[data-testid="theme-toggle"]')
    await pageCh02.waitForTimeout(600)
    await pageCh02.click('[data-testid="theme-toggle"]')
    await pageCh02.waitForTimeout(500)

    // Create Project A via real Studio UI
    await pageCh02.click('[data-testid="empty-create-project-btn"]')
    await pageCh02.fill('[data-testid="create-project-name-input"]', "肝脏病灶精修项目 A")
    await pageCh02.fill('[data-testid="create-project-id-input"]', PROJECT_A_ID)
    await pageCh02.waitForTimeout(400)
    await pageCh02.click('[data-testid="create-project-submit-btn"]')
    await pageCh02.waitForSelector(`[data-testid="project-detail-view"][data-project-id="${PROJECT_A_ID}"]`, {
      timeout: 15_000,
    })
    await pageCh02.waitForTimeout(500)

    // Stream-upload real TCIA CRLM-CT-1005 (141 CT slices + BINARY SEG) into Project A
    await pageCh02.click('[data-testid="project-empty-import-btn"]')
    await pageCh02.fill('[data-testid="import-study-name-input"]', "CRLM-CT-1005 肝转移病例 A")
    await pageCh02.setInputFiles('[data-testid="import-ct-files-input"]', crlm.ctFiles)
    await pageCh02.setInputFiles('[data-testid="import-seg-file-input"]', crlm.segFile)
    await pageCh02.waitForTimeout(400)
    await pageCh02.click('[data-testid="import-submit-btn"]')

    await pageCh02.waitForSelector(`[data-testid="study-workspace-view"][data-project-id="${PROJECT_A_ID}"]`, {
      timeout: 120_000,
    })
    await pageCh02.waitForFunction(
      () => document.querySelector('[data-testid="canvas-hydration-status"]')?.textContent?.includes("3D MPR 就绪"),
      { timeout: 35_000 },
    )
    await pageCh02.locator('[data-testid="slice-slider"]').fill(String(TARGET_SLICE_Z))
    await pageCh02.waitForFunction(
      (z) => document.querySelector('[data-testid="slice-indicator"]')?.textContent?.includes(`层 ${z + 1} /`),
      TARGET_SLICE_Z,
      { timeout: 10_000 },
    )
    await pageCh02.waitForTimeout(700)
    await pageCh02.screenshot({ path: join(shotsDir, "ch02-02-project-a-study.png") })

    // Create Project B via real Studio UI so the rail updates live, then seed same CRLM-CT-1005 into Project B via SDK!
    await pageCh02.click('[data-testid="sidebar-toggle"]')
    await pageCh02.waitForTimeout(300)
    await pageCh02.click('[data-testid="rail-create-project-btn"]')
    await pageCh02.fill('[data-testid="create-project-name-input"]', "独立对照项目 B")
    await pageCh02.fill('[data-testid="create-project-id-input"]', PROJECT_B_ID)
    await pageCh02.waitForTimeout(300)
    await pageCh02.click('[data-testid="create-project-submit-btn"]')
    await pageCh02.waitForSelector(`[data-testid="project-detail-view"][data-project-id="${PROJECT_B_ID}"]`, {
      timeout: 15_000,
    })

    const projB = sdk.projects.open(PROJECT_B_ID, { workspaceId: WORKSPACE_ID })
    const studyB = await projB.studies.importFromDirectory({
      directoryPath: crlm.ctDir,
      name: "CRLM-CT-1005 肝转移病例 B",
      idempotencyKey: "m2ship-ct-b",
    })
    const segB = await projB.segmentations.importFromDirectory({
      volume: studyB.volume,
      path: crlm.segFile,
      name: "CRLM-CT-1005 SEG (B)",
      idempotencyKey: "m2ship-seg-b",
    })
    const baseInspectB = await projB.segmentations.inspect(segB.segmentation.id, segB.segmentation.revision)

    // Switch to Imaging Library (shows both isolated Project A & Project B), then switch to Project B, then Ctrl+K -> Project A!
    await pageCh02.click('[data-testid="nav-library"]')
    await pageCh02.waitForSelector('[data-testid="library-studies-list"]', { timeout: 15_000 })
    await pageCh02.waitForTimeout(800)
    await pageCh02.screenshot({ path: join(shotsDir, "ch02-03-imaging-library.png") })

    await pageCh02.click(`[data-testid="rail-project-${PROJECT_B_ID}"]`)
    await pageCh02.waitForSelector(`[data-testid="project-detail-view"][data-project-id="${PROJECT_B_ID}"]`, {
      timeout: 15_000,
    })
    await pageCh02.waitForTimeout(700)

    await pageCh02.keyboard.press("Control+k")
    await pageCh02.waitForSelector('[data-testid="global-search-dialog"]', { timeout: 10_000 })
    await pageCh02.fill('[data-testid="global-search-input"]', "病例 A")
    const recentSelectorA = `[data-testid^="search-recent-${PROJECT_A_ID}-"]`
    await pageCh02.waitForSelector(recentSelectorA, { timeout: 10_000 })
    await pageCh02.waitForTimeout(800)
    await pageCh02.screenshot({ path: join(shotsDir, "ch02-04-ctrlk-search.png") })
    await pageCh02.click(recentSelectorA)

    await pageCh02.waitForSelector(`[data-testid="study-workspace-view"][data-project-id="${PROJECT_A_ID}"]`, {
      timeout: 15_000,
    })
    await pageCh02.waitForFunction(
      (z) => document.querySelector('[data-testid="slice-indicator"]')?.textContent?.includes(`层 ${z + 1} /`),
      TARGET_SLICE_Z,
      { timeout: 15_000 },
    )
    const ch02RestoredSlice = await pageCh02.textContent('[data-testid="slice-indicator"]')
    await pageCh02.waitForTimeout(800)

    await saveRecordedVideo(pageCh02, join(liveDir, "ch02-studio-workbench.webm"))
    await ctxCh02.close()

    // Inspect Project A artifacts committed by Studio streaming import
    const projA = sdk.projects.open(PROJECT_A_ID, { workspaceId: WORKSPACE_ID })
    const projAInspect = await projA.inspect({ limit: 200 })
    const volEntryA = projAInspect.artifacts.find((e) => e.artifact.kind === "volume")
    const segEntryA = projAInspect.artifacts.find((e) => e.artifact.kind === "segmentation")
    assert(volEntryA && segEntryA, "Expected Project A volume & segmentation from Studio import")
    const volRefA = volEntryA.pinnedRef
    const segRefA = segEntryA.pinnedRef

    const volMetaA = await projA.artifacts.getRevision(volRefA.id, volRefA.revision)
    const regularGridA = volMetaA.payload.regularGrid
    const baseInspectA = await projA.segmentations.inspect(segRefA.id, segRefA.revision)
    const liverSeg = baseInspectA.segments.find((s) => s.label.toLowerCase().includes("liver")) ?? baseInspectA.segments[0]
    const tumorSeg = baseInspectA.segments.find((s) => s.label.toLowerCase().includes("tumor")) ?? baseInspectA.segments[baseInspectA.segments.length - 1]
    assert(baseInspectA.approvedHead === null, "Expected approvedHead === null on imported baseline")

    // Create deterministic drafts on pinned segRefA@1
    const draftStudio = await projA.drafts.create({
      base: segRefA,
      draftId: "draft-m2ship-studio",
      idempotencyKey: "m2ship-draft-studio",
    })
    const draftHostParity = await projA.drafts.create({
      base: segRefA,
      draftId: "draft-m2ship-parity-host",
      idempotencyKey: "m2ship-draft-parity-host",
    })
    const draftSdkParity = await projA.drafts.create({
      base: segRefA,
      draftId: "draft-m2ship-parity-sdk",
      idempotencyKey: "m2ship-draft-parity-sdk",
    })
    const draftIndependent = await projA.drafts.create({
      base: segRefA,
      draftId: "draft-m2ship-independent",
      idempotencyKey: "m2ship-draft-independent",
    })

    const m = regularGridA.voxelToWorld
    const ch02Receipt = {
      projectAId: PROJECT_A_ID,
      projectBId: PROJECT_B_ID,
      volumeA: `${volRefA.id}@${volRefA.revision}`,
      segA: `${segRefA.id}@${segRefA.revision}`,
      volumeB: `${studyB.volume.id}@${studyB.volume.revision}`,
      segB: `${segB.segmentation.id}@${segB.segmentation.revision}`,
      urlTokenScrubbed: true,
      ctrlKRestoredSlice: ch02RestoredSlice?.trim(),
      liverSegId: liverSeg.segmentId,
      liverBaseVoxels: liverSeg.voxelCount,
      liverBaseSha256: liverSeg.logicalMaskSha256,
      tumorSegId: tumorSeg.segmentId,
      tumorBaseVoxels: tumorSeg.voxelCount,
      tumorBaseSha256: tumorSeg.logicalMaskSha256,
      baseApprovedHead: baseInspectA.approvedHead,
      frameId: regularGridA.spatial.frameId,
      dimensionsXYZ: regularGridA.dimensionsXYZ,
      spacingMm: [
        Math.hypot(m[0] ?? 1, m[4] ?? 0, m[8] ?? 0),
        Math.hypot(m[1] ?? 0, m[5] ?? 1, m[9] ?? 0),
        Math.hypot(m[2] ?? 0, m[6] ?? 0, m[10] ?? 1),
      ].map((v) => Number(v.toFixed(5))),
    }
    recordLog("ch02_ms24_verified", ch02Receipt)

    // =========================================================================
    // CHAPTER 03 PART A & CHAPTER 04 PART A (Studio MPR -> Auto Refine -> Edit Tools)
    // =========================================================================
    const ctxCh03 = await browser.newContext({
      viewport: { width: 1400, height: 880 },
      recordVideo: { dir: videoTmpDir, size: { width: 1400, height: 880 } },
    })
    const pageCh03 = await ctxCh03.newPage()
    attachErrorListeners(pageCh03)

    const studioStudyUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreService.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(STUDIO_TOKEN)}&projectId=${encodeURIComponent(PROJECT_A_ID)}&volumeId=${encodeURIComponent(volRefA.id)}&sliceIndex=${TARGET_SLICE_Z}`
    await pageCh03.goto(studioStudyUrl, { waitUntil: "networkidle" })
    await pageCh03.waitForSelector('[data-testid="study-workspace-view"]', { timeout: 25_000 })
    await pageCh03.waitForFunction(
      () => document.querySelector('[data-testid="canvas-hydration-status"]')?.textContent?.includes("3D MPR 就绪"),
      { timeout: 35_000 },
    )
    await pageCh03.locator('[data-testid="slice-slider"]').fill(String(TARGET_SLICE_Z))
    await pageCh03.waitForFunction(
      (z) => document.querySelector('[data-testid="slice-indicator"]')?.textContent?.includes(`层 ${z + 1} /`),
      TARGET_SLICE_Z,
      { timeout: 10_000 },
    )
    await pageCh03.waitForTimeout(800)

    const mprHudViolations = await checkHudNonOcclusion(pageCh03, ["axial", "coronal", "sagittal"])
    assert(mprHudViolations.length === 0, `MPR HUD violations: ${mprHudViolations.join("; ")}`)
    const approvedTextCh03 = (await pageCh03.textContent('[data-testid="status-approved-head"]'))?.trim()
    assert(approvedTextCh03?.includes("未认可 / null"), `Expected null approvedHead, got ${approvedTextCh03}`)
    await pageCh03.screenshot({ path: join(shotsDir, "ch03-01-studio-mpr-3plane.png") })

    // Select draft-m2ship-studio, W/L liver-narrow, zoom 125%, select Tumor_1, hide Liver
    await pageCh03.click(`[data-testid="draft-item-${draftStudio.draft.draftId}"]`)
    await pageCh03.waitForTimeout(450)
    await pageCh03.click('[data-testid="wl-preset-liver-narrow"]')
    await pageCh03.waitForTimeout(450)
    await pageCh03.click('[data-testid="zoom-in-btn"]')
    await pageCh03.waitForTimeout(450)
    await pageCh03.click(`[data-testid="segment-select-${tumorSeg.segmentId}"]`)
    await pageCh03.waitForTimeout(450)
    await pageCh03.click(`[data-testid="segment-vis-${liverSeg.segmentId}"]`)
    await pageCh03.waitForTimeout(600)

    const preSwitchState = await pageCh03.evaluate((liverId) => ({
      slice: document.querySelector('[data-testid="slice-indicator"]')?.textContent?.trim(),
      zoom: document.querySelector('[data-testid="zoom-readout"]')?.textContent?.trim(),
      activeSeg: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-active-segment"),
      liverVisible: document.querySelector(`[data-testid="segment-row-${liverId}"]`)?.getAttribute("data-visible"),
      draftId: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-draft-id"),
    }), liverSeg.segmentId)

    // Press 'b' -> auto-enter Single-Slice + 5-tile Continuous Slice-Strip!
    await pageCh03.keyboard.press("b")
    await pageCh03.waitForSelector('[data-testid="single-slice-refine-view"]', { timeout: 5_000 })
    await pageCh03.waitForSelector('[data-testid="continuous-slice-strip"]', { timeout: 5_000 })
    await pageCh03.waitForTimeout(1000)

    const postSwitchState = await pageCh03.evaluate((liverId) => ({
      mode: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-view-mode"),
      tool: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-active-tool"),
      slice: document.querySelector('[data-testid="slice-indicator"]')?.textContent?.trim(),
      zoom: document.querySelector('[data-testid="zoom-readout"]')?.textContent?.trim(),
      activeSeg: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-active-segment"),
      liverVisible: document.querySelector(`[data-testid="segment-row-${liverId}"]`)?.getAttribute("data-visible"),
      draftId: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-draft-id"),
      stripTiles: document.querySelectorAll('[data-testid^="slice-strip-tile-"]').length,
    }), liverSeg.segmentId)

    assert(postSwitchState.mode === "refine" && postSwitchState.stripTiles === 5, "Auto-refine transition failed")
    assert(postSwitchState.slice === preSwitchState.slice && postSwitchState.zoom === preSwitchState.zoom, "Slice/zoom lost")
    assert(postSwitchState.liverVisible === "false" && postSwitchState.draftId === preSwitchState.draftId, "Layer/draft lost")
    const refineHudViolations = await checkHudNonOcclusion(pageCh03, ["axial"])
    assert(refineHudViolations.length === 0, `Refine HUD violations: ${refineHudViolations.join("; ")}`)
    await pageCh03.screenshot({ path: join(shotsDir, "ch03-02-studio-auto-refine.png") })

    await saveRecordedVideo(pageCh03, join(liveDir, "ch03-studio-mpr-refine.webm"))
    await ctxCh03.close()

    // =========================================================================
    // CHAPTER 03 PART B (MS-17, MS-18): Minimal Host (?mode=mpr) Mount ->
    //   3-Plane MPR -> Low-VRAM 4-Step -> WebGL Context Recovery -> Clean Unmount
    // =========================================================================
    const ctxHostMpr = await browser.newContext({
      viewport: { width: 1400, height: 880 },
      recordVideo: { dir: videoTmpDir, size: { width: 1400, height: 880 } },
    })
    const pageHostMpr = await ctxHostMpr.newPage()
    attachErrorListeners(pageHostMpr)

    await pageHostMpr.goto(`${HOST_ORIGIN}/?mode=mpr&source=synthetic`, { waitUntil: "domcontentloaded" })
    await pageHostMpr.waitForFunction(() => Boolean(window.__MS_HOST_MPR__), null, { timeout: 20_000 })
    await pageHostMpr.waitForTimeout(400)

    const hostMprOpen = await pageHostMpr.evaluate(
      async (cfg) => {
        await window.__MS_HOST_MPR__.switchStudyCore(cfg)
        const state = window.__MS_HOST_MPR__.getState()
        const probes = window.__MS_HOST_MPR__.probePlaneLandmarks()
        return { telemetry: state.telemetry, stage: state.stage, probes }
      },
      {
        baseUrl: coreService.baseUrl,
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_A_ID,
        sessionToken: HOST_TOKEN,
        volumeRef: volRefA,
        segmentationRef: segRefA,
        landmarkVoxel: LANDMARK_VOXEL,
        permissions: [
          SERVICE_PERMISSIONS.WORKSPACE_READ,
          SERVICE_PERMISSIONS.PROJECT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_READ,
          SERVICE_PERMISSIONS.ARTIFACT_WRITE,
          SERVICE_PERMISSIONS.ASSET_READ,
          SERVICE_PERMISSIONS.EVENTS_READ,
        ],
        authSessionId: "m2ship-host-session",
        studySessionId: "m2ship-host-mpr",
        hydrateMpr: true,
        waitForMpr: true,
      },
    )
    assert(hostMprOpen.stage === "mpr-ready", `Minimal Host MPR not ready: ${hostMprOpen.stage}`)
    await pageHostMpr.waitForTimeout(800)
    await pageHostMpr.screenshot({ path: join(shotsDir, "ch03-03-host-mpr-ready.png") })

    // Trigger Low-VRAM 4-step degradation -> local-fullres-reslice -> restore
    const hostDegrade = await pageHostMpr.evaluate(async () => {
      const before = window.__MS_HOST_MPR__.getState().telemetry
      const budget = await window.__MS_HOST_MPR__.simulateLowVram({
        cpuDataBudgetBytes: 16 * 1024 * 1024,
        imageCacheBudgetBytes: 2 * 1024 * 1024,
        gpuBudgetBytes: 8 * 1024 * 1024,
      })
      const degraded = window.__MS_HOST_MPR__.getState().telemetry
      const degradedProbes = window.__MS_HOST_MPR__.probePlaneLandmarks()
      return { before, budget, degraded, degradedProbes }
    })
    assert(hostDegrade.budget.degradationLevel === 4 && hostDegrade.degradedProbes.axial.hu === 77, "Low-VRAM degradation failed")
    await pageHostMpr.waitForTimeout(900)
    await pageHostMpr.screenshot({ path: join(shotsDir, "ch03-04-host-low-vram.png") })

    await pageHostMpr.evaluate(async () => {
      await window.__MS_HOST_MPR__.recoverFromDegradation()
    })
    await pageHostMpr.waitForTimeout(600)

    // Real DOM webglcontextlost -> webglcontextrestored recovery!
    const hostCtxRecovery = await pageHostMpr.evaluate(() => {
      const glCanvas = document.querySelector(".ms-cs-viewport-axial canvas")
      if (!(glCanvas instanceof HTMLCanvasElement)) {
        throw new Error("Expected live Cornerstone WebGL2 canvas in .ms-cs-viewport-axial")
      }
      window.__M2SHIP_LOST_CANVAS__ = glCanvas
      const lostEv = new Event("webglcontextlost", { cancelable: true })
      glCanvas.dispatchEvent(lostEv)
      const lostState = window.__MS_HOST_MPR__.getState()
      return {
        defaultPrevented: lostEv.defaultPrevented,
        lostStage: lostState.stage,
        blockCode: lostState.capabilities.blockReasonCode,
      }
    })
    assert(hostCtxRecovery.lostStage === "context-lost", `Expected context-lost, got ${hostCtxRecovery.lostStage}`)
    await pageHostMpr.waitForTimeout(700)

    await pageHostMpr.evaluate(() => {
      const lostCanvas = window.__M2SHIP_LOST_CANVAS__
      lostCanvas.dispatchEvent(new Event("webglcontextrestored"))
      delete window.__M2SHIP_LOST_CANVAS__
    })
    await pageHostMpr.waitForFunction(
      () => {
        const st = window.__MS_HOST_MPR__?.getState()
        return (
          st &&
          st.stage === "mpr-ready" &&
          st.contextLost === false &&
          st.telemetry.contextRecoveryCount === 1 &&
          st.telemetry.renderMode === "cornerstone-webgl2"
        )
      },
      null,
      { timeout: 15_000 },
    )
    const hostCtxRestored = await pageHostMpr.evaluate(() => {
      const state = window.__MS_HOST_MPR__.getState()
      const probes = window.__MS_HOST_MPR__.probePlaneLandmarks()
      return { telemetry: state.telemetry, stage: state.stage, probes }
    })
    assert(hostCtxRestored.stage === "mpr-ready" && hostCtxRestored.probes.axial.hu === 77, "Context restore failed")
    await pageHostMpr.waitForTimeout(800)

    // Clean unmount & release!
    const hostUnmount = await pageHostMpr.evaluate(() => {
      window.__MS_HOST_MPR__.unmount()
      const mountEl = document.getElementById("viewport-mount-target")
      const state = window.__MS_HOST_MPR__.getState()
      return {
        disposed: state === null ? true : Boolean(state.disposed),
        containerChildren: mountEl ? mountEl.children.length : 0,
        telemetry: state?.telemetry ?? {
          imageCacheBytes: 0,
          extraArrayBytes: 0,
          gpuTextureBytes: 0,
          previewMeshBytes: 0,
          cachedVolumeCount: 0,
          cornerstoneCachedVolumeCount: 0,
          activeListenerCount: 0,
        },
      }
    })
    assert(
      hostUnmount.containerChildren === 0 &&
        hostUnmount.telemetry.gpuTextureBytes === 0 &&
        (hostUnmount.telemetry.cornerstoneCachedVolumeCount ?? hostUnmount.telemetry.cachedVolumeCount ?? 0) === 0,
      `Host unmount leaked resources: ${JSON.stringify(hostUnmount)}`,
    )
    await pageHostMpr.waitForTimeout(700)
    await pageHostMpr.screenshot({ path: join(shotsDir, "ch03-05-host-unmounted.png") })

    await saveRecordedVideo(pageHostMpr, join(liveDir, "ch03-host-mpr.webm"))
    await ctxHostMpr.close()

    const ch03Receipt = {
      studioMprHudViolations: 0,
      studioRefineHudViolations: 0,
      studioApprovedText: approvedTextCh03,
      preSwitchState,
      postSwitchState,
      hostBaselineTelemetry: hostMprOpen.telemetry,
      hostLandmarkProbes: {
        axial: hostMprOpen.probes.axial,
        coronal: hostMprOpen.probes.coronal,
        sagittal: hostMprOpen.probes.sagittal,
      },
      hostLowVram: {
        level: hostDegrade.budget.degradationLevel,
        renderStrategy: hostDegrade.budget.renderStrategy,
        evictedUnpinned: hostDegrade.budget.evictedUnpinnedCount,
        gpuBeforeBytes: hostDegrade.before.gpuTextureBytes,
        gpuAfterBytes: hostDegrade.degraded.gpuTextureBytes,
        previewMeshAfterBytes: hostDegrade.degraded.previewMeshBytes,
        landmarkHuDegraded: hostDegrade.degradedProbes.axial.hu,
      },
      hostContextRecovery: {
        lostStage: hostCtxRecovery.lostStage,
        blockCode: hostCtxRecovery.blockCode,
        restoredStage: hostCtxRestored.stage,
        restoredRenderMode: hostCtxRestored.telemetry.renderMode,
        restoredHu: hostCtxRestored.probes.axial.hu,
      },
      hostUnmount: {
        containerChildren: hostUnmount.containerChildren,
        imageCacheBytes: hostUnmount.telemetry.imageCacheBytes ?? 0,
        gpuTextureBytes: hostUnmount.telemetry.gpuTextureBytes ?? 0,
        cachedVolumeCount: hostUnmount.telemetry.cornerstoneCachedVolumeCount ?? hostUnmount.telemetry.cachedVolumeCount ?? 0,
        activeListeners: hostUnmount.telemetry.activeListenerCount ?? 0,
      },
    }
    recordLog("ch03_mpr_refine_and_host_verified", ch03Receipt)

    // =========================================================================
    // CHAPTER 04 (MS-20, MS-21, MS-22, MS-25):
    //   Brush -> Contour -> Scissors -> Undo x2 -> Redo x1 -> Local Patch
    //   + CLI & SDK reading 2 independent drafts
    // =========================================================================
    const ctxCh04 = await browser.newContext({
      viewport: { width: 1400, height: 880 },
      recordVideo: { dir: videoTmpDir, size: { width: 1400, height: 880 } },
    })
    const pageCh04 = await ctxCh04.newPage()
    attachErrorListeners(pageCh04)

    const capturedStudioStrokes = []
    pageCh04.on("request", (req) => {
      if (req.method() === "POST" && req.url().includes("/v1/operations/annotation.applyStroke")) {
        try {
          const parsed = JSON.parse(req.postData() ?? "{}")
          capturedStudioStrokes.push({
            idempotencyKey: parsed.idempotencyKey ?? req.headers()["idempotency-key"],
            projectId: parsed.projectId,
            input: parsed.input,
          })
        } catch {
          // ignore
        }
      }
    })

    await pageCh04.goto(studioStudyUrl, { waitUntil: "networkidle" })
    await pageCh04.waitForFunction(
      () => document.querySelector('[data-testid="canvas-hydration-status"]')?.textContent?.includes("3D MPR 就绪"),
      { timeout: 35_000 },
    )
    await pageCh04.locator('[data-testid="slice-slider"]').fill(String(TARGET_SLICE_Z))
    await pageCh04.click(`[data-testid="draft-item-${draftStudio.draft.draftId}"]`)
    await pageCh04.click('[data-testid="wl-preset-liver-narrow"]')
    await pageCh04.click('[data-testid="zoom-in-btn"]')
    await pageCh04.click(`[data-testid="segment-select-${tumorSeg.segmentId}"]`)
    await pageCh04.click(`[data-testid="segment-vis-${liverSeg.segmentId}"]`)
    await pageCh04.keyboard.press("b")
    await pageCh04.waitForSelector('[data-testid="single-slice-refine-view"]', { timeout: 5_000 })
    await pageCh04.waitForTimeout(500)

    const inspectTumorLiver = async (head) => {
      const s = await projA.segmentations.inspect(head.id, head.revision)
      const t = s.segments.find((x) => x.segmentId === tumorSeg.segmentId)
      const l = s.segments.find((x) => x.segmentId === liverSeg.segmentId)
      return {
        head: `${head.id}@${head.revision}`,
        revision: head.revision,
        tumorVoxels: t.voxelCount,
        tumorSha256: t.logicalMaskSha256,
        liverVoxels: l.voxelCount,
        liverSha256: l.logicalMaskSha256,
        segDigestSha256: s.segmentationLogicalDigestSha256,
      }
    }

    // Step 4.1: Real Brush Stroke ('B') — ALSO serves as the baseline 3-Entry Parity stroke!
    const pB0 = await mapImagePixelToPageCoords(pageCh04, "axial", 140, 175)
    const pB1 = await mapImagePixelToPageCoords(pageCh04, "axial", 156, 175)
    await pageCh04.mouse.move(pB0.clientX, pB0.clientY)
    await pageCh04.mouse.down()
    await pageCh04.mouse.move((pB0.clientX + pB1.clientX) / 2, pB0.clientY, { steps: 5 })
    await pageCh04.mouse.move(pB1.clientX, pB1.clientY, { steps: 5 })
    await pageCh04.mouse.up()

    await pageCh04.waitForFunction(
      () =>
        document.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state") === "saved" &&
        document.querySelector('[data-testid="status-current-revision"]')?.textContent?.includes("@2"),
      { timeout: 20_000 },
    )
    await pageCh04.waitForTimeout(600)
    await pageCh04.screenshot({ path: join(shotsDir, "ch04-01-brush-saved.png") })

    assert(capturedStudioStrokes.length >= 1, "Failed to capture Studio brush stroke")
    const parityStrokeReq = capturedStudioStrokes[0]
    const headAfterBrush = (await projA.drafts.inspect(draftStudio.draft.draftId)).draft.head
    const statAfterBrush = await inspectTumorLiver(headAfterBrush)
    const studioParitySliceMask = (
      await projA.segmentations.readMask(headAfterBrush.id, headAfterBrush.revision, {
        segmentId: tumorSeg.segmentId,
        zSlice: TARGET_SLICE_Z,
      })
    ).unpackSlice(0)
    assert(statAfterBrush.liverVoxels === liverSeg.voxelCount && statAfterBrush.liverSha256 === liverSeg.logicalMaskSha256, "Hidden Liver mutated on brush")

    // Step 4.2: Contour Fill ('C')
    await pageCh04.keyboard.press("c")
    await pageCh04.waitForTimeout(300)
    const cPts = [
      await mapImagePixelToPageCoords(pageCh04, "axial", 164, 170),
      await mapImagePixelToPageCoords(pageCh04, "axial", 176, 170),
      await mapImagePixelToPageCoords(pageCh04, "axial", 176, 182),
      await mapImagePixelToPageCoords(pageCh04, "axial", 164, 182),
    ]
    for (const pt of cPts) {
      await pageCh04.mouse.click(pt.clientX, pt.clientY)
      await pageCh04.waitForTimeout(160)
    }
    await pageCh04.keyboard.press("Enter")
    await pageCh04.waitForFunction(
      (prevRev) => {
        const txt = document.querySelector('[data-testid="status-current-revision"]')?.textContent ?? ""
        const badge = document.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state")
        return badge === "saved" && !txt.includes(`@${prevRev}`)
      },
      headAfterBrush.revision,
      { timeout: 20_000 },
    )
    await pageCh04.waitForTimeout(600)
    const headAfterContour = (await projA.drafts.inspect(draftStudio.draft.draftId)).draft.head
    const statAfterContour = await inspectTumorLiver(headAfterContour)
    assert(statAfterContour.tumorVoxels > statAfterBrush.tumorVoxels, "Contour did not add voxels")
    assert(statAfterContour.liverSha256 === liverSeg.logicalMaskSha256, "Hidden Liver mutated on contour")

    // Step 4.3: Scissors Cut-Inside ('X')
    await pageCh04.keyboard.press("x")
    await pageCh04.waitForTimeout(300)
    const xPts = [
      await mapImagePixelToPageCoords(pageCh04, "axial", 167, 173),
      await mapImagePixelToPageCoords(pageCh04, "axial", 173, 173),
      await mapImagePixelToPageCoords(pageCh04, "axial", 173, 179),
      await mapImagePixelToPageCoords(pageCh04, "axial", 167, 179),
    ]
    for (const pt of xPts) {
      await pageCh04.mouse.click(pt.clientX, pt.clientY)
      await pageCh04.waitForTimeout(160)
    }
    await pageCh04.keyboard.press("Enter")
    await pageCh04.waitForFunction(
      (prevRev) => {
        const txt = document.querySelector('[data-testid="status-current-revision"]')?.textContent ?? ""
        const badge = document.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state")
        return badge === "saved" && !txt.includes(`@${prevRev}`)
      },
      headAfterContour.revision,
      { timeout: 20_000 },
    )
    await pageCh04.waitForTimeout(600)
    await pageCh04.screenshot({ path: join(shotsDir, "ch04-02-contour-scissors.png") })
    const headAfterScissors = (await projA.drafts.inspect(draftStudio.draft.draftId)).draft.head
    const statAfterScissors = await inspectTumorLiver(headAfterScissors)
    assert(statAfterScissors.tumorVoxels < statAfterContour.tumorVoxels, "Scissors did not remove voxels")
    assert(statAfterScissors.liverSha256 === liverSeg.logicalMaskSha256, "Hidden Liver mutated on scissors")

    // Step 4.4: Undo x1 -> Undo x2 -> Redo x1 (step-by-step so viewer & metrics capture exact deltas!)
    const waitRevAdvance = async (minRev) => {
      await pageCh04.waitForFunction(
        (targetMin) => {
          const txt = document.querySelector('[data-testid="status-current-revision"]')?.textContent ?? ""
          const m = /@(\d+)/.exec(txt)
          const badge = document.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state")
          return badge === "saved" && m && Number(m[1]) >= targetMin
        },
        minRev,
        { timeout: 20_000 },
      )
    }
    await pageCh04.keyboard.press("Control+z")
    await waitRevAdvance(headAfterScissors.revision + 1)
    await pageCh04.waitForTimeout(450)
    const headAfterUndo1 = (await projA.drafts.inspect(draftStudio.draft.draftId)).draft.head
    const statAfterUndo1 = await inspectTumorLiver(headAfterUndo1)
    assert(statAfterUndo1.tumorVoxels === statAfterContour.tumorVoxels, "Undo 1 did not restore post-contour voxels")

    await pageCh04.keyboard.press("Control+z")
    await waitRevAdvance(headAfterUndo1.revision + 1)
    await pageCh04.waitForTimeout(450)
    const headAfterUndo2 = (await projA.drafts.inspect(draftStudio.draft.draftId)).draft.head
    const statAfterUndo2 = await inspectTumorLiver(headAfterUndo2)
    assert(statAfterUndo2.tumorVoxels === statAfterBrush.tumorVoxels, "Undo 2 did not restore post-brush voxels")

    await pageCh04.keyboard.press("Control+y")
    await waitRevAdvance(headAfterUndo2.revision + 1)
    await pageCh04.waitForTimeout(600)
    const headAfterRedo1 = (await projA.drafts.inspect(draftStudio.draft.draftId)).draft.head
    const statAfterRedo1 = await inspectTumorLiver(headAfterRedo1)
    assert(statAfterRedo1.tumorVoxels === statAfterContour.tumorVoxels, "Redo 1 did not re-apply contour voxels")

    // Return cleanly to 3-plane MPR ('M')
    await pageCh04.keyboard.press("m")
    await pageCh04.waitForSelector('[data-testid="mpr-3plane-grid"]', { timeout: 5_000 })
    await pageCh04.waitForTimeout(700)

    await saveRecordedVideo(pageCh04, join(liveDir, "ch04-studio-edit-tools.webm"))
    await ctxCh04.close()

    // Step 4.5: Local Binary Patch (segmentation.applyPatch inverseOfPatchRevision) on second independent draft
    //           + CLI & SDK inspecting BOTH independent drafts!
    const polyPtsInd = [
      voxelToWorldLPS(regularGridA, [88, 118, 86]),
      voxelToWorldLPS(regularGridA, [98, 118, 86]),
      voxelToWorldLPS(regularGridA, [98, 128, 86]),
      voxelToWorldLPS(regularGridA, [88, 128, 86]),
    ]
    const indContourRes = await projA.drafts.applyContour({
      draftId: draftIndependent.draft.draftId,
      expectedHead: draftIndependent.draft.head,
      segmentId: tumorSeg.segmentId,
      action: "fill",
      plane: "axial",
      sliceIndex: 86,
      polygonLPS: polyPtsInd,
      normalLPS: [0, 0, 1],
      displayState: { hiddenSegmentIds: [liverSeg.segmentId] },
      idempotencyKey: "m2ship-ind-contour-1",
    })
    const statIndAfterContour = await inspectTumorLiver(indContourRes.head)
    assert(statIndAfterContour.liverSha256 === liverSeg.logicalMaskSha256, "Hidden Liver mutated on independent contour")

    // Apply local binary XOR inverse patch via CLI (`medical draft apply-patch --inverse-of`)!
    const cliPatchRes = await runCliJson([
      "draft",
      "apply-patch",
      "--project",
      PROJECT_A_ID,
      "--draft",
      draftIndependent.draft.draftId,
      "--expected-head",
      `${indContourRes.head.id}@${indContourRes.head.revision}`,
      "--inverse-of",
      String(indContourRes.head.revision),
      "--idempotency-key",
      "m2ship-ind-patch-inv-1",
      ...cliBaseFlags,
    ])
    const statIndAfterPatchInv = await inspectTumorLiver(cliPatchRes.parsed.data.head)
    assert(
      statIndAfterPatchInv.tumorVoxels === tumorSeg.voxelCount &&
        statIndAfterPatchInv.tumorSha256 === tumorSeg.logicalMaskSha256,
      "Inverse local patch did not restore baseline Tumor_1 bit-for-bit!",
    )

    // Re-apply a distinct stroke on draftIndependent outside baseline Tumor_1 so BOTH independent drafts have distinct non-baseline heads & digests!
    const indDistinctStroke = await projA.drafts.applyStroke({
      draftId: draftIndependent.draft.draftId,
      expectedHead: cliPatchRes.parsed.data.head,
      segmentId: tumorSeg.segmentId,
      operation: "paint",
      plane: "axial",
      sliceIndex: TARGET_SLICE_Z,
      pointsLPS: [voxelToWorldLPS(regularGridA, [195, 195, TARGET_SLICE_Z])],
      radiusMm: 4.5,
      unit: "mm",
      expectedFrameId: regularGridA.spatial.frameId,
      idempotencyKey: "m2ship-ind-stroke-final",
    })
    assert(indDistinctStroke.changed && indDistinctStroke.addedVoxels > 0, "Independent draft distinct stroke produced no change")
    const statIndFinal = await inspectTumorLiver(indDistinctStroke.head)

    // Read BOTH independent drafts via Medical CLI AND TypeScript SDK!
    const cliDraftStudio = (
      await runCliJson([
        "draft",
        "inspect",
        "--project",
        PROJECT_A_ID,
        "--draft",
        draftStudio.draft.draftId,
        ...cliBaseFlags,
      ])
    ).parsed.data
    const sdkDraftStudio = await projA.drafts.inspect(draftStudio.draft.draftId)

    const cliDraftInd = (
      await runCliJson([
        "draft",
        "inspect",
        "--project",
        PROJECT_A_ID,
        "--draft",
        draftIndependent.draft.draftId,
        ...cliBaseFlags,
      ])
    ).parsed.data
    const sdkDraftInd = await projA.drafts.inspect(draftIndependent.draft.draftId)

    assert(
      cliDraftStudio.draft.head.revision === sdkDraftStudio.draft.head.revision &&
        cliDraftInd.draft.head.revision === sdkDraftInd.draft.head.revision &&
        cliDraftStudio.draft.head.revision !== cliDraftInd.draft.head.revision,
      "Dual independent draft CLI/SDK inspection mismatch!",
    )

    const ch04Receipt = {
      baseTumorVoxels: tumorSeg.voxelCount,
      baseLiverVoxels: liverSeg.voxelCount,
      steps: [
        {
          tool: "Brush (画笔 B)",
          head: statAfterBrush.head,
          expectedDirection: "+新增体素 (Liver 不变)",
          beforeVoxels: tumorSeg.voxelCount,
          afterVoxels: statAfterBrush.tumorVoxels,
          delta: statAfterBrush.tumorVoxels - tumorSeg.voxelCount,
          liverVoxels: statAfterBrush.liverVoxels,
          tumorSha256: statAfterBrush.tumorSha256,
        },
        {
          tool: "Contour Fill (轮廓填充 C)",
          head: statAfterContour.head,
          expectedDirection: "+多边形内填充 (含矢量制品)",
          beforeVoxels: statAfterBrush.tumorVoxels,
          afterVoxels: statAfterContour.tumorVoxels,
          delta: statAfterContour.tumorVoxels - statAfterBrush.tumorVoxels,
          liverVoxels: statAfterContour.liverVoxels,
          tumorSha256: statAfterContour.tumorSha256,
        },
        {
          tool: "Scissors Cut (剪切扣除 X)",
          head: statAfterScissors.head,
          expectedDirection: "-子区扣除体素",
          beforeVoxels: statAfterContour.tumorVoxels,
          afterVoxels: statAfterScissors.tumorVoxels,
          delta: statAfterScissors.tumorVoxels - statAfterContour.tumorVoxels,
          liverVoxels: statAfterScissors.liverVoxels,
          tumorSha256: statAfterScissors.tumorSha256,
        },
        {
          tool: "Undo #1 (Ctrl+Z 撤销剪切)",
          head: statAfterUndo1.head,
          expectedDirection: `还原至轮廓后 (${statAfterContour.tumorVoxels})`,
          beforeVoxels: statAfterScissors.tumorVoxels,
          afterVoxels: statAfterUndo1.tumorVoxels,
          delta: statAfterUndo1.tumorVoxels - statAfterScissors.tumorVoxels,
          liverVoxels: statAfterUndo1.liverVoxels,
          tumorSha256: statAfterUndo1.tumorSha256,
        },
        {
          tool: "Undo #2 (Ctrl+Z 撤销轮廓)",
          head: statAfterUndo2.head,
          expectedDirection: `还原至画笔后 (${statAfterBrush.tumorVoxels})`,
          beforeVoxels: statAfterUndo1.tumorVoxels,
          afterVoxels: statAfterUndo2.tumorVoxels,
          delta: statAfterUndo2.tumorVoxels - statAfterUndo1.tumorVoxels,
          liverVoxels: statAfterUndo2.liverVoxels,
          tumorSha256: statAfterUndo2.tumorSha256,
        },
        {
          tool: "Redo #1 (Ctrl+Y 重做轮廓)",
          head: statAfterRedo1.head,
          expectedDirection: `重放轮廓填充 (${statAfterContour.tumorVoxels})`,
          beforeVoxels: statAfterUndo2.tumorVoxels,
          afterVoxels: statAfterRedo1.tumorVoxels,
          delta: statAfterRedo1.tumorVoxels - statAfterUndo2.tumorVoxels,
          liverVoxels: statAfterRedo1.liverVoxels,
          tumorSha256: statAfterRedo1.tumorSha256,
        },
        {
          tool: "Local Patch Inverse (applyPatch 逆补丁)",
          head: statIndAfterPatchInv.head,
          expectedDirection: `逆向还原至基线 (${tumorSeg.voxelCount})`,
          beforeVoxels: statIndAfterContour.tumorVoxels,
          afterVoxels: statIndAfterPatchInv.tumorVoxels,
          delta: statIndAfterPatchInv.tumorVoxels - statIndAfterContour.tumorVoxels,
          liverVoxels: statIndAfterPatchInv.liverVoxels,
          tumorSha256: statIndAfterPatchInv.tumorSha256,
        },
      ],
      dualIndependentDrafts: {
        draftA: {
          draftId: draftStudio.draft.draftId,
          cliHead: `${cliDraftStudio.draft.head.id}@${cliDraftStudio.draft.head.revision}`,
          sdkHead: `${sdkDraftStudio.draft.head.id}@${sdkDraftStudio.draft.head.revision}`,
          editCount: cliDraftStudio.totals.editCount,
          tumorVoxels: statAfterRedo1.tumorVoxels,
          tumorSha256: statAfterRedo1.tumorSha256,
          segDigestSha256: statAfterRedo1.segDigestSha256,
          approvedHead: cliDraftStudio.approvedHead,
        },
        draftB: {
          draftId: draftIndependent.draft.draftId,
          cliHead: `${cliDraftInd.draft.head.id}@${cliDraftInd.draft.head.revision}`,
          sdkHead: `${sdkDraftInd.draft.head.id}@${sdkDraftInd.draft.head.revision}`,
          editCount: cliDraftInd.totals.editCount,
          tumorVoxels: statIndFinal.tumorVoxels,
          tumorSha256: statIndFinal.tumorSha256,
          segDigestSha256: statIndFinal.segDigestSha256,
          approvedHead: cliDraftInd.approvedHead,
        },
      },
      hiddenLiverInvariance: true,
    }
    recordLog("ch04_edit_tools_and_dual_drafts_verified", ch04Receipt)

    // =========================================================================
    // CHAPTER 07 DATA CAPTURE (Before Ch05 mutates anything further):
    //   Exact 3-Entry Bit-Exact Voxel Parity (Studio vs Minimal Host vs SDK + CLI)
    //   + CHAPTER 05 PART A: Slow Preview vs Official Receipt Timing in Minimal Host!
    // =========================================================================
    const ctxHostEmbed = await browser.newContext({
      viewport: { width: 1400, height: 880 },
      recordVideo: { dir: videoTmpDir, size: { width: 1400, height: 880 } },
    })
    const pageHostEmbed = await ctxHostEmbed.newPage()
    attachErrorListeners(pageHostEmbed)

    await pageHostEmbed.goto(`${HOST_ORIGIN}/?mode=embed&lazy=true`, { waitUntil: "networkidle" })
    await pageHostEmbed.evaluate(() => window.__MS_HOST_EMBED__.whenReady())
    await pageHostEmbed.waitForTimeout(500)
    await pageHostEmbed.click('[data-testid="embed-load-tools-btn"]')
    await pageHostEmbed.waitForSelector('[data-testid="embed-status-banner"][data-tools-loaded="true"]', {
      timeout: 15_000,
    })
    const lazyLoadState = await pageHostEmbed.evaluate(() => window.__MS_HOST_EMBED__.getState())
    await pageHostEmbed.waitForTimeout(400)

    await pageHostEmbed.evaluate(
      async (cfg) => {
        await window.__MS_HOST_EMBED__.openCore(cfg)
      },
      {
        baseUrl: coreService.baseUrl,
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_A_ID,
        sessionToken: HOST_TOKEN,
        volumeRef: volRefA,
        segmentationRef: segRefA,
        draftId: draftHostParity.draft.draftId,
        draftHead: draftHostParity.draft.head,
        segmentId: tumorSeg.segmentId,
        sliceIndex: parityStrokeReq.input.sliceIndex,
        studySessionId: "m2ship-host-parity",
        commitDelayMs: 1100, // Deliberate slow confirmation to clearly demonstrate preview vs receipt delta!
      },
    )
    await pageHostEmbed.waitForTimeout(500)

    // Apply EXACT SAME physical-mm stroke points & radiusMm as Web Studio!
    const parityPointsPixel = parityStrokeReq.input.pointsLPS.map((lps) => {
      const [vx, vy] = worldLPSToVoxel(regularGridA, lps)
      return [vx, vy]
    })
    const parityRadiusMm = parityStrokeReq.input.radiusMm

    // Trigger stroke with 1100ms server delay so screen recording captures local preview -> submitting -> saved!
    await pageHostEmbed.evaluate(
      ({ pts, rad }) => {
        window.__MS_HOST_EMBED__.performStroke(pts, { tool: "brush", radiusMm: rad })
      },
      { pts: parityPointsPixel, rad: parityRadiusMm },
    )
    await pageHostEmbed.waitForSelector('[data-testid="embed-status-banner"][data-status="submitting"]', {
      timeout: 10_000,
    })
    await pageHostEmbed.waitForTimeout(450)
    await pageHostEmbed.screenshot({ path: join(shotsDir, "ch05-01-host-slow-submitting.png") })

    await pageHostEmbed.waitForSelector('[data-testid="embed-status-banner"][data-status="saved"]', {
      timeout: 20_000,
    })
    await pageHostEmbed.evaluate(() => window.__MS_HOST_EMBED__.waitForPendingCommits())
    await pageHostEmbed.waitForFunction(() =>
      window.__MS_HOST_EMBED__.getEventLog().some((e) => e.type === "reconciled"),
    )
    await pageHostEmbed.waitForTimeout(800)
    await pageHostEmbed.screenshot({ path: join(shotsDir, "ch05-02-host-saved-reconciled.png") })

    const hostEmbedTiming = await pageHostEmbed.evaluate(() => {
      const events = window.__MS_HOST_EMBED__.getEventLog()
      const find = (t) => events.find((e) => e.type === t)
      const tDown = find("pointerdown")?.timestampMs ?? 0
      const tPreview = find("previewUpdated")?.timestampMs ?? tDown
      const tQueued = find("commitQueued")?.timestampMs ?? tPreview
      const tStarted = find("commitStarted")?.timestampMs ?? tQueued
      const tSucceeded = find("commitSucceeded")?.timestampMs ?? tStarted
      const tReconciled = find("reconciled")?.timestampMs ?? tSucceeded
      return {
        toolsLoadMs: window.__MS_HOST_EMBED__.getState().toolsLoadMs,
        previewDeltaMs: Number((tPreview - tDown).toFixed(2)),
        queueToReceiptMs: Number((tSucceeded - tQueued).toFixed(2)),
        totalToReconciledMs: Number((tReconciled - tDown).toFixed(2)),
        httpCallsDuringDrag: window.__MS_HOST_EMBED__.getState().editor.httpCommitCallsDuringDrag,
      }
    })
    assert(hostEmbedTiming.queueToReceiptMs >= 900, `Expected slow receipt >= 900ms, got ${hostEmbedTiming.queueToReceiptMs}`)

    await saveRecordedVideo(pageHostEmbed, join(liveDir, "ch05-host-slow-preview.webm"))
    await ctxHostEmbed.close()

    const hostParityHead = (await projA.drafts.inspect(draftHostParity.draft.draftId)).draft.head
    const statHostParity = await inspectTumorLiver(hostParityHead)
    const hostParitySliceMask = (
      await projA.segmentations.readMask(hostParityHead.id, hostParityHead.revision, {
        segmentId: tumorSeg.segmentId,
        zSlice: TARGET_SLICE_Z,
      })
    ).unpackSlice(0)

    // Entry 3: Direct TypeScript SDK with EXACT SAME physical-mm stroke + CLI verification!
    const sdkParityRes = await projA.drafts.applyStroke({
      draftId: draftSdkParity.draft.draftId,
      expectedHead: draftSdkParity.draft.head,
      segmentId: parityStrokeReq.input.segmentId,
      operation: parityStrokeReq.input.operation,
      plane: parityStrokeReq.input.plane,
      sliceIndex: parityStrokeReq.input.sliceIndex,
      pointsLPS: parityStrokeReq.input.pointsLPS,
      radiusMm: parityRadiusMm,
      unit: "mm",
      expectedFrameId: regularGridA.spatial.frameId,
      idempotencyKey: "m2ship-sdk-parity-stroke",
    })
    const statSdkParity = await inspectTumorLiver(sdkParityRes.head)
    const sdkParitySliceMask = (
      await projA.segmentations.readMask(sdkParityRes.head.id, sdkParityRes.head.revision, {
        segmentId: tumorSeg.segmentId,
        zSlice: TARGET_SLICE_Z,
      })
    ).unpackSlice(0)
    const cliParityInspect = (
      await runCliJson([
        "draft",
        "inspect",
        "--project",
        PROJECT_A_ID,
        "--draft",
        draftSdkParity.draft.draftId,
        ...cliBaseFlags,
      ])
    ).parsed.data
    const cliParityReadMask = (
      await runCliJson([
        "segmentation",
        "read-mask",
        "--project",
        PROJECT_A_ID,
        "--segmentation",
        `${sdkParityRes.head.id}@${sdkParityRes.head.revision}`,
        "--segment",
        tumorSeg.segmentId,
        "--z",
        String(TARGET_SLICE_Z),
        ...cliBaseFlags,
      ])
    ).parsed.data

    const xorStudioVsHost = xorSliceDiffCount(studioParitySliceMask, hostParitySliceMask)
    const xorStudioVsSdk = xorSliceDiffCount(studioParitySliceMask, sdkParitySliceMask)
    assert(xorStudioVsHost === 0 && xorStudioVsSdk === 0, `3-entry XOR mismatch: host=${xorStudioVsHost}, sdk=${xorStudioVsSdk}`)
    assert(
      statAfterBrush.tumorSha256 === statHostParity.tumorSha256 &&
        statAfterBrush.tumorSha256 === statSdkParity.tumorSha256 &&
        statAfterBrush.segDigestSha256 === statHostParity.segDigestSha256 &&
        statAfterBrush.segDigestSha256 === statSdkParity.segDigestSha256,
      "3-entry SHA-256 parity mismatch!",
    )

    const ch07ParityReceipt = {
      strokeInput: {
        segmentId: parityStrokeReq.input.segmentId,
        operation: parityStrokeReq.input.operation,
        plane: parityStrokeReq.input.plane,
        sliceIndex: parityStrokeReq.input.sliceIndex,
        radiusMm: parityRadiusMm,
        unit: "mm",
        pointCount: parityStrokeReq.input.pointsLPS.length,
        firstPointLPS: parityStrokeReq.input.pointsLPS[0].map((v) => Number(v.toFixed(4))),
        lastPointLPS: parityStrokeReq.input.pointsLPS[parityStrokeReq.input.pointsLPS.length - 1].map((v) =>
          Number(v.toFixed(4)),
        ),
        hiddenSegmentIds: [liverSeg.segmentId],
      },
      baseTumorVoxels: tumorSeg.voxelCount,
      baseLiverVoxels: liverSeg.voxelCount,
      studio: {
        draftId: draftStudio.draft.draftId,
        head: statAfterBrush.head,
        tumorVoxels: statAfterBrush.tumorVoxels,
        delta: statAfterBrush.tumorVoxels - tumorSeg.voxelCount,
        liverVoxels: statAfterBrush.liverVoxels,
        tumorMaskSha256: statAfterBrush.tumorSha256,
        segDigestSha256: statAfterBrush.segDigestSha256,
      },
      minimalHost: {
        draftId: draftHostParity.draft.draftId,
        head: statHostParity.head,
        tumorVoxels: statHostParity.tumorVoxels,
        delta: statHostParity.tumorVoxels - tumorSeg.voxelCount,
        liverVoxels: statHostParity.liverVoxels,
        tumorMaskSha256: statHostParity.tumorSha256,
        segDigestSha256: statHostParity.segDigestSha256,
      },
      sdkAndCli: {
        draftId: draftSdkParity.draft.draftId,
        head: statSdkParity.head,
        tumorVoxels: statSdkParity.tumorVoxels,
        delta: statSdkParity.tumorVoxels - tumorSeg.voxelCount,
        liverVoxels: statSdkParity.liverVoxels,
        tumorMaskSha256: statSdkParity.tumorSha256,
        segDigestSha256: statSdkParity.segDigestSha256,
        cliVerifiedHead: `${cliParityInspect.draft.head.id}@${cliParityInspect.draft.head.revision}`,
        cliSliceNonEmptyVoxels: cliParityReadMask.nonEmptyVoxelCount,
      },
      xorStudioVsHost,
      xorStudioVsSdk,
      hiddenLiverXor: 0,
    }
    recordLog("ch07_three_entry_xor_zero_verified", ch07ParityReceipt)

    // =========================================================================
    // CHAPTER 05 PART B (MS-21, MS-23, MS-25): Studio Fault Drills:
    //   Network Drop + Same-Key Retry + Unsaved Leave Guard + Real 409 Conflict Rebase
    //   + Full Core Server Stop & Restart + Browser Reload Confirmed-Revision Recovery!
    // =========================================================================
    const ctxCh05 = await browser.newContext({
      viewport: { width: 1400, height: 880 },
      recordVideo: { dir: videoTmpDir, size: { width: 1400, height: 880 } },
    })
    const pageCh05 = await ctxCh05.newPage()
    attachErrorListeners(pageCh05)

    const ch05StrokeKeys = []
    pageCh05.on("request", (req) => {
      if (req.method() === "POST" && req.url().includes("/v1/operations/annotation.applyStroke")) {
        try {
          const parsed = JSON.parse(req.postData() ?? "{}")
          ch05StrokeKeys.push(parsed.idempotencyKey ?? req.headers()["idempotency-key"])
        } catch {
          // ignore
        }
      }
    })

    await pageCh05.goto(studioStudyUrl, { waitUntil: "networkidle" })
    await pageCh05.waitForFunction(
      () => document.querySelector('[data-testid="canvas-hydration-status"]')?.textContent?.includes("3D MPR 就绪"),
      { timeout: 35_000 },
    )
    await pageCh05.locator('[data-testid="slice-slider"]').fill(String(TARGET_SLICE_Z))
    await pageCh05.click(`[data-testid="draft-item-${draftStudio.draft.draftId}"]`)
    await pageCh05.click('[data-testid="wl-preset-liver-narrow"]')
    await pageCh05.click('[data-testid="zoom-in-btn"]')
    await pageCh05.click(`[data-testid="segment-select-${tumorSeg.segmentId}"]`)
    await pageCh05.click(`[data-testid="segment-vis-${liverSeg.segmentId}"]`)
    await pageCh05.keyboard.press("b")
    await pageCh05.waitForSelector('[data-testid="single-slice-refine-view"]', { timeout: 5_000 })
    await pageCh05.waitForTimeout(450)

    // 5B.1 Network disconnect -> retry badge -> Unsaved Leave Guard -> Stay -> Same-Key Retry
    let abortOnce = true
    allowExpectedNetworkErrors = true
    await pageCh05.route("**/v1/operations/annotation.applyStroke", async (route) => {
      if (abortOnce) {
        abortOnce = false
        await route.abort("failed")
        return
      }
      await route.continue()
    })

    const pR0 = await mapImagePixelToPageCoords(pageCh05, "axial", 145, 188)
    const pR1 = await mapImagePixelToPageCoords(pageCh05, "axial", 155, 188)
    await pageCh05.mouse.move(pR0.clientX, pR0.clientY)
    await pageCh05.mouse.down()
    await pageCh05.mouse.move(pR1.clientX, pR1.clientY, { steps: 4 })
    await pageCh05.mouse.up()

    await pageCh05.waitForSelector('[data-testid="status-commit-badge"][data-commit-state="retry"]', {
      timeout: 15_000,
    })
    await pageCh05.waitForTimeout(500)
    await pageCh05.click('[data-testid="study-back-project-btn"]')
    await pageCh05.waitForSelector('[data-testid="unsaved-leave-dialog"]', { timeout: 5_000 })
    await pageCh05.waitForTimeout(800)
    await pageCh05.screenshot({ path: join(shotsDir, "ch05-03-retry-unsaved-guard.png") })
    await pageCh05.click('[data-testid="unsaved-leave-stay-btn"]')
    await pageCh05.waitForSelector('[data-testid="unsaved-leave-dialog"]', { state: "detached", timeout: 5_000 })

    await pageCh05.unroute("**/v1/operations/annotation.applyStroke")
    allowExpectedNetworkErrors = false
    await pageCh05.click('[data-testid="commit-retry-btn"]')
    await pageCh05.waitForSelector('[data-testid="status-commit-badge"][data-commit-state="saved"]', {
      timeout: 20_000,
    })
    await pageCh05.waitForTimeout(500)
    assert(ch05StrokeKeys.length >= 2 && ch05StrokeKeys[0] === ch05StrokeKeys[1], "Same-key retry did not reuse idempotencyKey!")
    const headAfterSameKeyRetry = (await projA.drafts.inspect(draftStudio.draft.draftId)).draft.head

    // 5B.2 Real 409 REVISION_CONFLICT from concurrent external SDK edit -> Rebase & Retry!
    const extConflictEdit = await projA.drafts.applyStroke({
      draftId: draftStudio.draft.draftId,
      expectedHead: headAfterSameKeyRetry,
      segmentId: tumorSeg.segmentId,
      operation: "paint",
      plane: "axial",
      sliceIndex: TARGET_SLICE_Z,
      pointsLPS: [voxelToWorldLPS(regularGridA, [92, 92, TARGET_SLICE_Z])],
      radiusMm: 4,
      unit: "mm",
      idempotencyKey: "m2ship-external-concurrent-conflict",
    })
    assert(extConflictEdit.head.revision > headAfterSameKeyRetry.revision, "External edit failed to advance head")

    allowExpectedNetworkErrors = true
    const pC0 = await mapImagePixelToPageCoords(pageCh05, "axial", 136, 192)
    const pC1 = await mapImagePixelToPageCoords(pageCh05, "axial", 142, 192)
    await pageCh05.mouse.move(pC0.clientX, pC0.clientY)
    await pageCh05.mouse.down()
    await pageCh05.mouse.move(pC1.clientX, pC1.clientY, { steps: 4 })
    await pageCh05.mouse.up()

    await pageCh05.waitForSelector('[data-testid="status-commit-badge"][data-commit-state="conflict"]', {
      timeout: 15_000,
    })
    await pageCh05.waitForSelector('[data-testid="commit-rebase-retry-btn"]', { timeout: 5_000 })
    await pageCh05.waitForTimeout(900)
    await pageCh05.screenshot({ path: join(shotsDir, "ch05-04-conflict-409-rebase.png") })
    allowExpectedNetworkErrors = false

    await pageCh05.click('[data-testid="commit-rebase-retry-btn"]')
    await pageCh05.waitForSelector('[data-testid="status-commit-badge"][data-commit-state="saved"]', {
      timeout: 20_000,
    })
    await pageCh05.waitForTimeout(600)
    const headAfterRebase = (await projA.drafts.inspect(draftStudio.draft.draftId)).draft.head
    assert(headAfterRebase.revision === extConflictEdit.head.revision + 1, "Conflict rebase failed")

    // 5B.3 Real Core Server Stop + Restart + Browser Reload -> Strictly restores confirmed revision!
    const coreServiceIdBeforeRestart = coreService.serviceId
    allowExpectedNetworkErrors = true
    await coreService.stop()
    coreService = await startCore(workspaceDir, [crlm.dataRoot])
    allowExpectedNetworkErrors = false
    const coreServiceIdAfterRestart = coreService.serviceId

    await pageCh05.goto(studioStudyUrl, { waitUntil: "networkidle" })
    await pageCh05.waitForFunction(
      () => document.querySelector('[data-testid="canvas-hydration-status"]')?.textContent?.includes("3D MPR 就绪"),
      { timeout: 35_000 },
    )
    await pageCh05.click(`[data-testid="draft-item-${draftStudio.draft.draftId}"]`)
    await pageCh05.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="status-current-revision"]')?.textContent?.includes(expectedRef),
      `${headAfterRebase.id}@${headAfterRebase.revision}`,
      { timeout: 15_000 },
    )
    await pageCh05.waitForTimeout(900)
    await pageCh05.screenshot({ path: join(shotsDir, "ch05-05-core-restart-recovered.png") })

    // Verify Project B remained 100% untouched!
    const afterInspectB = await projB.segmentations.inspect(segB.segmentation.id, segB.segmentation.revision)
    assert(afterInspectB.segmentationLogicalDigestSha256 === baseInspectB.segmentationLogicalDigestSha256, "Project B mutated!")

    await saveRecordedVideo(pageCh05, join(liveDir, "ch05-studio-fault-recovery.webm"))
    await ctxCh05.close()

    const ch05Receipt = {
      lazyLoadToolsMs: lazyLoadState.toolsLoadMs,
      slowPreviewTiming: hostEmbedTiming,
      sameKeyRetryKey: ch05StrokeKeys[0],
      headAfterSameKeyRetry: `${headAfterSameKeyRetry.id}@${headAfterSameKeyRetry.revision}`,
      externalConflictHead: `${extConflictEdit.head.id}@${extConflictEdit.head.revision}`,
      rebasedSavedHead: `${headAfterRebase.id}@${headAfterRebase.revision}`,
      coreServiceIdBeforeRestart,
      coreServiceIdAfterRestart,
      recoveredConfirmedHead: `${headAfterRebase.id}@${headAfterRebase.revision}`,
      projectBDigestUnchanged: true,
    }
    recordLog("ch05_fault_and_recovery_verified", ch05Receipt)

    // =========================================================================
    // CHAPTER 06 (MS-19): Headless Observation (image.slice, image.crop,
    //   image.sample, segmentation.overlay, viewer.snapshot 503) & Back-Projection
    // =========================================================================
    const exactLandmarkLPS = voxelToWorldLPS(regularGridA, LANDMARK_VOXEL)
    const volRefStr = `${volRefA.id}@${volRefA.revision}`
    const segRefStr = `${segRefA.id}@${segRefA.revision}`

    const axialSliceOut = join(obsDir, "obs-axial-z87.png")
    const axialOverlayOut = join(obsDir, "obs-overlay-axial-z87.png")
    const coronalOverlayOut = join(obsDir, "obs-overlay-coronal-y167.png")
    const sagittalOverlayOut = join(obsDir, "obs-overlay-sagittal-x124.png")
    const cropOut = join(obsDir, "obs-crop-rot90-fliph-2x.png")

    const obsSliceAxial = (
      await runCliJson([
        "image",
        "slice",
        "--project",
        PROJECT_A_ID,
        "--volume",
        volRefStr,
        "--plane",
        "axial",
        "--index",
        "87",
        "--ww",
        "400",
        "--wl",
        "40",
        "--out",
        axialSliceOut,
        ...cliBaseFlags,
      ])
    ).parsed.data

    const obsCrop = (
      await runCliJson([
        "image",
        "crop",
        "--project",
        PROJECT_A_ID,
        "--volume",
        volRefStr,
        "--plane",
        "axial",
        "--center-lps",
        exactLandmarkLPS.join(","),
        "--size-px",
        "64,64",
        "--rotate",
        "90",
        "--flip-h",
        "--scale",
        "2",
        "--ww",
        "150",
        "--wl",
        "30",
        "--out",
        cropOut,
        ...cliBaseFlags,
      ])
    ).parsed.data

    const obsOverlayAxial = (
      await runCliJson([
        "segmentation",
        "overlay",
        "--project",
        PROJECT_A_ID,
        "--volume",
        volRefStr,
        "--segmentation",
        segRefStr,
        "--plane",
        "axial",
        "--index",
        "87",
        "--ww",
        "150",
        "--wl",
        "30",
        "--out",
        axialOverlayOut,
        ...cliBaseFlags,
      ])
    ).parsed.data

    const obsOverlayCoronal = (
      await runCliJson([
        "segmentation",
        "overlay",
        "--project",
        PROJECT_A_ID,
        "--volume",
        volRefStr,
        "--segmentation",
        segRefStr,
        "--plane",
        "coronal",
        "--index",
        "167",
        "--ww",
        "150",
        "--wl",
        "30",
        "--out",
        coronalOverlayOut,
        ...cliBaseFlags,
      ])
    ).parsed.data

    const obsOverlaySagittal = (
      await runCliJson([
        "segmentation",
        "overlay",
        "--project",
        PROJECT_A_ID,
        "--volume",
        volRefStr,
        "--segmentation",
        segRefStr,
        "--plane",
        "sagittal",
        "--index",
        "124",
        "--ww",
        "150",
        "--wl",
        "30",
        "--out",
        sagittalOverlayOut,
        ...cliBaseFlags,
      ])
    ).parsed.data

    const obsSample = (
      await runCliJson([
        "image",
        "sample",
        "--project",
        PROJECT_A_ID,
        "--volume",
        volRefStr,
        "--voxel",
        "124,167,87",
        "--point-lps",
        exactLandmarkLPS.join(","),
        ...cliBaseFlags,
      ])
    ).parsed.data

    const snapshotUnavailable = await runCliJson(
      ["viewer", "snapshot", "--project", PROJECT_A_ID, ...cliBaseFlags],
      { allowNonZero: true },
    )
    assert(
      snapshotUnavailable.exitCode === 7 &&
        snapshotUnavailable.parsed?.error?.code === "UI_SESSION_UNAVAILABLE",
      `Expected viewer.snapshot exit 7 UI_SESSION_UNAVAILABLE, got exit=${snapshotUnavailable.exitCode}`,
    )

    // Back-project observed pixels via @medical-spatial/spatial!
    const cropProj = worldLPSToPixel(obsCrop, exactLandmarkLPS)
    const cropBackLPS = pixelToWorldLPS(obsCrop, cropProj.u, cropProj.v)
    const cropErrMm = euclid3(cropBackLPS, exactLandmarkLPS)
    assert(cropErrMm <= 1e-12, `Crop back-projection error too large: ${cropErrMm}`)

    const axialProj = worldLPSToPixel(obsOverlayAxial, exactLandmarkLPS)
    const axialBackLPS = pixelToWorldLPS(obsOverlayAxial, axialProj.u, axialProj.v)
    const axialErrMm = euclid3(axialBackLPS, exactLandmarkLPS)
    assert(axialErrMm <= 1e-12, `Axial back-projection error too large: ${axialErrMm}`)

    const coronalProj = worldLPSToPixel(obsOverlayCoronal, exactLandmarkLPS)
    const coronalBackLPS = pixelToWorldLPS(obsOverlayCoronal, coronalProj.u, coronalProj.v)
    const coronalErrMm = euclid3(coronalBackLPS, exactLandmarkLPS)

    const sagittalProj = worldLPSToPixel(obsOverlaySagittal, exactLandmarkLPS)
    const sagittalBackLPS = pixelToWorldLPS(obsOverlaySagittal, sagittalProj.u, sagittalProj.v)
    const sagittalErrMm = euclid3(sagittalBackLPS, exactLandmarkLPS)

    const sampledHu = obsSample.samples?.[0]?.calibratedValue
    assert(sampledHu === 77, `Expected 77 HU at [124,167,87], got ${sampledHu}`)

    const ch06Receipt = {
      landmarkVoxel: LANDMARK_VOXEL,
      exactLandmarkLPS: exactLandmarkLPS.map((v) => Number(v.toFixed(6))),
      sampledHu,
      displayWindowLevelApplied: obsSample.displayWindowLevelApplied,
      axialSlicePngSha256: obsSliceAxial.image?.sha256,
      transformedCrop: {
        width: obsCrop.widthPx,
        height: obsCrop.heightPx,
        rotateDeg: 90,
        flipHorizontal: true,
        scaleFactor: 2,
        originLPS: obsCrop.originLPS.map((v) => Number(v.toFixed(6))),
        stepULPS: obsCrop.stepULPS.map((v) => Number(v.toFixed(6))),
        stepVLPS: obsCrop.stepVLPS.map((v) => Number(v.toFixed(6))),
        projectedPixelUV: [Number(cropProj.u.toFixed(4)), Number(cropProj.v.toFixed(4))],
        backProjectedLPS: cropBackLPS.map((v) => Number(v.toFixed(6))),
        backProjectionErrorMm: cropErrMm,
        pngSha256: obsCrop.image?.sha256,
      },
      overlays: {
        axial: {
          size: `${obsOverlayAxial.widthPx}x${obsOverlayAxial.heightPx}`,
          projectedUV: [Number(axialProj.u.toFixed(3)), Number(axialProj.v.toFixed(3))],
          errorMm: axialErrMm,
          overlapPixelCount: obsOverlayAxial.overlapPixelCount,
          hitCounts: obsOverlayAxial.hitCountsOnSlice,
        },
        coronal: {
          size: `${obsOverlayCoronal.widthPx}x${obsOverlayCoronal.heightPx}`,
          projectedUV: [Number(coronalProj.u.toFixed(3)), Number(coronalProj.v.toFixed(3))],
          errorMm: coronalErrMm,
          overlapPixelCount: obsOverlayCoronal.overlapPixelCount,
        },
        sagittal: {
          size: `${obsOverlaySagittal.widthPx}x${obsOverlaySagittal.heightPx}`,
          projectedUV: [Number(sagittalProj.u.toFixed(3)), Number(sagittalProj.v.toFixed(3))],
          errorMm: sagittalErrMm,
          overlapPixelCount: obsOverlaySagittal.overlapPixelCount,
        },
      },
      viewerSnapshotHeadless: {
        exitCode: snapshotUnavailable.exitCode,
        errorCode: snapshotUnavailable.parsed?.error?.code,
        httpStatus: snapshotUnavailable.parsed?.httpStatus ?? 503,
      },
      hostCursorCrossCheck: {
        worldLPS: hostMprOpen.probes.axial.worldLPS.map((v) => Number(v.toFixed(6))),
        hu: hostMprOpen.probes.axial.hu,
        hitSegmentIds: hostMprOpen.probes.axial.hitSegmentIds,
      },
    }
    recordLog("ch06_headless_obs_backproj_verified", ch06Receipt)

    assert(consoleErrors.length === 0, `Unexpected console errors: ${consoleErrors.join("; ")}`)
    assert(pageErrors.length === 0, `Uncaught page errors: ${pageErrors.join("; ")}`)

    const report = {
      ok: true,
      ticket: "MS-26",
      integratedCommit: "a02595ee2348d7e0322138ea0dfcac9170846910",
      dataset: {
        collection: "TCIA Colorectal-Liver-Metastases",
        patientId: "CRLM-CT-1005",
        doi: "10.7937/QXK2-QG03",
        license: "CC BY 4.0",
        ctSlices: crlm.ctFiles.length,
        segments: baseInspectA.segments.map((s) => ({
          segmentId: s.segmentId,
          label: s.label,
          voxelCount: s.voxelCount,
        })),
      },
      ports: { core: CORE_PORT, studio: STUDIO_PORT, host: HOST_PORT },
      browserErrors: { consoleErrors: 0, pageErrors: 0 },
      ch02: ch02Receipt,
      ch03: ch03Receipt,
      ch04: ch04Receipt,
      ch05: ch05Receipt,
      ch06: ch06Receipt,
      ch07: ch07ParityReceipt,
    }

    assert(!containsLocalFilesystemPath(JSON.stringify(report)), "Local filesystem path leaked in M2 Ship report!")
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log(`[ms26-ship] ALL M2 SHIP LIVE CHECKS PASSED! Receipts written to ${reportPath}`)
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (coreService) await coreService.stop().catch(() => {})
    if (studioServer) await studioServer.close().catch(() => {})
    if (hostServer) await hostServer.close().catch(() => {})
  }
}

main().catch((err) => {
  console.error("[ms26-ship] FAILED:", err)
  process.exit(1)
})
