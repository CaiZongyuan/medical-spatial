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
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"

const execFileAsync = promisify(execFile)

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const STUDIO_DIST_DIR = resolve(REPO_ROOT, "apps", "studio", "dist")
const CLI_DIST_PATH = resolve(REPO_ROOT, "packages", "cli", "dist", "index.js")

const CORE_PORT = Number(process.env.MS31_CORE_PORT ?? 43101)
const STUDIO_PORT = Number(process.env.MS31_STUDIO_PORT ?? 43102)
const STUDIO_ORIGIN = `http://127.0.0.1:${STUDIO_PORT}`

const WORKSPACE_ID = "ws-crlm-ms31"
const PROJECT_ID = "proj-crlm-ms31"
const TARGET_SLICE_Z = 87

const STUDIO_TOKEN = "ms_browser_ms31_studio_owner_token_v1"
const CLI_TOKEN = "ms_cli_ms31_admin_token_v1"

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`)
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

async function runCliJson(args, env) {
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [CLI_DIST_PATH, ...args],
    {
      cwd: REPO_ROOT,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ...env },
    },
  )
  const parsed = JSON.parse(stdout)
  assert(!hasLeakedPathInJson(parsed), `CLI output leaked local path for args: ${args.join(" ")}`)
  assert(!containsLocalFilesystemPath(stderr), `CLI stderr leaked local path: ${stderr}`)
  return parsed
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
    // Clear color is roughly (10, 14, 19)
    let nonBgCount = 0
    for (let i = 0; i < buf.length; i += 4) {
      if (Math.abs(buf[i] - 10) > 15 || Math.abs(buf[i + 1] - 14) > 15 || Math.abs(buf[i + 2] - 19) > 15) {
        nonBgCount += 1
      }
    }
    return { ok: true, nonBgCount, width: w, height: h }
  })
}

async function main() {
  assert(existsSync(join(STUDIO_DIST_DIR, "index.html")), "Build apps/studio first (`pnpm build`)")
  assert(existsSync(CLI_DIST_PATH), "Build packages/cli first (`pnpm build`)")

  const crlm = findCrlmData()
  const chromiumExe = findChromiumExecutable()
  const scratchRoot = resolve(REPO_ROOT, ".scratch", "ms-31")
  const workspaceDir = join(scratchRoot, "crlm-workspace")
  const reportPath = join(scratchRoot, "ms31-studio-3d-scenes-chromium-report.json")

  rmSync(workspaceDir, { recursive: true, force: true })
  mkdirSync(workspaceDir, { recursive: true })

  const shots = {
    r1Volume3d: join(scratchRoot, "chromium-ms31-01-r1-volume-and-formal-3d.png"),
    afterEditHist: join(scratchRoot, "chromium-ms31-02-after-edit-r1-historical.png"),
    r2Delta3d: join(scratchRoot, "chromium-ms31-03-r2-delta-and-formal-3d.png"),
    cancelAndGuard: join(scratchRoot, "chromium-ms31-04-cancel-and-stale-guard.png"),
    scene2Saved: join(scratchRoot, "chromium-ms31-05-scene2-saved.png"),
    scene1Reopened: join(scratchRoot, "chromium-ms31-06-scene1-reopened.png"),
    scene2Reopened: join(scratchRoot, "chromium-ms31-07-scene2-reopened.png"),
  }

  // Add deterministic small step delay in Python worker so mid-job cancel & stale-completion tests are 100% reliable
  const prevStepDelay = process.env.MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS
  process.env.MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS = "140"

  let studioServer = null
  let coreService = null
  let browser = null

  const consoleErrors = []
  const pageErrors = []
  const trace = []
  const record = (step, details) => {
    const entry = { step, at: new Date().toISOString(), ...details }
    trace.push(entry)
    console.log(`[ms31-e2e] ${step}: ${JSON.stringify(details)}`)
  }

  try {
    studioServer = await startStaticServer(STUDIO_DIST_DIR, STUDIO_PORT, true)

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

    coreService = await ensureWorkspaceService({
      workspaceDir,
      workspaceId: WORKSPACE_ID,
      hostName: "ms31-studio-3d-verifier",
      mode: "standalone",
      port: CORE_PORT,
      persistentWorker: true,
      allowedImportRoots: [crlm.dataRoot],
      allowedBrowserOrigins: [STUDIO_ORIGIN],
      initialCredentials: [
        {
          token: CLI_TOKEN,
          principal: {
            actorId: "ms31-cli-verifier",
            principalKind: "cli",
            allowedWorkspaces: [WORKSPACE_ID],
            allowedProjects: ["*"],
            permissions: fullPerms,
          },
        },
        {
          token: STUDIO_TOKEN,
          principal: {
            actorId: "ms31-studio-researcher",
            principalKind: "browser",
            origin: STUDIO_ORIGIN,
            allowedWorkspaces: [WORKSPACE_ID],
            allowedProjects: ["*"],
            permissions: fullPerms,
          },
        },
      ],
    })

    const sdk = createClient({
      baseUrl: coreService.baseUrl,
      workspaceId: WORKSPACE_ID,
      token: CLI_TOKEN,
    })

    await sdk.projects.create({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      name: "CRLM-CT-1005 三维定量与场景研究",
      idempotencyKey: "ms31-seed-proj",
    })
    const proj = sdk.projects.open(PROJECT_ID, { workspaceId: WORKSPACE_ID })

    const studyOut = await proj.studies.importFromDirectory({
      directoryPath: crlm.ctDir,
      name: "CRLM-CT-1005",
      idempotencyKey: "ms31-seed-ct",
    })
    const segOut = await proj.segmentations.importFromDirectory({
      volume: studyOut.volume,
      path: crlm.segFile,
      name: "CRLM-CT-1005 SEG",
      idempotencyKey: "ms31-seed-seg",
    })

    const liverSeg =
      segOut.segments.find((s) => s.label.toLowerCase().includes("liver")) ??
      segOut.segments[0]
    const tumorSeg =
      segOut.segments.find((s) => s.label.toLowerCase().includes("tumor")) ??
      segOut.segments[segOut.segments.length - 1]

    const volRev1 = await proj.artifacts.getRevision(
      studyOut.volume.id,
      studyOut.volume.revision,
    )
    const segRev1 = await proj.artifacts.getRevision(
      segOut.segmentation.id,
      segOut.segmentation.revision,
    )
    const segInspect1 = await proj.segmentations.inspect(
      segOut.segmentation.id,
      segOut.segmentation.revision,
    )
    const tumor1Base = segInspect1.segments.find((s) => s.segmentId === tumorSeg.segmentId)

    const draftCreate = await proj.drafts.create({
      base: segOut.segmentation,
      draftId: "draft-ms31-main",
      idempotencyKey: "ms31-draft-main",
    })

    record("seed_crlm_study", {
      volumeRef: studyOut.volume,
      segmentationRef: segOut.segmentation,
      draftId: draftCreate.draft.draftId,
      liverSegId: liverSeg.segmentId,
      tumorSegId: tumorSeg.segmentId,
      tumor1BaseVoxels: tumor1Base.voxelCount,
      volRev1Sha256: volRev1.contentSha256,
      segRev1Sha256: segRev1.contentSha256,
    })

    browser = await chromium.launch({
      executablePath: chromiumExe,
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-gpu-sandbox",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-unsafe-swiftshader",
      ],
    })
    const context = await browser.newContext({ viewport: { width: 1520, height: 960 } })
    const page = await context.newPage()

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text())
      }
    })
    page.on("pageerror", (err) => pageErrors.push(err.message))

    // 1. Open Studio directly on CRLM-CT-1005 at slice z=87
    const studioUrl = `${STUDIO_ORIGIN}/?apiBaseUrl=${encodeURIComponent(coreService.baseUrl)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}&sessionToken=${encodeURIComponent(STUDIO_TOKEN)}&projectId=${encodeURIComponent(PROJECT_ID)}&volumeId=${encodeURIComponent(studyOut.volume.id)}&sliceIndex=${TARGET_SLICE_Z}`
    await page.goto(studioUrl, { waitUntil: "networkidle" })
    await page.waitForSelector('[data-testid="study-workspace-view"]', { timeout: 25_000 })
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="canvas-hydration-status"]')
          ?.textContent?.includes("3D MPR 就绪"),
      { timeout: 30_000 },
    )

    // Select Tumor_1
    await page.click(`[data-testid="segment-select-${tumorSeg.segmentId}"]`)

    // 2. AC1 & AC3: Compute @1 Volume (mask-based) + Reconstruct @1 Formal 3D Surface
    await page.click('[data-testid="spatial-compute-volume-btn"]')
    await page.waitForFunction(
      (expectedRef) =>
        document
          .querySelector('[data-testid="spatial-volume-card"]')
          ?.getAttribute("data-source-ref") === expectedRef,
      `${segOut.segmentation.id}@1`,
      { timeout: 30_000 },
    )
    const r1VolumeCard = await page.evaluate(() => ({
      sourceRef: document.querySelector('[data-testid="spatial-volume-card"]')?.getAttribute("data-source-ref"),
      measRef: document.querySelector('[data-testid="spatial-volume-card"]')?.getAttribute("data-measurement-ref"),
      historical: document.querySelector('[data-testid="spatial-volume-card"]')?.getAttribute("data-historical"),
      auditBasis: document.querySelector('[data-testid="volume-audit-basis"]')?.textContent?.trim(),
      mlText: document.querySelector('[data-testid="volume-value-ml"]')?.textContent?.trim(),
      mm3Text: document.querySelector('[data-testid="volume-value-mm3"]')?.textContent?.trim(),
      voxelsText: document.querySelector('[data-testid="volume-voxel-count"]')?.textContent?.trim(),
    }))
    assert(r1VolumeCard.historical === "false", `Expected @1 volume current, got ${r1VolumeCard.historical}`)
    assert(r1VolumeCard.auditBasis === "掩膜口径", `Expected mask-based audit basis, got ${r1VolumeCard.auditBasis}`)

    await page.click('[data-testid="spatial-reconstruct-btn"]')
    await page.waitForFunction(
      (expectedRef) =>
        document
          .querySelector('[data-testid="surface-3d-panel"]')
          ?.getAttribute("data-mesh-source-ref") === expectedRef &&
        Number(
          document
            .querySelector('[data-testid="surface-3d-panel"]')
            ?.getAttribute("data-rendered-surfaces") ?? "0",
        ) >= 1,
      `${segOut.segmentation.id}@1`,
      { timeout: 60_000 },
    )
    await page.waitForTimeout(300)

    const r1SurfaceState = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="surface-3d-panel"]')
      return {
        webgl2: panel?.getAttribute("data-webgl2-active"),
        meshRef: panel?.getAttribute("data-mesh-ref"),
        sourceRef: panel?.getAttribute("data-mesh-source-ref"),
        historical: panel?.getAttribute("data-mesh-historical"),
        renderedSurfaces: Number(panel?.getAttribute("data-rendered-surfaces") ?? "0"),
        footerText: document.querySelector('[data-testid="surface-3d-provenance-footer"]')?.textContent?.trim(),
      }
    })
    assert(r1SurfaceState.webgl2 === "true", "Expected WebGL2 active on 3D surface viewport")
    assert(r1SurfaceState.renderedSurfaces >= 1, "Expected >=1 rendered 3D formal surface")
    const webglPixels = await sampleWebglNonBackgroundPixels(page)
    assert(webglPixels.ok && webglPixels.nonBgCount > 50, `Expected non-blank WebGL2 3D pixels, got ${JSON.stringify(webglPixels)}`)

    await page.screenshot({ path: shots.r1Volume3d, fullPage: true })
    record("ac1_r1_volume_and_formal_3d_verified", { r1VolumeCard, r1SurfaceState, webglPixels })

    // 3. AC2 Part A: Save Scene 1 on @1 (MPR + 3D, W/L Liver-narrow 150/30, Liver visible, camera anterior)
    await page.click('[data-testid="wl-preset-liver-narrow"]')
    await page.click('[data-testid="camera3d-preset-anterior"]')
    await page.fill('[data-testid="scene-name-input"]', "场景 1 · 肝脏全景 MPR (@1)")
    await page.click('[data-testid="scene-save-btn"]')
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid^="scene-item-"]').length >= 1,
      { timeout: 15_000 },
    )

    const scene1RefText = await page.evaluate(() =>
      document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-active-scene-ref"),
    )
    assert(scene1RefText && scene1RefText.includes("@1"), `Expected Scene 1 ref, got ${scene1RefText}`)

    // Verify saving Scene 1 did NOT modify segmentation revision or digests!
    const segAfterScene1 = await proj.artifacts.list({ kind: "segmentation" })
    const segArtAfterScene1 = segAfterScene1.items.find((a) => a.id === segOut.segmentation.id)
    assert(segArtAfterScene1?.latestRevision === 1, `Saving Scene 1 mutated seg revision to ${segArtAfterScene1?.latestRevision}!`)
    const segRev1Check = await proj.artifacts.getRevision(segOut.segmentation.id, 1)
    assert(segRev1Check.contentSha256 === segRev1.contentSha256, "Scene 1 save altered seg@1 digest!")
    record("ac2_scene1_saved_without_mutating_medical_revisions", {
      scene1Ref: scene1RefText,
      segLatestRevision: segArtAfterScene1.latestRevision,
      segRev1Sha256Unchanged: true,
    })

    // 4. AC1 & AC3: Edit Tumor_1 via Brush (@1 -> @2), verify @1 immediately flips to 历史版本!
    await page.keyboard.press("b")
    await page.waitForSelector('[data-testid="single-slice-refine-view"]', { timeout: 5_000 })
    const p0 = await mapImagePixelToPageCoords(page, "axial", 140, 175)
    const p1 = await mapImagePixelToPageCoords(page, "axial", 158, 175)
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

    // Switch back to MPR and verify @1 volume & @1 surface are immediately marked 历史版本!
    await page.click('[data-testid="mode-mpr-btn"]')
    await page.waitForSelector('[data-testid="mpr-3plane-grid"]', { timeout: 5_000 })

    const historicalCheck = await page.evaluate(() => ({
      volHistorical: document.querySelector('[data-testid="spatial-volume-card"]')?.getAttribute("data-historical"),
      volHistBadge: document.querySelector('[data-testid="volume-historical-badge"]')?.textContent?.trim(),
      meshHistorical: document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-historical"),
      meshHistBadge: document.querySelector('[data-testid="surface-3d-historical-badge"]')?.textContent?.trim(),
    }))
    assert(historicalCheck.volHistorical === "true" && historicalCheck.volHistBadge?.includes("历史"), `Expected @1 volume marked historical: ${JSON.stringify(historicalCheck)}`)
    assert(historicalCheck.meshHistorical === "true" && historicalCheck.meshHistBadge?.includes("历史"), `Expected @1 surface marked historical: ${JSON.stringify(historicalCheck)}`)

    await page.screenshot({ path: shots.afterEditHist, fullPage: true })
    record("ac3_r1_marked_historical_after_edit", historicalCheck)

    // 5. Recompute @2 Volume & Formal 3D Surface -> verify exact before/after delta parity!
    await page.click('[data-testid="spatial-compute-volume-btn"]')
    await page.waitForFunction(
      (expectedRef) =>
        document
          .querySelector('[data-testid="spatial-volume-card"]')
          ?.getAttribute("data-source-ref") === expectedRef &&
        document.querySelector('[data-testid="spatial-volume-delta-card"]') !== null,
      `${segOut.segmentation.id}@2`,
      { timeout: 30_000 },
    )

    const coreDiff = await proj.history.diff({
      from: { id: segOut.segmentation.id, revision: 1 },
      to: { id: segOut.segmentation.id, revision: 2 },
    })
    const coreTumorDiff = coreDiff.segments.find((s) => s.segmentId === tumorSeg.segmentId)
    assert(coreTumorDiff && coreTumorDiff.netDeltaVoxels !== 0, "Expected non-zero Core history.diff for Tumor_1")

    const deltaCard = await page.evaluate(() => ({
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
    assert(deltaCard.parityOk === "true", `Expected delta parity OK, got ${JSON.stringify(deltaCard)}`)
    const parsedDeltaMm3 = Number.parseFloat(deltaCard.deltaMm3.replace(/[^\d.+-]/g, ""))
    const exactExpectedMm3 = coreTumorDiff.volumeDeltaMm3
    const voxelVolMm3 = coreTumorDiff.volumeDeltaMm3 / coreTumorDiff.netDeltaVoxels
    assert(
      Math.abs(parsedDeltaMm3 - exactExpectedMm3) <= 0.01,
      `Delta mm3 mismatch: UI=${parsedDeltaMm3} vs Core net*voxelVol=${exactExpectedMm3}`,
    )

    // Reconstruct @2 formal 3D surface
    await page.click('[data-testid="spatial-reconstruct-btn"]')
    await page.waitForFunction(
      (expectedRef) =>
        document
          .querySelector('[data-testid="surface-3d-panel"]')
          ?.getAttribute("data-mesh-source-ref") === expectedRef &&
        document
          .querySelector('[data-testid="surface-3d-panel"]')
          ?.getAttribute("data-mesh-historical") === "false",
      `${segOut.segmentation.id}@2`,
      { timeout: 60_000 },
    )
    const r2MeshRef = await page.getAttribute('[data-testid="surface-3d-panel"]', "data-mesh-ref")
    assert(r2MeshRef && r2MeshRef !== r1SurfaceState.meshRef, `Expected distinct @2 formal mesh ref, got ${r2MeshRef}`)

    // Verify historical @1 formal mesh is still clickable/inspectable, then return to @2!
    const r1MeshItemTestId = `mesh-history-item-${r1SurfaceState.meshRef.replace("@", "-r")}`
    await page.click(`[data-testid="${r1MeshItemTestId}"]`)
    await page.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-ref") === expectedRef &&
        document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-historical") === "true",
      r1SurfaceState.meshRef,
      { timeout: 15_000 },
    )
    await page.click('[data-testid="surface-3d-return-current-btn"]')
    await page.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-ref") === expectedRef &&
        document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-mesh-historical") === "false",
      r2MeshRef,
      { timeout: 15_000 },
    )

    await page.screenshot({ path: shots.r2Delta3d, fullPage: true })
    record("ac3_r2_delta_parity_and_historical_inspect_verified", {
      deltaCard,
      exactExpectedMm3,
      coreNetDeltaVoxels: coreTumorDiff.netDeltaVoxels,
      voxelVolumeMm3: voxelVolMm3,
      r1MeshRef: r1SurfaceState.meshRef,
      r2MeshRef,
    })

    // 6. AC1 Mid-Job Cancel (jobs.cancel): trigger formal reconstruct on Liver (large) with smoothing=10 & cancel mid-flight!
    await page.selectOption('[data-testid="spatial-smoothing-select"]', "10")
    await page.click('[data-testid="spatial-reconstruct-btn"]')
    await page.waitForSelector('[data-testid="spatial-cancel-job-btn"]', { timeout: 15_000 })
    await page.click('[data-testid="spatial-cancel-job-btn"]')
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="spatial-active-jobs"]') === null &&
        document.querySelector('[data-testid="spatial-notice-banner"]')?.getAttribute("data-notice-code") === "CANCELLED",
      { timeout: 30_000 },
    )
    const afterCancelMeshRef = await page.getAttribute('[data-testid="surface-3d-panel"]', "data-mesh-ref")
    const afterCancelVolRef = await page.getAttribute('[data-testid="spatial-volume-card"]', "data-source-ref")
    assert(afterCancelMeshRef === r2MeshRef, `Cancel corrupted previous 3D mesh: expected ${r2MeshRef}, got ${afterCancelMeshRef}`)
    assert(afterCancelVolRef === `${segOut.segmentation.id}@2`, `Cancel corrupted previous volume: got ${afterCancelVolRef}`)
    await page.selectOption('[data-testid="spatial-smoothing-select"]', "0")

    // 7. AC1 Late-Completion Guard (real delayed @1 job completing AFTER @2 is active!)
    // Intercept the next spatial.reconstruct POST to target @1 (simulating a delayed @1 job),
    // while active UI head is @2 -> real Core returns real @1 formal mesh, UI MUST NOT overwrite @2!
    let rewrittenToR1 = false
    await page.route("**/v1/operations/spatial.reconstruct", async (route) => {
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

    await page.click('[data-testid="spatial-reconstruct-btn"]')
    await page.waitForFunction(
      () =>
        Number(
          document
            .querySelector('[data-testid="study-workspace-view"]')
            ?.getAttribute("data-guarded-late-completions") ?? "0",
        ) >= 1,
      { timeout: 60_000 },
    )
    await page.unroute("**/v1/operations/spatial.reconstruct")

    const afterLateR1MeshRef = await page.getAttribute('[data-testid="surface-3d-panel"]', "data-mesh-ref")
    const guardedCount = Number(
      await page.getAttribute('[data-testid="study-workspace-view"]', "data-guarded-late-completions"),
    )
    assert(afterLateR1MeshRef === r2MeshRef, `Delayed @1 completion overwrote @2 active surface! Got ${afterLateR1MeshRef}`)
    assert(guardedCount >= 1, `Expected guardedLateCompletionCount >= 1, got ${guardedCount}`)

    await page.screenshot({ path: shots.cancelAndGuard, fullPage: true })
    record("ac1_cancel_and_late_completion_guard_verified", {
      preservedMeshAfterCancel: afterCancelMeshRef,
      preservedMeshAfterLateR1: afterLateR1MeshRef,
      guardedLateCompletionCount: guardedCount,
    })

    // 8. AC2 Part B: Configure distinct Scene 2 (Refine + 3D, W/L Abdomen 400/40, Liver hidden, camera lateral, @2) & Save!
    await page.click('[data-testid="mode-refine-btn"]')
    await page.click('[data-testid="wl-preset-abdomen"]')
    await page.click(`[data-testid="segment-vis-${liverSeg.segmentId}"]`)
    await page.click('[data-testid="camera3d-preset-lateral"]')
    await page.fill('[data-testid="scene-name-input"]', "场景 2 · 病灶精修 (@2)")
    await page.click('[data-testid="scene-save-btn"]')
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid^="scene-item-"]').length >= 2,
      { timeout: 15_000 },
    )
    const scene2RefText = await page.evaluate(() =>
      document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-active-scene-ref"),
    )
    assert(scene2RefText && scene2RefText !== scene1RefText, `Expected distinct Scene 2 ref, got ${scene2RefText}`)

    // Verify saving Scene 2 NEVER altered medical segmentation revision (still 2) or digests!
    const segArtAfterScene2 = (await proj.artifacts.list({ kind: "segmentation" })).items.find(
      (a) => a.id === segOut.segmentation.id,
    )
    const segRev2BeforeReload = await proj.artifacts.getRevision(segOut.segmentation.id, 2)
    assert(segArtAfterScene2?.latestRevision === 2, `Saving Scene 2 mutated seg revision to ${segArtAfterScene2?.latestRevision}`)
    await page.screenshot({ path: shots.scene2Saved, fullPage: true })

    // 9. Full browser reload -> Reopen Scene 1 vs Scene 2 and verify distinct restored viewpoints!
    await page.reload({ waitUntil: "networkidle" })
    await page.waitForSelector('[data-testid="study-workspace-view"]', { timeout: 25_000 })
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid^="scene-item-"]').length >= 2,
      { timeout: 25_000 },
    )

    const scene1Id = scene1RefText.split("@")[0]
    const scene2Id = scene2RefText.split("@")[0]

    // Reopen Scene 1
    await page.click(`[data-testid="scene-reopen-${scene1Id}"]`)
    await page.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="active-restored-scene-banner"]')?.getAttribute("data-scene-ref") === expectedRef,
      scene1RefText,
      { timeout: 15_000 },
    )
    await page.waitForTimeout(300)
    const restored1 = await page.evaluate((liverId) => ({
      viewMode: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-view-mode"),
      displayedSegRef: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-displayed-seg-ref"),
      liverVisible: document.querySelector(`[data-testid="segment-row-${liverId}"]`)?.getAttribute("data-visible"),
      cameraAzimuth: document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-camera-azimuth"),
      digestUnchanged: document.querySelector('[data-testid="active-restored-scene-banner"]')?.getAttribute("data-digest-unchanged"),
      pinnedBannerVisible: document.querySelector('[data-testid="pinned-scene-revision-banner"]') !== null,
    }), liverSeg.segmentId)
    assert(restored1.viewMode === "mpr", `Scene 1 expected mpr, got ${restored1.viewMode}`)
    assert(restored1.liverVisible === "true", `Scene 1 expected Liver visible, got ${restored1.liverVisible}`)
    assert(restored1.displayedSegRef === `${segOut.segmentation.id}@1`, `Scene 1 expected pinned @1, got ${restored1.displayedSegRef}`)
    assert(restored1.digestUnchanged === "true", "Scene 1 digest check failed")
    assert(restored1.pinnedBannerVisible, "Scene 1 historical pinned banner should be visible")
    await page.screenshot({ path: shots.scene1Reopened, fullPage: true })

    // Reopen Scene 2
    await page.click(`[data-testid="scene-reopen-${scene2Id}"]`)
    await page.waitForFunction(
      (expectedRef) =>
        document.querySelector('[data-testid="active-restored-scene-banner"]')?.getAttribute("data-scene-ref") === expectedRef,
      scene2RefText,
      { timeout: 15_000 },
    )
    await page.waitForTimeout(300)
    const restored2 = await page.evaluate((liverId) => ({
      viewMode: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-view-mode"),
      displayedSegRef: document.querySelector('[data-testid="study-workspace-view"]')?.getAttribute("data-displayed-seg-ref"),
      liverVisible: document.querySelector(`[data-testid="segment-row-${liverId}"]`)?.getAttribute("data-visible"),
      cameraAzimuth: document.querySelector('[data-testid="surface-3d-panel"]')?.getAttribute("data-camera-azimuth"),
      digestUnchanged: document.querySelector('[data-testid="active-restored-scene-banner"]')?.getAttribute("data-digest-unchanged"),
    }), liverSeg.segmentId)
    assert(restored2.viewMode === "refine", `Scene 2 expected refine, got ${restored2.viewMode}`)
    assert(restored2.liverVisible === "false", `Scene 2 expected Liver hidden, got ${restored2.liverVisible}`)
    assert(restored2.displayedSegRef === `${segOut.segmentation.id}@2`, `Scene 2 expected pinned @2, got ${restored2.displayedSegRef}`)
    assert(restored2.cameraAzimuth !== restored1.cameraAzimuth, `Scene 1 & Scene 2 must have distinct 3D camera viewpoints: ${restored1.cameraAzimuth} vs ${restored2.cameraAzimuth}`)
    assert(restored2.digestUnchanged === "true", "Scene 2 digest check failed")
    await page.screenshot({ path: shots.scene2Reopened, fullPage: true })

    // Confirm medical digests still 100% untouched after reload & reopening both scenes
    const volRev1Final = await proj.artifacts.getRevision(studyOut.volume.id, 1)
    const segRev1Final = await proj.artifacts.getRevision(segOut.segmentation.id, 1)
    const segRev2Final = await proj.artifacts.getRevision(segOut.segmentation.id, 2)
    assert(volRev1Final.contentSha256 === volRev1.contentSha256, "Volume digest changed!")
    assert(segRev1Final.contentSha256 === segRev1.contentSha256, "Seg@1 digest changed!")
    assert(segRev2Final.contentSha256 === segRev2BeforeReload.contentSha256, "Seg@2 digest changed!")

    record("ac2_two_scenes_reopened_distinct_views_digests_unchanged", {
      scene1Ref: scene1RefText,
      scene2Ref: scene2RefText,
      restored1,
      restored2,
    })

    // 10. AC4 Cross-Entrypoint CLI Provenance Verification (independent entrypoint!)
    const cliEnv = {
      MS_SERVICE_URL: coreService.baseUrl,
      MS_TOKEN: CLI_TOKEN,
      MS_WORKSPACE_ID: WORKSPACE_ID,
      MS_PROJECT_ID: PROJECT_ID,
    }
    const cliMesh2 = await runCliJson(
      ["spatial", "inspect-mesh", "--mesh", r2MeshRef, "--json"],
      cliEnv,
    )
    assert(cliMesh2.ok === true && cliMesh2.data.meshRole === "formal", "CLI inspect-mesh failed")
    assert(cliMesh2.data.sourceSegmentation.revision === 2, "CLI inspect-mesh wrong source revision")

    const cliScene1 = await runCliJson(
      ["scene", "inspect", "--scene", scene1RefText, "--json"],
      cliEnv,
    )
    const cliScene2 = await runCliJson(
      ["scene", "inspect", "--scene", scene2RefText, "--json"],
      cliEnv,
    )
    assert(cliScene1.ok === true && cliScene1.data.medicalDigestUnchanged === true, "CLI scene1 inspect failed")
    assert(cliScene2.ok === true && cliScene2.data.medicalDigestUnchanged === true, "CLI scene2 inspect failed")
    assert(cliScene1.data.viewport.layout === "mpr" && cliScene2.data.viewport.layout === "refine", "CLI scenes layout mismatch")
    assert(cliScene1.data.viewport.windowWidth === 150 && cliScene2.data.viewport.windowWidth === 400, "CLI scenes W/L mismatch")

    record("ac4_cli_cross_entrypoint_provenance_verified", {
      cliMesh2: {
        mesh: cliMesh2.data.mesh,
        meshRole: cliMesh2.data.meshRole,
        sourceSegmentation: cliMesh2.data.sourceSegmentation,
        triangleCount: cliMesh2.data.triangleCount,
        sourceMaskVolumeMm3: cliMesh2.data.sourceMaskVolumeMm3,
        isHistorical: cliMesh2.data.isHistorical,
      },
      cliScene1: {
        scene: cliScene1.data.scene,
        layout: cliScene1.data.viewport.layout,
        wl: [cliScene1.data.viewport.windowWidth, cliScene1.data.viewport.windowLevel],
        isHistorical: cliScene1.data.isHistorical,
        medicalDigestUnchanged: cliScene1.data.medicalDigestUnchanged,
      },
      cliScene2: {
        scene: cliScene2.data.scene,
        layout: cliScene2.data.viewport.layout,
        wl: [cliScene2.data.viewport.windowWidth, cliScene2.data.viewport.windowLevel],
        isHistorical: cliScene2.data.isHistorical,
        medicalDigestUnchanged: cliScene2.data.medicalDigestUnchanged,
      },
    })

    assert(consoleErrors.length === 0, `Unexpected browser console errors: ${consoleErrors.join(" | ")}`)
    assert(pageErrors.length === 0, `Unexpected browser page errors: ${pageErrors.join(" | ")}`)

    const report = {
      ok: true,
      ticket: "MS-31",
      dataset: "TCIA CRLM-CT-1005",
      trace,
      screenshots: Object.keys(shots),
      consoleErrors,
      pageErrors,
    }
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log(`[ms31-e2e] ALL CHECKS PASSED! Report written.`)
  } finally {
    if (prevStepDelay === undefined) {
      delete process.env.MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS
    } else {
      process.env.MS_SPATIAL_RECONSTRUCT_STEP_DELAY_MS = prevStepDelay
    }
    if (browser) await browser.close().catch(() => {})
    if (coreService) await coreService.stop().catch(() => {})
    if (studioServer) await studioServer.close().catch(() => {})
  }
}

main().catch((err) => {
  console.error("[ms31-e2e] FAILED:", err)
  process.exitCode = 1
})
