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
import { homedir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright-core"
import {
  SERVICE_PERMISSIONS,
  containsLocalFilesystemPath,
} from "../packages/contracts/dist/index.js"
import { createClient } from "../packages/sdk/dist/index.js"
import { voxelToWorldLPS, worldLPSToVoxel } from "../packages/spatial/dist/index.js"
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const STUDIO_DIST_DIR = resolve(REPO_ROOT, "apps", "studio", "dist")
const HOST_DIST_DIR = resolve(REPO_ROOT, "integrations", "host-example", "dist")

const CORE_PORT = Number(process.env.MS25_CORE_PORT ?? 42501)
const STUDIO_PORT = Number(process.env.MS25_STUDIO_PORT ?? 42502)
const HOST_PORT = Number(process.env.MS25_HOST_PORT ?? 42503)
const STUDIO_ORIGIN = `http://127.0.0.1:${STUDIO_PORT}`
const HOST_ORIGIN = `http://127.0.0.1:${HOST_PORT}`

const WORKSPACE_ID = "ws-crlm-ms25"
const PROJECT_A_ID = "proj-crlm-ms25-a"
const PROJECT_B_ID = "proj-crlm-ms25-b"
const TARGET_SLICE_Z = 87

const STUDIO_TOKEN = "ms_browser_ms25_studio_owner_token_v1"
const HOST_TOKEN = "ms_browser_ms25_host_owner_token_v1"
const CLI_TOKEN = "ms_cli_ms25_admin_token_v1"

function findCrlmData() {
  const candidates = [
    resolve(REPO_ROOT, ".scratch", "data"),
    resolve(REPO_ROOT, "..", "..", ".scratch", "data"),
  ]
  for (const dataRoot of candidates) {
    const ctDir = join(dataRoot, "tcia-crlm", "ct")
    const segDir = join(dataRoot, "tcia-crlm", "seg")
    if (existsSync(ctDir) && existsSync(segDir)) {
      const segFiles = readdirSync(segDir)
        .filter((f) => f.toLowerCase().endsWith(".dcm"))
        .sort()
      if (segFiles.length > 0) {
        return {
          dataRoot,
          ctDir,
          segFile: join(segDir, segFiles[0]),
        }
      }
    }
  }
  throw new Error("TCIA CRLM-CT-1005 data not found under .scratch/data/tcia-crlm")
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
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`)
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
        actorId: "ms25-sdk-verifier",
        principalKind: "cli",
        allowedWorkspaces: [WORKSPACE_ID],
        allowedProjects: ["*"],
        permissions: fullPerms,
      },
    },
    {
      token: STUDIO_TOKEN,
      principal: {
        actorId: "ms25-studio-researcher",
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
        actorId: "ms25-minimal-host",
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
    hostName: "ms25-studio-mpr-core",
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

function xorSliceDiffCount(a, b) {
  assert(a.length === b.length, `Mask length mismatch: ${a.length} vs ${b.length}`)
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    if ((a[i] ? 1 : 0) !== (b[i] ? 1 : 0)) diff += 1
  }
  return diff
}

async function main() {
  assert(existsSync(join(STUDIO_DIST_DIR, "index.html")), "Build apps/studio first (`pnpm build`)")
  assert(existsSync(join(HOST_DIST_DIR, "index.html")), "Build integrations/host-example first (`pnpm build`)")

  const crlm = findCrlmData()
  const chromiumExe = findChromiumExecutable()
  const scratchRoot = resolve(REPO_ROOT, ".scratch", "ms-25")
  const workspaceDir = join(scratchRoot, "crlm-workspace")
  const reportPath = join(scratchRoot, "ms25-studio-mpr-chromium-report.json")

  rmSync(workspaceDir, { recursive: true, force: true })
  mkdirSync(workspaceDir, { recursive: true })

  const shots = {
    mpr3plane: join(scratchRoot, "chromium-ms25-01-mpr-3plane.png"),
    singleSliceRefine: join(scratchRoot, "chromium-ms25-02-single-slice-refine-strip.png"),
    brushSaved: join(scratchRoot, "chromium-ms25-03-brush-saved-reconciled.png"),
    failureRetryGuard: join(scratchRoot, "chromium-ms25-04-failure-retry-unsaved-guard.png"),
    conflictRebase: join(scratchRoot, "chromium-ms25-05-conflict-rebase-banner.png"),
    reopenRestart: join(scratchRoot, "chromium-ms25-06-reopen-after-core-restart.png"),
  }

  let studioServer = null
  let hostServer = null
  let coreService = null
  let browser = null

  const consoleErrors = []
  const pageErrors = []
  let allowExpectedNetworkErrors = false
  const trace = []
  const record = (step, details) => {
    const entry = { step, at: new Date().toISOString(), ...details }
    trace.push(entry)
    console.log(`[ms25-e2e] ${step}: ${JSON.stringify(details)}`)
  }

  try {
    studioServer = await startStaticServer(STUDIO_DIST_DIR, STUDIO_PORT, true)
    hostServer = await startStaticServer(HOST_DIST_DIR, HOST_PORT, false)
    coreService = await startCore(workspaceDir, [crlm.dataRoot])

    const sdk = createClient({
      baseUrl: coreService.baseUrl,
      workspaceId: WORKSPACE_ID,
      token: CLI_TOKEN,
    })

    // Seed Project A & Project B with real TCIA CRLM-CT-1005 CT + BINARY SEG
    await sdk.projects.create({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_A_ID,
      name: "肝脏病灶精修项目 A",
      idempotencyKey: "ms25-seed-proj-a",
    })
    await sdk.projects.create({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_B_ID,
      name: "独立对照项目 B",
      idempotencyKey: "ms25-seed-proj-b",
    })

    const projA = sdk.projects.open(PROJECT_A_ID, { workspaceId: WORKSPACE_ID })
    const projB = sdk.projects.open(PROJECT_B_ID, { workspaceId: WORKSPACE_ID })

    const studyA = await projA.studies.importFromDirectory({
      directoryPath: crlm.ctDir,
      name: "CRLM-CT-1005 (Project A)",
      idempotencyKey: "ms25-seed-ct-a",
    })
    const segA = await projA.segmentations.importFromDirectory({
      volume: studyA.volume,
      path: crlm.segFile,
      name: "CRLM-CT-1005 SEG (A)",
      idempotencyKey: "ms25-seed-seg-a",
    })

    const studyB = await projB.studies.importFromDirectory({
      directoryPath: crlm.ctDir,
      name: "CRLM-CT-1005 (Project B)",
      idempotencyKey: "ms25-seed-ct-b",
    })
    const segB = await projB.segmentations.importFromDirectory({
      volume: studyB.volume,
      path: crlm.segFile,
      name: "CRLM-CT-1005 SEG (B)",
      idempotencyKey: "ms25-seed-seg-b",
    })

    const liverSeg = segA.segments.find((s) => s.label.toLowerCase().includes("liver")) ?? segA.segments[0]
    const tumorSeg =
      segA.segments.find((s) => s.label.toLowerCase().includes("tumor")) ??
      segA.segments[segA.segments.length - 1]

    const baseInspectA = await projA.segmentations.inspect(segA.segmentation.id, segA.segmentation.revision)
    const baseLiverInfo = baseInspectA.segments.find((s) => s.segmentId === liverSeg.segmentId)
    const baseTumorInfo = baseInspectA.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const baseInspectB = await projB.segmentations.inspect(segB.segmentation.id, segB.segmentation.revision)

    // Create 3 independent open drafts on the EXACT SAME base segA@1 for 3-Entry Parity!
    const draftStudio = await projA.drafts.create({
      base: segA.segmentation,
      draftId: "draft-ms25-studio",
      idempotencyKey: "ms25-draft-studio",
    })
    const draftHost = await projA.drafts.create({
      base: segA.segmentation,
      draftId: "draft-ms25-host",
      idempotencyKey: "ms25-draft-host",
    })
    const draftSdk = await projA.drafts.create({
      base: segA.segmentation,
      draftId: "draft-ms25-sdk",
      idempotencyKey: "ms25-draft-sdk",
    })

    record("seed_crlm_projects_and_drafts", {
      volumeA: studyA.volume,
      segA: segA.segmentation,
      segB: segB.segmentation,
      sliceCount: studyA.regularGrid.dimensionsXYZ[2],
      liverSegId: liverSeg.segmentId,
      liverBaseVoxels: baseLiverInfo.voxelCount,
      tumorSegId: tumorSeg.segmentId,
      tumorBaseVoxels: baseTumorInfo.voxelCount,
      drafts: [draftStudio.draft.draftId, draftHost.draft.draftId, draftSdk.draft.draftId],
    })

    browser = await chromium.launch({
      executablePath: chromiumExe,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu-sandbox"],
    })
    const context = await browser.newContext({ viewport: { width: 1440, height: 920 } })
    const page = await context.newPage()

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text()
        if (
          allowExpectedNetworkErrors &&
          (text.includes("ERR_FAILED") || text.includes("409") || text.includes("Failed to load resource"))
        ) {
          return
        }
        consoleErrors.push(text)
      }
    })
    page.on("pageerror", (err) => pageErrors.push(err.message))

    // Capture Studio's actual applyStroke HTTP requests for exact 3-entry parity & idempotency checks
    const capturedStudioStrokes = []
    page.on("request", (req) => {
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

    // 1. Open Studio directly on Project A Study A at slice z=87 (verify URL token scrubbed!)
    const studioUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreService.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(STUDIO_TOKEN)}&projectId=${encodeURIComponent(PROJECT_A_ID)}&volumeId=${encodeURIComponent(studyA.volume.id)}&sliceIndex=${TARGET_SLICE_Z}`
    await page.goto(studioUrl, { waitUntil: "networkidle" })
    await page.waitForSelector('[data-testid="study-workspace-view"]', { timeout: 25_000 })

    const scrubbedUrl = page.url()
    assert(!scrubbedUrl.includes(STUDIO_TOKEN) && !scrubbedUrl.includes("sessionToken"), `Token leaked in URL: ${scrubbedUrl}`)

    // Wait for full 3D MPR volume hydration!
    await page.waitForFunction(
      () => document.querySelector('[data-testid="canvas-hydration-status"]')?.textContent?.includes("3D MPR 就绪"),
      { timeout: 30_000 },
    )

    // Assert default 3-plane orthogonal MPR view
    const initialMode = await page.getAttribute('[data-testid="study-workspace-view"]', "data-view-mode")
    assert(initialMode === "mpr", `Expected default view mode 'mpr', got '${initialMode}'`)
    assert(await page.isVisible('[data-testid="mpr-viewport-axial"]'), "Axial viewport not visible")
    assert(await page.isVisible('[data-testid="mpr-viewport-coronal"]'), "Coronal viewport not visible")
    assert(await page.isVisible('[data-testid="mpr-viewport-sagittal"]'), "Sagittal viewport not visible")

    // Verify approvedHead explicitly displayed as "未认可 / null"
    const approvedText = await page.textContent('[data-testid="status-approved-head"]')
    assert(approvedText?.includes("未认可 / null"), `Expected explicit null approvedHead, got: ${approvedText}`)

    // Move axial slice to z=87 (where Liver + Tumor_1 overlap prominently in CRLM-CT-1005!)
    await page.locator('[data-testid="slice-slider"]').fill(String(TARGET_SLICE_Z))
    await page.waitForFunction(
      (z) => document.querySelector('[data-testid="slice-indicator"]')?.textContent?.includes(`层 ${z + 1} /`),
      TARGET_SLICE_Z,
      { timeout: 10_000 },
    )
    await page.waitForTimeout(250)

    // Verify HUD Non-Occlusion in 3-Plane MPR mode!
    const mprHudViolations = await checkHudNonOcclusion(page, ["axial", "coronal", "sagittal"])
    assert(mprHudViolations.length === 0, `MPR HUD occlusion detected: ${mprHudViolations.join("; ")}`)

    await page.screenshot({ path: shots.mpr3plane, fullPage: true })
    record("ac1_mpr_3plane_verified", {
      viewMode: initialMode,
      approvedText: approvedText?.trim(),
      hudViolations: mprHudViolations.length,
    })

    // Select draft-ms25-studio, zoom 125%, select Liver-narrow W/L, select Tumor_1, hide Liver!
    await page.click(`[data-testid="draft-item-${draftStudio.draft.draftId}"]`)
    await page.click('[data-testid="zoom-in-btn"]')
    await page.click('[data-testid="wl-preset-liver-narrow"]')
    await page.click(`[data-testid="segment-select-${tumorSeg.segmentId}"]`)
    await page.click(`[data-testid="segment-vis-${liverSeg.segmentId}"]`)

    const preSwitchState = await page.evaluate((liverId) => ({
      slice: document.querySelector('[data-testid="slice-indicator"]')?.textContent,
      zoom: document.querySelector('[data-testid="zoom-readout"]')?.textContent,
      activeSeg: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-active-segment"),
      liverVisible: document.querySelector(`[data-testid="segment-row-${liverId}"]`)?.getAttribute("data-visible"),
      draftId: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-draft-id"),
    }), liverSeg.segmentId)

    // 2. Press 'b' -> auto-enter Single-Slice + Continuous Slice-Strip Refinement Mode!
    await page.keyboard.press("b")
    await page.waitForSelector('[data-testid="single-slice-refine-view"]', { timeout: 5_000 })
    await page.waitForSelector('[data-testid="continuous-slice-strip"]', { timeout: 5_000 })

    const postSwitchState = await page.evaluate((liverId) => ({
      mode: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-view-mode"),
      tool: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-active-tool"),
      slice: document.querySelector('[data-testid="slice-indicator"]')?.textContent,
      zoom: document.querySelector('[data-testid="zoom-readout"]')?.textContent,
      activeSeg: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-active-segment"),
      liverVisible: document.querySelector(`[data-testid="segment-row-${liverId}"]`)?.getAttribute("data-visible"),
      draftId: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-draft-id"),
      stripTiles: document.querySelectorAll('[data-testid^="slice-strip-tile-"]').length,
    }), liverSeg.segmentId)

    assert(postSwitchState.mode === "refine", `Expected refine mode, got ${postSwitchState.mode}`)
    assert(postSwitchState.tool === "brush", `Expected brush tool, got ${postSwitchState.tool}`)
    assert(postSwitchState.slice === preSwitchState.slice, `Slice lost on mode switch: ${preSwitchState.slice} vs ${postSwitchState.slice}`)
    assert(postSwitchState.zoom === preSwitchState.zoom, `Zoom lost on mode switch: ${preSwitchState.zoom} vs ${postSwitchState.zoom}`)
    assert(postSwitchState.activeSeg === preSwitchState.activeSeg, "Active target segment lost on mode switch")
    assert(postSwitchState.liverVisible === "false", "Hidden Liver visibility lost on mode switch")
    assert(postSwitchState.draftId === preSwitchState.draftId, "Active draft lost on mode switch")
    assert(postSwitchState.stripTiles === 5, `Expected 5 continuous slice-strip tiles (z-2..z+2), got ${postSwitchState.stripTiles}`)

    // Verify HUD Non-Occlusion in Refine mode too!
    const refineHudViolations = await checkHudNonOcclusion(page, ["axial"])
    assert(refineHudViolations.length === 0, `Refine HUD occlusion detected: ${refineHudViolations.join("; ")}`)

    await page.screenshot({ path: shots.singleSliceRefine, fullPage: true })
    record("ac1_auto_refine_state_preserved", { preSwitchState, postSwitchState, refineHudViolations: 0 })

    // 3. Perform REAL Brush stroke on Studio canvas (Tumor_1 while Liver is hidden!)
    const p0 = await mapImagePixelToPageCoords(page, "axial", 140, 175)
    const p1 = await mapImagePixelToPageCoords(page, "axial", 156, 175)
    await page.mouse.move(p0.clientX, p0.clientY)
    await page.mouse.down()
    await page.mouse.move((p0.clientX + p1.clientX) / 2, p0.clientY, { steps: 3 })
    await page.mouse.move(p1.clientX, p1.clientY, { steps: 3 })
    await page.mouse.up()

    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state") === "saved" &&
        document.querySelector('[data-testid="status-current-revision"]')?.textContent?.includes("@2"),
      { timeout: 20_000 },
    )
    await page.waitForTimeout(350)
    await page.screenshot({ path: shots.brushSaved, fullPage: true })

    assert(capturedStudioStrokes.length >= 1, "Expected captured Studio applyStroke request")
    const studioStroke1 = capturedStudioStrokes[0]
    const studioHead1 = (await projA.drafts.inspect(draftStudio.draft.draftId)).draft.head
    const studioSeg1 = await projA.segmentations.inspect(studioHead1.id, studioHead1.revision)
    const studioTumor1 = studioSeg1.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const studioLiver1 = studioSeg1.segments.find((s) => s.segmentId === liverSeg.segmentId)
    const studioSliceMask = (
      await projA.segmentations.readMask(studioHead1.id, studioHead1.revision, {
        segmentId: tumorSeg.segmentId,
        zSlice: TARGET_SLICE_Z,
      })
    ).unpackSlice(0)

    // Hidden Liver Invariance Assertion!
    assert(
      studioLiver1.voxelCount === baseLiverInfo.voxelCount &&
        studioLiver1.logicalMaskSha256 === baseLiverInfo.logicalMaskSha256,
      `Hidden Liver mutated! before=${baseLiverInfo.voxelCount} after=${studioLiver1.voxelCount}`,
    )
    assert(
      studioTumor1.voxelCount > baseTumorInfo.voxelCount,
      `Expected Tumor_1 voxels to increase: before=${baseTumorInfo.voxelCount} after=${studioTumor1.voxelCount}`,
    )

    // 4. AC3 CRITICAL: 3-Entry Bit-Exact Voxel Parity (Studio vs Minimal Host vs SDK)!
    // 4a. Minimal Host in real Chromium (same base segA@1, exact same physical-mm stroke!)
    const hostPage = await context.newPage()
    await hostPage.goto(`${HOST_ORIGIN}/?mode=embed&lazy=true`, { waitUntil: "networkidle" })
    await hostPage.evaluate(() => window.__MS_HOST_EMBED__.whenReady())
    await hostPage.click('[data-testid="embed-load-tools-btn"]')
    await hostPage.waitForSelector(
      '[data-testid="embed-status-banner"][data-tools-loaded="true"]',
      { timeout: 15_000 },
    )
    await hostPage.evaluate(
      async (cfg) => {
        await window.__MS_HOST_EMBED__.openCore(cfg)
      },
      {
        baseUrl: coreService.baseUrl,
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_A_ID,
        sessionToken: HOST_TOKEN,
        volumeRef: studyA.volume,
        segmentationRef: segA.segmentation,
        draftId: draftHost.draft.draftId,
        draftHead: draftHost.draft.head,
        segmentId: tumorSeg.segmentId,
        sliceIndex: studioStroke1.input.sliceIndex,
        studySessionId: "ms25-host-parity",
      },
    )

    // Recover exact [u, v] pixel centers from Studio's real physical-mm pointsLPS so Minimal Host receives the exact same physical stroke!
    const parityPointsPixel = studioStroke1.input.pointsLPS.map((lps) => {
      const [vx, vy] = worldLPSToVoxel(studyA.regularGrid, lps)
      return [vx, vy]
    })
    const parityRadiusMm = studioStroke1.input.radiusMm
    await hostPage.evaluate(
      async ({ pts, rad }) => {
        window.__MS_HOST_EMBED__.performStroke(pts, { tool: "brush", radiusMm: rad })
        await window.__MS_HOST_EMBED__.waitForPendingCommits()
      },
      { pts: parityPointsPixel, rad: parityRadiusMm },
    )
    await hostPage.close()

    const hostHead1 = (await projA.drafts.inspect(draftHost.draft.draftId)).draft.head
    const hostSeg1 = await projA.segmentations.inspect(hostHead1.id, hostHead1.revision)
    const hostTumor1 = hostSeg1.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const hostLiver1 = hostSeg1.segments.find((s) => s.segmentId === liverSeg.segmentId)
    const hostSliceMask = (
      await projA.segmentations.readMask(hostHead1.id, hostHead1.revision, {
        segmentId: tumorSeg.segmentId,
        zSlice: TARGET_SLICE_Z,
      })
    ).unpackSlice(0)

    // 4b. Direct TypeScript SDK with EXACT SAME physical-mm LPS polyline & radiusMm!
    const sdkStrokeRes = await projA.drafts.applyStroke({
      draftId: draftSdk.draft.draftId,
      expectedHead: draftSdk.draft.head,
      segmentId: tumorSeg.segmentId,
      operation: studioStroke1.input.operation,
      plane: studioStroke1.input.plane,
      sliceIndex: studioStroke1.input.sliceIndex,
      pointsLPS: studioStroke1.input.pointsLPS,
      radiusMm: parityRadiusMm,
      unit: "mm",
      expectedFrameId: studyA.regularGrid.spatial.frameId,
      idempotencyKey: "ms25-sdk-parity-stroke",
    })
    const sdkSeg1 = await projA.segmentations.inspect(sdkStrokeRes.head.id, sdkStrokeRes.head.revision)
    const sdkTumor1 = sdkSeg1.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    const sdkLiver1 = sdkSeg1.segments.find((s) => s.segmentId === liverSeg.segmentId)
    const sdkSliceMask = (
      await projA.segmentations.readMask(sdkStrokeRes.head.id, sdkStrokeRes.head.revision, {
        segmentId: tumorSeg.segmentId,
        zSlice: TARGET_SLICE_Z,
      })
    ).unpackSlice(0)

    const xorStudioVsHost = xorSliceDiffCount(studioSliceMask, hostSliceMask)
    const xorStudioVsSdk = xorSliceDiffCount(studioSliceMask, sdkSliceMask)

    assert(
      studioTumor1.voxelCount === hostTumor1.voxelCount &&
        studioTumor1.voxelCount === sdkTumor1.voxelCount,
      `3-entry voxel count mismatch: studio=${studioTumor1.voxelCount}, host=${hostTumor1.voxelCount}, sdk=${sdkTumor1.voxelCount}`,
    )
    assert(
      studioTumor1.logicalMaskSha256 === hostTumor1.logicalMaskSha256 &&
        studioTumor1.logicalMaskSha256 === sdkTumor1.logicalMaskSha256,
      `3-entry logicalMaskSha256 mismatch!`,
    )
    assert(
      studioSeg1.segmentationLogicalDigestSha256 === hostSeg1.segmentationLogicalDigestSha256 &&
        studioSeg1.segmentationLogicalDigestSha256 === sdkSeg1.segmentationLogicalDigestSha256,
      `3-entry segmentationLogicalDigestSha256 mismatch!`,
    )
    assert(xorStudioVsHost === 0 && xorStudioVsSdk === 0, `Non-zero XOR diff: host=${xorStudioVsHost}, sdk=${xorStudioVsSdk}`)

    const crossEntryParitySummary = {
      plane: studioStroke1.input.plane,
      sliceIndex: studioStroke1.input.sliceIndex,
      radiusMm: parityRadiusMm,
      pointCount: studioStroke1.input.pointsLPS.length,
      segmentId: tumorSeg.segmentId,
      baseTumorVoxels: baseTumorInfo.voxelCount,
      studio: {
        draftId: draftStudio.draft.draftId,
        head: `${studioHead1.id}@${studioHead1.revision}`,
        tumorVoxels: studioTumor1.voxelCount,
        tumorDelta: studioTumor1.voxelCount - baseTumorInfo.voxelCount,
        liverVoxels: studioLiver1.voxelCount,
        tumorMaskSha256: studioTumor1.logicalMaskSha256,
        segmentationLogicalDigestSha256: studioSeg1.segmentationLogicalDigestSha256,
      },
      minimalHost: {
        draftId: draftHost.draft.draftId,
        head: `${hostHead1.id}@${hostHead1.revision}`,
        tumorVoxels: hostTumor1.voxelCount,
        tumorDelta: hostTumor1.voxelCount - baseTumorInfo.voxelCount,
        liverVoxels: hostLiver1.voxelCount,
        tumorMaskSha256: hostTumor1.logicalMaskSha256,
        segmentationLogicalDigestSha256: hostSeg1.segmentationLogicalDigestSha256,
      },
      sdk: {
        draftId: draftSdk.draft.draftId,
        head: `${sdkStrokeRes.head.id}@${sdkStrokeRes.head.revision}`,
        tumorVoxels: sdkTumor1.voxelCount,
        tumorDelta: sdkTumor1.voxelCount - baseTumorInfo.voxelCount,
        liverVoxels: sdkLiver1.voxelCount,
        tumorMaskSha256: sdkTumor1.logicalMaskSha256,
        segmentationLogicalDigestSha256: sdkSeg1.segmentationLogicalDigestSha256,
      },
      xorDiffStudioVsHost: xorStudioVsHost,
      xorDiffStudioVsSdk: xorStudioVsSdk,
      hiddenLiverInvarianceVerified:
        studioLiver1.logicalMaskSha256 === baseLiverInfo.logicalMaskSha256,
    }
    record("ac3_three_entry_voxel_parity_exact", crossEntryParitySummary)

    // 5. Contour Fill (C) -> Scissors Cut (X) -> Rapid Ctrl+Z / Ctrl+Y -> Mode switch back to MPR (M)
    await page.keyboard.press("c")
    const cPts = [
      await mapImagePixelToPageCoords(page, "axial", 164, 170),
      await mapImagePixelToPageCoords(page, "axial", 176, 170),
      await mapImagePixelToPageCoords(page, "axial", 176, 182),
      await mapImagePixelToPageCoords(page, "axial", 164, 182),
    ]
    for (const pt of cPts) {
      await page.mouse.click(pt.clientX, pt.clientY)
    }
    await page.keyboard.press("Enter")
    await page.waitForFunction(
      (prevRev) => {
        const txt = document.querySelector('[data-testid="status-current-revision"]')?.textContent ?? ""
        const badge = document.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state")
        return badge === "saved" && !txt.includes(`@${prevRev}`)
      },
      studioHead1.revision,
      { timeout: 20_000 },
    )
    const afterContourHead = (await projA.drafts.inspect(draftStudio.draft.draftId)).draft.head

    // Scissors Cut-Inside ('x') on a small sub-box inside the contour
    await page.keyboard.press("x")
    const xPts = [
      await mapImagePixelToPageCoords(page, "axial", 167, 173),
      await mapImagePixelToPageCoords(page, "axial", 173, 173),
      await mapImagePixelToPageCoords(page, "axial", 173, 179),
      await mapImagePixelToPageCoords(page, "axial", 167, 179),
    ]
    for (const pt of xPts) {
      await page.mouse.click(pt.clientX, pt.clientY)
    }
    await page.keyboard.press("Enter")
    await page.waitForFunction(
      (prevRev) => {
        const txt = document.querySelector('[data-testid="status-current-revision"]')?.textContent ?? ""
        const badge = document.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state")
        return badge === "saved" && !txt.includes(`@${prevRev}`)
      },
      afterContourHead.revision,
      { timeout: 20_000 },
    )
    const afterScissorsHead = (await projA.drafts.inspect(draftStudio.draft.draftId)).draft.head

    // Rapid repeated Ctrl+Z (x2) + Ctrl+Y (x1) — serialized cleanly without conflict!
    await page.keyboard.press("Control+z")
    await page.keyboard.press("Control+z")
    await page.keyboard.press("Control+y")

    await page.waitForFunction(
      (expectedMinRev) => {
        const txt = document.querySelector('[data-testid="status-current-revision"]')?.textContent ?? ""
        const match = /@(\d+)/.exec(txt)
        const badge = document.querySelector('[data-testid="status-commit-badge"]')?.getAttribute("data-commit-state")
        return badge === "saved" && match && Number(match[1]) >= expectedMinRev
      },
      afterScissorsHead.revision + 3,
      { timeout: 25_000 },
    )
    const afterUndoRedoHead = (await projA.drafts.inspect(draftStudio.draft.draftId)).draft.head
    assert(
      afterUndoRedoHead.revision === afterScissorsHead.revision + 3,
      `Expected 3 history revisions from 2xUndo + 1xRedo, got ${afterScissorsHead.revision} -> ${afterUndoRedoHead.revision}`,
    )

    // Switch back to MPR ('m') and verify slice/zoom/hidden-liver/draft preserved!
    await page.keyboard.press("m")
    await page.waitForSelector('[data-testid="mpr-3plane-grid"]', { timeout: 5_000 })
    const backMprSlice = await page.textContent('[data-testid="slice-indicator"]')
    const backMprZoom = await page.textContent('[data-testid="zoom-readout"]')
    assert(backMprSlice === preSwitchState.slice, "Slice not preserved returning to MPR")
    assert(backMprZoom === preSwitchState.zoom, "Zoom not preserved returning to MPR")

    record("ac1_contour_scissors_rapid_undo_redo_and_mpr_return", {
      afterContourRev: afterContourHead.revision,
      afterScissorsRev: afterScissorsHead.revision,
      afterUndoRedoRev: afterUndoRedoHead.revision,
      returnedMode: "mpr",
      preservedSlice: backMprSlice,
      preservedZoom: backMprZoom,
    })

    // 6. AC2: Simulated disconnect -> preserved preview -> Unsaved-Leave Guard -> Same-Key Retry -> 409 Conflict -> Rebase & Retry!
    await page.keyboard.press("b")
    await page.waitForSelector('[data-testid="single-slice-refine-view"]', { timeout: 5_000 })

    let failOnceNetwork = true
    allowExpectedNetworkErrors = true
    await page.route("**/v1/operations/annotation.applyStroke", async (route) => {
      if (failOnceNetwork) {
        failOnceNetwork = false
        await route.abort("failed")
        return
      }
      await route.continue()
    })

    const countBeforeRetryStroke = capturedStudioStrokes.length
    const pRetry0 = await mapImagePixelToPageCoords(page, "axial", 145, 188)
    const pRetry1 = await mapImagePixelToPageCoords(page, "axial", 155, 188)
    await page.mouse.move(pRetry0.clientX, pRetry0.clientY)
    await page.mouse.down()
    await page.mouse.move(pRetry1.clientX, pRetry1.clientY, { steps: 3 })
    await page.mouse.up()

    await page.waitForSelector('[data-testid="status-commit-badge"][data-commit-state="retry"]', {
      timeout: 15_000,
    })
    await page.waitForSelector('[data-testid="commit-retry-btn"]', { timeout: 5_000 })

    // Trigger Unsaved-Leave Guard!
    await page.click('[data-testid="study-back-project-btn"]')
    await page.waitForSelector('[data-testid="unsaved-leave-dialog"]', { timeout: 5_000 })
    await page.screenshot({ path: shots.failureRetryGuard, fullPage: true })
    await page.click('[data-testid="unsaved-leave-stay-btn"]')
    await page.waitForSelector('[data-testid="unsaved-leave-dialog"]', { state: "detached", timeout: 5_000 })

    // Same-Key Retry -> succeeds with EXACT SAME idempotencyKey!
    await page.unroute("**/v1/operations/annotation.applyStroke")
    allowExpectedNetworkErrors = false
    await page.click('[data-testid="commit-retry-btn"]')
    await page.waitForSelector('[data-testid="status-commit-badge"][data-commit-state="saved"]', {
      timeout: 20_000,
    })

    const failedAttempt = capturedStudioStrokes[countBeforeRetryStroke]
    const retriedAttempt = capturedStudioStrokes[countBeforeRetryStroke + 1]
    assert(
      failedAttempt && retriedAttempt && failedAttempt.idempotencyKey === retriedAttempt.idempotencyKey,
      `Expected exact same idempotencyKey on retry: ${failedAttempt?.idempotencyKey} vs ${retriedAttempt?.idempotencyKey}`,
    )

    // Real 409 REVISION_CONFLICT: wait briefly for Studio's sync to settle, then advance draft head externally via SDK at an unpainted voxel!
    await page.waitForTimeout(300)
    const headBeforeConflict = (await projA.drafts.inspect(draftStudio.draft.draftId)).draft.head
    const externalEdit = await projA.drafts.applyStroke({
      draftId: draftStudio.draft.draftId,
      expectedHead: headBeforeConflict,
      segmentId: tumorSeg.segmentId,
      operation: "paint",
      plane: "axial",
      sliceIndex: TARGET_SLICE_Z,
      pointsLPS: [voxelToWorldLPS(studyA.regularGrid, [90, 90, TARGET_SLICE_Z])],
      radiusMm: 4,
      unit: "mm",
      idempotencyKey: "ms25-external-concurrent-edit",
    })
    assert(
      externalEdit.changed && externalEdit.head.revision > headBeforeConflict.revision,
      `External concurrent edit did not advance revision: before=${headBeforeConflict.revision} after=${externalEdit.head.revision}`,
    )

    allowExpectedNetworkErrors = true
    const pConf0 = await mapImagePixelToPageCoords(page, "axial", 136, 192)
    const pConf1 = await mapImagePixelToPageCoords(page, "axial", 142, 192)
    await page.mouse.move(pConf0.clientX, pConf0.clientY)
    await page.mouse.down()
    await page.mouse.move(pConf1.clientX, pConf1.clientY, { steps: 3 })
    await page.mouse.up()

    await page.waitForSelector('[data-testid="status-commit-badge"][data-commit-state="conflict"]', {
      timeout: 15_000,
    })
    await page.waitForSelector('[data-testid="commit-rebase-retry-btn"]', { timeout: 5_000 })
    await page.screenshot({ path: shots.conflictRebase, fullPage: true })
    allowExpectedNetworkErrors = false

    // Click Rebase & Retry -> commits cleanly onto externalEdit.head!
    await page.click('[data-testid="commit-rebase-retry-btn"]')
    await page.waitForSelector('[data-testid="status-commit-badge"][data-commit-state="saved"]', {
      timeout: 20_000,
    })
    const headAfterConflictRebase = (await projA.drafts.inspect(draftStudio.draft.draftId)).draft.head
    assert(
      headAfterConflictRebase.revision === externalEdit.head.revision + 1,
      `Expected rebased revision ${externalEdit.head.revision + 1}, got ${headAfterConflictRebase.revision}`,
    )

    record("ac2_retry_conflict_and_unsaved_guard_verified", {
      sameKeyRetryKey: retriedAttempt.idempotencyKey,
      externalConflictHead: `${externalEdit.head.id}@${externalEdit.head.revision}`,
      rebasedSavedHead: `${headAfterConflictRebase.id}@${headAfterConflictRebase.revision}`,
    })

    // 7. Study Switch Mid-Slow-Commit + Discard Unconfirmed + Cross-Project Isolation + Core Restart Recovery!
    let delayOneStroke = true
    allowExpectedNetworkErrors = true
    await page.route("**/v1/operations/annotation.applyStroke", async (route) => {
      if (delayOneStroke) {
        delayOneStroke = false
        await new Promise((r) => setTimeout(r, 1500))
        await route.abort("failed").catch(() => {})
        return
      }
      await route.continue().catch(() => {})
    })

    const pDiscard0 = await mapImagePixelToPageCoords(page, "axial", 128, 165)
    await page.mouse.move(pDiscard0.clientX, pDiscard0.clientY)
    await page.mouse.down()
    await page.mouse.up()

    await page.waitForSelector('[data-testid="status-commit-badge"][data-commit-state="submitting"]', {
      timeout: 5_000,
    })
    // Switch to Project B via Ctrl+K search while slow stroke is submitting -> Unsaved Leave Guard -> Discard & Leave!
    await page.click('[data-testid="study-back-project-btn"]')
    await page.waitForSelector('[data-testid="unsaved-leave-dialog"]', { timeout: 5_000 })
    await page.click('[data-testid="unsaved-leave-discard-btn"]')
    await page.waitForSelector('[data-testid="project-detail-view"]', { timeout: 10_000 })
    await page.unroute("**/v1/operations/annotation.applyStroke")
    allowExpectedNetworkErrors = false

    // Open Project B Study B and verify ZERO cross-project writes!
    await page.click(`[data-testid="rail-project-${PROJECT_B_ID}"]`)
    await page.waitForSelector(`[data-testid="project-detail-view"][data-project-id="${PROJECT_B_ID}"]`, {
      timeout: 10_000,
    })
    await page.click(`[data-testid="open-study-${studyB.volume.id}"]`)
    await page.waitForSelector(`[data-testid="study-workspace-view"][data-project-id="${PROJECT_B_ID}"]`, {
      timeout: 15_000,
    })
    const afterInspectB = await projB.segmentations.inspect(segB.segmentation.id, segB.segmentation.revision)
    assert(
      afterInspectB.segmentationLogicalDigestSha256 === baseInspectB.segmentationLogicalDigestSha256,
      "Project B was mutated by edits in Project A!",
    )

    // 8. Real Core Restart + Browser Reload -> Strictly recovers server-confirmed revision ONLY!
    const confirmedHeadBeforeRestart = (await projA.drafts.inspect(draftStudio.draft.draftId)).draft.head
    allowExpectedNetworkErrors = true
    await coreService.stop()
    coreService = await startCore(workspaceDir, [crlm.dataRoot])
    allowExpectedNetworkErrors = false

    // Reload Studio pointing at Project A Study A & verify confirmed revision restored cleanly!
    const reopenUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreService.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(STUDIO_TOKEN)}&projectId=${encodeURIComponent(PROJECT_A_ID)}&volumeId=${encodeURIComponent(studyA.volume.id)}&sliceIndex=${TARGET_SLICE_Z}`
    await page.goto(reopenUrl, { waitUntil: "networkidle" })
    await page.waitForSelector(`[data-testid="study-workspace-view"][data-project-id="${PROJECT_A_ID}"]`, {
      timeout: 25_000,
    })
    await page.waitForFunction(
      () => document.querySelector('[data-testid="canvas-hydration-status"]')?.textContent?.includes("3D MPR 就绪"),
      { timeout: 30_000 },
    )
    await page.click(`[data-testid="draft-item-${draftStudio.draft.draftId}"]`)
    await page.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="status-current-revision"]')?.textContent?.includes(expectedRef),
      `${confirmedHeadBeforeRestart.id}@${confirmedHeadBeforeRestart.revision}`,
      { timeout: 15_000 },
    )

    await page.screenshot({ path: shots.reopenRestart, fullPage: true })

    // Verify ZERO local filesystem paths leaked in DOM text
    const bodyText = await page.evaluate(() => document.body.innerText)
    assert(!containsLocalFilesystemPath(bodyText), "Local filesystem path leaked in Studio UI!")
    assert(pageErrors.length === 0, `Uncaught page errors: ${pageErrors.join("; ")}`)
    assert(consoleErrors.length === 0, `Unexpected console errors: ${consoleErrors.join("; ")}`)

    record("ac2_ac3_restart_and_isolation_verified", {
      recoveredConfirmedHead: `${confirmedHeadBeforeRestart.id}@${confirmedHeadBeforeRestart.revision}`,
      projectBDigestUnchanged: true,
      consoleErrors: 0,
      pageErrors: 0,
      localPathLeaks: 0,
    })

    const report = {
      ok: true,
      ticket: "MS-25",
      generatedAt: new Date().toISOString(),
      dataset: "TCIA CRLM-CT-1005",
      crossEntryVoxelParity: crossEntryParitySummary,
      screenshots: Object.fromEntries(
        Object.entries(shots).map(([k, p]) => [k, p.split(/[\\/]/).pop()]),
      ),
      trace,
    }
    assert(
      !containsLocalFilesystemPath(JSON.stringify(report)),
      "Report JSON must not leak local filesystem paths!",
    )
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log(`[ms25-e2e] ALL CHECKS PASSED! Report written to ${reportPath}`)
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (coreService) await coreService.stop().catch(() => {})
    if (studioServer) await studioServer.close().catch(() => {})
    if (hostServer) await hostServer.close().catch(() => {})
  }
}

main().catch((err) => {
  console.error("[ms25-e2e] FAILED:", err)
  process.exit(1)
})
