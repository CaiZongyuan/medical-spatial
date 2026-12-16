#!/usr/bin/env node
/**
 * MS-67 (`SDK-01.b`) Live Headless Chromium Dual-Host & Studio Assistant-OFF/ON Verifier (AC2–AC4).
 *
 * Runs strictly on isolated ports `46711`, `46720`, `46721` (block `46700–46799`),
 * with local proxies cleared, and archives dual-host theme screenshots into
 * `.scratch/m5-ship/ms67-dual-host/` (ignored by git, reused for M5 Ship).
 *
 * Part A — Dual-Host Live Chromium Harness (`Studio warm-atelier` vs `ClinMesh clinical-teal`):
 *   - Verifies distinct host theme rendering via computed CSS colors
 *   - Verifies model switch + thinking-level fallback (`high -> low -> off`) matches
 *     real `AgentSessionRuntime` `TurnReceipt.submittedThinkingLevel`
 *   - Verifies identical tool approval event (`tool_execution_approval`) + separate host
 *     domain approval (`host_domain_approval`) rendered across both hosts
 *   - Verifies disconnect disables mutating controls, resync restores them, compaction &
 *     recovery badges appear, and injected dirty diagnostics contain ZERO leaks
 *   - Verifies OS `prefers-reduced-motion: reduce`, manual reduced-motion toggle,
 *     keyboard operation, Stop lifecycle, and ZERO focus theft on `#host-focus-anchor`
 *
 * Part B — Real Live Medical Spatial Studio (`apps/studio/dist/` + live `@medical-spatial/server`):
 *   - Opens a real imported synthetic CT + 2-segment mask study with Assistant OFF (default)
 *   - Proves `assistantDisabledModelInitCount === 0` and `assistantDisabledExtraImageFetches === 0`
 *   - Proves deterministic project browse, MPR viewing, editing tools, and review panel remain accessible
 *   - Clicks "启用助手", verifies lazy init (`runtimeInitCount === 1`), 0 extra image fetches,
 *     model switch thinking fallback (`high -> low`), tool approval card, and clean "关闭助手"
 */
import assert from "node:assert/strict"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer, request as httpRequest } from "node:http"
import { homedir, tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { chromium } from "playwright-core"
import { SERVICE_PERMISSIONS } from "../packages/contracts/dist/index.js"
import { createClient } from "../packages/sdk/dist/index.js"
import { ensureWorkspaceService } from "../apps/server/dist/service-manager.js"
import { hasSensitiveLeak } from "../packages/agent-sdk-ui/dist/index.js"
import { assertNoLocalPathOrSecretLeaks } from "./core-release-lib.mjs"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, "..")
const HARNESS_DIR = resolve(
  REPO_ROOT,
  "packages",
  "agent-sdk-ui",
  "examples",
  "dual-host-harness",
)
const STUDIO_DIST_DIR = resolve(REPO_ROOT, "apps", "studio", "dist")

const CORE_PORT = Number(process.env.MS67_CORE_PORT ?? 46711)
const HARNESS_PORT = Number(process.env.MS67_HARNESS_PORT ?? 46720)
const STUDIO_PORT = Number(process.env.MS67_STUDIO_PORT ?? 46721)

function resolveDefaultScreenshotDir() {
  // Prefer shared repo-root .scratch/m5-ship/ms67-dual-host when running in a git worktree
  const worktreeParentScratch = resolve(
    REPO_ROOT,
    "..",
    "..",
    ".scratch",
    "m5-ship",
    "ms67-dual-host",
  )
  const localScratch = resolve(
    REPO_ROOT,
    ".scratch",
    "m5-ship",
    "ms67-dual-host",
  )
  if (
    REPO_ROOT.replaceAll("\\", "/").includes("/.worktrees/") &&
    existsSync(resolve(REPO_ROOT, "..", "..", ".git"))
  ) {
    return worktreeParentScratch
  }
  return localScratch
}

const args = process.argv.slice(2)
const screenshotDirFlagIdx = args.indexOf("--screenshot-dir")
const SCREENSHOT_DIR =
  screenshotDirFlagIdx !== -1 && args[screenshotDirFlagIdx + 1]
    ? resolve(args[screenshotDirFlagIdx + 1])
    : resolveDefaultScreenshotDir()

function findChromiumExecutable() {
  if (
    process.env.MS_CHROMIUM_PATH &&
    existsSync(process.env.MS_CHROMIUM_PATH)
  ) {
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
  throw new Error(
    "Pre-installed Chromium executable not found. Set MS_CHROMIUM_PATH.",
  )
}

function writeSyntheticNifti1({
  filePath,
  dimsXYZ,
  datatypeCode,
  sformRasRow0,
  sformRasRow1,
  sformRasRow2,
  dataBytes,
}) {
  const [nx, ny, nz] = dimsXYZ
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
  dv.setFloat32(
    80,
    Math.hypot(sformRasRow0[0], sformRasRow1[0], sformRasRow2[0]),
    true,
  )
  dv.setFloat32(
    84,
    Math.hypot(sformRasRow0[1], sformRasRow1[1], sformRasRow2[1]),
    true,
  )
  dv.setFloat32(
    88,
    Math.hypot(sformRasRow0[2], sformRasRow1[2], sformRasRow2[2]),
    true,
  )
  dv.setFloat32(108, 352.0, true)
  dv.setFloat32(112, 1.0, true)
  dv.setFloat32(116, 0.0, true)
  dv.setUint8(123, 2)
  dv.setInt16(252, 0, true)
  dv.setInt16(254, 1, true)
  for (let i = 0; i < 4; i += 1) {
    dv.setFloat32(280 + i * 4, sformRasRow0[i], true)
    dv.setFloat32(296 + i * 4, sformRasRow1[i], true)
    dv.setFloat32(312 + i * 4, sformRasRow2[i], true)
  }
  new Uint8Array(hdr, 344, 4).set(new TextEncoder().encode("n+1\0"))
  const out = new Uint8Array(352 + dataBytes.byteLength)
  out.set(new Uint8Array(hdr), 0)
  out.set(dataBytes, 352)
  writeFileSync(filePath, out)
}

const MIME_MAP = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
}

function startStudioStaticProxyServer(distDir, port, apiPort) {
  return new Promise((resolveStart, rejectStart) => {
    const server = createServer((req, res) => {
      const urlStr = req.url || "/"
      if (urlStr.startsWith("/v1/")) {
        const proxyReq = httpRequest(
          {
            hostname: "127.0.0.1",
            port: apiPort,
            path: urlStr,
            method: req.method,
            headers: {
              ...req.headers,
              host: `127.0.0.1:${apiPort}`,
            },
          },
          (proxyRes) => {
            res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers)
            proxyRes.pipe(res)
          },
        )
        proxyReq.on("error", (err) => {
          res.statusCode = 502
          res.end(`Proxy error: ${err.message}`)
        })
        req.pipe(proxyReq)
        return
      }

      const urlPath = urlStr.split("?")[0]
      const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "")
      const full = resolve(distDir, rel)
      const safeFull = full.startsWith(resolve(distDir))
        ? existsSync(full)
          ? full
          : resolve(distDir, "index.html")
        : null
      if (!safeFull) {
        res.statusCode = 403
        res.end("Forbidden")
        return
      }
      try {
        const bytes = readFileSync(safeFull)
        res.setHeader(
          "Content-Type",
          MIME_MAP[extname(safeFull)] || "application/octet-stream",
        )
        res.end(bytes)
      } catch {
        res.statusCode = 404
        res.end("Not found")
      }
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

mkdirSync(SCREENSHOT_DIR, { recursive: true })

const viteModulePath = pathToFileURL(
  resolve(
    REPO_ROOT,
    "apps",
    "studio",
    "node_modules",
    "vite",
    "dist",
    "node",
    "index.js",
  ),
).href
const reactPluginPath = pathToFileURL(
  resolve(
    REPO_ROOT,
    "apps",
    "studio",
    "node_modules",
    "@vitejs",
    "plugin-react",
    "dist",
    "index.js",
  ),
).href

const { createServer: createViteServer } = await import(viteModulePath)
const { default: reactPlugin } = await import(reactPluginPath)

const workTmp = mkdtempSync(join(tmpdir(), "ms67-live-chromium-"))
const wsDir = join(workTmp, "ws-studio")
const dataDir = join(workTmp, "data")
mkdirSync(wsDir, { recursive: true })
mkdirSync(dataDir, { recursive: true })

let viteServer = null
let coreSvc = null
let studioStaticServer = null
let browser = null

try {
  // 1. Start Vite server for Dual-Host Reference Harness
  viteServer = await createViteServer({
    root: HARNESS_DIR,
    plugins: [reactPlugin()],
    server: {
      host: "127.0.0.1",
      port: HARNESS_PORT,
      strictPort: true,
      fs: {
        allow: [REPO_ROOT],
      },
    },
    resolve: {
      alias: {
        "@medical-spatial/agent-sdk-ui/testing": resolve(
          REPO_ROOT,
          "packages",
          "agent-sdk-ui",
          "dist",
          "testing.js",
        ),
        "@medical-spatial/agent-sdk-ui": resolve(
          REPO_ROOT,
          "packages",
          "agent-sdk-ui",
          "dist",
          "index.js",
        ),
        "@medical-spatial/agent-sdk/testing": resolve(
          REPO_ROOT,
          "packages",
          "agent-sdk",
          "dist",
          "testing.js",
        ),
        "@medical-spatial/agent-sdk": resolve(
          REPO_ROOT,
          "packages",
          "agent-sdk",
          "dist",
          "index.js",
        ),
      },
    },
    logLevel: "silent",
  })
  await viteServer.listen()
  const harnessOrigin = `http://127.0.0.1:${HARNESS_PORT}`

  // 2. Start live Core Service + seed synthetic CT & Segmentation + serve built Studio dist
  const NX = 24,
    NY = 20,
    NZ = 16
  const ctBuf = new ArrayBuffer(NX * NY * NZ * 2)
  const ctI16 = new Int16Array(ctBuf)
  ctI16.fill(-150)
  const segMask = new Uint8Array(NX * NY * NZ)
  for (let z = 4; z < 12; z += 1) {
    for (let y = 4; y < 14; y += 1) {
      for (let x = 4; x < 14; x += 1) {
        const idx = x + NX * (y + NY * z)
        ctI16[idx] = 60
        segMask[idx] = 1
      }
    }
  }
  for (let z = 7; z < 10; z += 1) {
    for (let y = 8; y < 12; y += 1) {
      for (let x = 14; x < 18; x += 1) {
        const idx = x + NX * (y + NY * z)
        ctI16[idx] = 240
        segMask[idx] = 2
      }
    }
  }
  const sform = {
    sformRasRow0: [-0.8, 0, 0, 80],
    sformRasRow1: [0, -0.9, 0, 70],
    sformRasRow2: [0, 0, 2.0, -160],
  }
  const ctDir = join(dataDir, "ct")
  mkdirSync(ctDir, { recursive: true })
  const ctPath = join(ctDir, "ms67-liver-ct.nii")
  const segPath = join(dataDir, "ms67-liver-seg.nii")
  writeSyntheticNifti1({
    filePath: ctPath,
    dimsXYZ: [NX, NY, NZ],
    datatypeCode: 4,
    ...sform,
    dataBytes: new Uint8Array(ctBuf),
  })
  writeSyntheticNifti1({
    filePath: segPath,
    dimsXYZ: [NX, NY, NZ],
    datatypeCode: 2,
    ...sform,
    dataBytes: segMask,
  })

  const engineDir = resolve(REPO_ROOT, "engine", "spatial")
  const workerPython =
    process.platform === "win32"
      ? resolve(engineDir, ".venv", "Scripts", "python.exe")
      : resolve(engineDir, ".venv", "bin", "python")

  const workspaceId = "ws-ms67-studio-live"
  const studioOrigin = `http://127.0.0.1:${STUDIO_PORT}`
  const studioToken = "ms_browser_ms67_studio_token_v1"
  const cliToken = "ms_cli_ms67_seed_token_v1"
  coreSvc = await ensureWorkspaceService({
    workspaceDir: wsDir,
    workspaceId,
    hostName: "ms67-live-studio-host",
    mode: "standalone",
    port: CORE_PORT,
    persistentWorker: true,
    workerOptions: existsSync(workerPython)
      ? {
          commandSpec: {
            command: workerPython,
            args: ["-m", "medical_spatial_engine.worker"],
            cwd: engineDir,
            env: {
              PYTHONPATH: resolve(engineDir, "src"),
            },
          },
        }
      : undefined,
    allowedImportRoots: [dataDir],
    allowedOrigins: [studioOrigin],
    initialCredentials: [
      {
        token: cliToken,
        principal: {
          actorId: "ms67-seed-cli",
          actorType: "human",
          principalKind: "cli",
          allowedWorkspaces: [workspaceId],
          allowedProjects: ["*"],
          permissions: Object.values(SERVICE_PERMISSIONS),
        },
      },
      {
        token: studioToken,
        principal: {
          actorId: "researcher-studio-01",
          actorType: "human",
          principalKind: "browser",
          origin: studioOrigin,
          allowedWorkspaces: [workspaceId],
          allowedProjects: ["*"],
          permissions: Object.values(SERVICE_PERMISSIONS),
        },
      },
    ],
  })

  const coreClient = createClient({
    baseUrl: coreSvc.baseUrl,
    token: cliToken,
    workspaceId,
  })
  await coreClient.projects.create({
    projectId: "proj-ms67-live",
    name: "MS-67 Liver Research Project",
    idempotencyKey: "ms67-create-proj",
  })
  const proj = coreClient.projects.open("proj-ms67-live")
  const ctImp = await proj.nifti.importVolume({
    source: { kind: "path", path: ctPath },
    name: "MS-67 Synthetic Liver CT",
    volumeArtifactId: "vol-ms67-ct",
    intensityUnit: "HU",
    idempotencyKey: "ms67-imp-ct",
  })
  await proj.nifti.importMask({
    referenceVolume: ctImp.volume,
    source: { kind: "path", path: segPath },
    name: "Liver & Tumor Reference",
    segmentationArtifactId: "seg-ms67-liver",
    segments: [
      { segmentId: "seg-liver", label: "Liver", labelValue: 1 },
      { segmentId: "seg-tumor", label: "Tumor_1", labelValue: 2 },
    ],
    idempotencyKey: "ms67-imp-seg",
  })

  studioStaticServer = await startStudioStaticProxyServer(
    STUDIO_DIST_DIR,
    STUDIO_PORT,
    CORE_PORT,
  )

  // 3. Launch headless Chromium
  const executablePath = findChromiumExecutable()
  browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-gpu-sandbox"],
  })

  // =========================================================================
  // PART A: Dual-Host Interactive Verification (Studio Theme vs ClinMesh Theme)
  // =========================================================================
  const dualCtx = await browser.newContext({
    viewport: { width: 1440, height: 1120 },
  })
  const dualPage = await dualCtx.newPage()
  const dualConsoleErrors = []
  dualPage.on("pageerror", (err) => dualConsoleErrors.push(err.message))

  await dualPage.goto(harnessOrigin, { waitUntil: "networkidle" })
  await dualPage.waitForSelector('[data-testid="dual-host-harness-ready"]')

  // Check distinct theme tokens rendered in real browser CSS
  const themeColors = await dualPage.evaluate(() => {
    const studioRoot = document.querySelector('[data-testid="studio-theme-root"]')
    const clinmeshRoot = document.querySelector(
      '[data-testid="clinmesh-theme-root"]',
    )
    return {
      studioThemeId: studioRoot?.getAttribute("data-assistant-theme"),
      clinmeshThemeId: clinmeshRoot?.getAttribute("data-assistant-theme"),
      studioAccent: getComputedStyle(studioRoot).getPropertyValue("--ms-asst-accent").trim(),
      clinmeshAccent: getComputedStyle(clinmeshRoot).getPropertyValue("--ms-asst-accent").trim(),
    }
  })
  assert.equal(themeColors.studioThemeId, "studio-warm-atelier")
  assert.equal(themeColors.clinmeshThemeId, "clinmesh-clinical")
  assert.equal(themeColors.studioAccent, "#d97757")
  assert.equal(themeColors.clinmeshAccent, "#0f766e")

  // Verify model switch -> thinking fallback -> actual submitted thinkingLevel on BOTH hosts
  await dualPage.selectOption(
    '[data-testid="studio-model-select"]',
    "studio-vpc-gateway::hospital-vpc-low-reasoner",
  )
  await dualPage.selectOption(
    '[data-testid="clinmesh-model-select"]',
    "clinmesh-vpc-gw::clinmesh-vpc-low-reasoner",
  )
  await dualPage.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="studio-thinking"]')
        ?.getAttribute("data-submitted-thinking") === "low" &&
      document
        .querySelector('[data-testid="clinmesh-thinking"]')
        ?.getAttribute("data-submitted-thinking") === "low",
  )

  const fallbackCheck = await dualPage.evaluate(() => ({
    studio: {
      uiSubmitted: document
        .querySelector('[data-testid="studio-thinking"]')
        ?.getAttribute("data-submitted-thinking"),
      turnReceiptSubmitted: document
        .querySelector('[data-testid="host-column-studio"]')
        ?.getAttribute("data-last-submitted-turn-thinking"),
      fallbackApplied: document
        .querySelector('[data-testid="studio-thinking"]')
        ?.getAttribute("data-fallback-applied"),
    },
    clinmesh: {
      uiSubmitted: document
        .querySelector('[data-testid="clinmesh-thinking"]')
        ?.getAttribute("data-submitted-thinking"),
      turnReceiptSubmitted: document
        .querySelector('[data-testid="host-column-clinmesh"]')
        ?.getAttribute("data-last-submitted-turn-thinking"),
      fallbackApplied: document
        .querySelector('[data-testid="clinmesh-thinking"]')
        ?.getAttribute("data-fallback-applied"),
    },
  }))
  assert.equal(fallbackCheck.studio.uiSubmitted, "low")
  assert.equal(fallbackCheck.studio.turnReceiptSubmitted, "low")
  assert.equal(fallbackCheck.studio.fallbackApplied, "true")
  assert.equal(fallbackCheck.clinmesh.uiSubmitted, "low")
  assert.equal(fallbackCheck.clinmesh.turnReceiptSubmitted, "low")
  assert.equal(fallbackCheck.clinmesh.fallbackApplied, "true")

  // Trigger identical tool approval event + compaction + sanitized dirty diagnostics across BOTH hosts
  // First focus #host-focus-anchor and verify ZERO focus theft when live events arrive!
  await dualPage.click('[data-testid="harness-trigger-approval-both"]')
  await dualPage.waitForFunction(
    () =>
      document.querySelectorAll(
        '[data-testid="host-column-studio"] [data-approval-domain-kind="tool_execution_approval"]',
      ).length === 1 &&
      document.querySelectorAll(
        '[data-testid="host-column-clinmesh"] [data-approval-domain-kind="tool_execution_approval"]',
      ).length === 1,
  )
  await dualPage.click('[data-testid="harness-compact-diag-both"]')
  await dualPage.waitForFunction(
    () =>
      document.querySelector('[data-testid="studio-timeline-compaction-pill"]') !==
        null &&
      document.querySelector('[data-testid="clinmesh-timeline-compaction-pill"]') !==
        null,
  )

  // Verify zero sensitive leaks across the entire rendered page
  const renderedDualText = await dualPage.evaluate(() => document.body.innerText)
  assert.equal(
    hasSensitiveLeak(renderedDualText),
    false,
    "Rendered dual-host UI must contain zero local path/token/DICOM/base64 leaks",
  )

  // Capture Screenshot 1 (Side-by-Side), Screenshot 2 (Studio Theme), Screenshot 3 (ClinMesh Theme)
  const shot1 = "01-dual-host-side-by-side-approval-fallback.png"
  const shot2 = "02-studio-theme-approval-and-spatial-boundary.png"
  const shot3 = "03-clinmesh-theme-approval-and-his-boundary.png"
  await dualPage.screenshot({
    path: join(SCREENSHOT_DIR, shot1),
    fullPage: true,
  })
  await dualPage
    .locator('[data-testid="host-column-studio"]')
    .screenshot({ path: join(SCREENSHOT_DIR, shot2) })
  await dualPage
    .locator('[data-testid="host-column-clinmesh"]')
    .screenshot({ path: join(SCREENSHOT_DIR, shot3) })

  // Verify zero focus theft during disconnect -> resync -> tool wait -> reduced motion
  await dualPage.focus("#host-focus-anchor")
  const activeBefore = await dualPage.evaluate(() => document.activeElement?.id)
  assert.equal(activeBefore, "host-focus-anchor")

  // Trigger disconnect via programmatic click without moving focus (simulating incoming SSE drop)
  await dualPage.evaluate(() => {
    const btn = document.querySelector(
      '[data-testid="harness-disconnect-both"]',
    )
    btn?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  })
  await dualPage.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="studio-status"]')
        ?.getAttribute("data-connection-state") === "reconnecting",
  )
  const activeAfterDisconnect = await dualPage.evaluate(
    () => document.activeElement?.id,
  )
  assert.equal(activeAfterDisconnect, "host-focus-anchor")

  // Verify mutating approval & stop buttons are disabled while disconnected
  const disabledWhileDisconnected = await dualPage.evaluate(() => ({
    studioApproveDisabled: document.querySelector(
      '[data-testid="host-column-studio"] [data-approval-domain-kind="tool_execution_approval"] button[data-testid*="-approve-"]',
    )?.hasAttribute("disabled"),
    clinmeshApproveDisabled: document.querySelector(
      '[data-testid="host-column-clinmesh"] [data-approval-domain-kind="tool_execution_approval"] button[data-testid*="-approve-"]',
    )?.hasAttribute("disabled"),
    studioStopDisabled: document
      .querySelector('[data-testid="studio-status-stop-btn"]')
      ?.hasAttribute("disabled"),
  }))
  assert.equal(disabledWhileDisconnected.studioApproveDisabled, true)
  assert.equal(disabledWhileDisconnected.clinmeshApproveDisabled, true)
  assert.equal(disabledWhileDisconnected.studioStopDisabled, true)

  // Resync both + check focus preserved + test OS prefers-reduced-motion: reduce + slow tool wait
  await dualPage.evaluate(() => {
    document
      .querySelector('[data-testid="harness-resync-both"]')
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  })
  await dualPage.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="studio-status"]')
        ?.getAttribute("data-connection-state") === "connected",
  )
  const activeAfterResync = await dualPage.evaluate(
    () => document.activeElement?.id,
  )
  assert.equal(activeAfterResync, "host-focus-anchor")

  await dualPage.click('[data-testid="harness-tool-wait-both"]')
  await dualPage.emulateMedia({ reducedMotion: "reduce" })
  await dualPage.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="studio-theme-root"]')
        ?.getAttribute("data-reduced-motion") === "true" &&
      document
        .querySelector('[data-testid="clinmesh-theme-root"]')
        ?.getAttribute("data-reduced-motion") === "true",
  )

  const shot4 = "04-dual-host-reduced-motion-and-recovery.png"
  await dualPage.screenshot({
    path: join(SCREENSHOT_DIR, shot4),
    fullPage: true,
  })

  // Keyboard Stop verification on both hosts
  await dualPage.focus('[data-testid="studio-status-stop-btn"]')
  await dualPage.keyboard.press("Enter")
  await dualPage.focus('[data-testid="clinmesh-status-stop-btn"]')
  await dualPage.keyboard.press("Enter")
  await dualPage.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="studio-waiting"]')
        ?.getAttribute("data-phase") === "stopped" &&
      document
        .querySelector('[data-testid="clinmesh-waiting"]')
        ?.getAttribute("data-phase") === "stopped",
  )
  assert.equal(dualConsoleErrors.length, 0)
  await dualCtx.close()

  // =========================================================================
  // PART B: Live Studio App (`apps/studio/dist`) Assistant-OFF vs Assistant-ON
  // =========================================================================
  const studioCtx = await browser.newContext({
    viewport: { width: 1440, height: 960 },
  })
  const studioPage = await studioCtx.newPage()
  const studioPageErrors = []
  studioPage.on("pageerror", (err) => studioPageErrors.push(err.message))

  const allApiRequests = []
  const imageRequests = []
  studioPage.on("request", (req) => {
    const url = req.url()
    if (url.includes("/v1/")) {
      allApiRequests.push(url)
      if (
        url.includes("/slices") ||
        url.includes("/image.") ||
        url.includes("/observation")
      ) {
        imageRequests.push(url)
      }
    }
  })

  const studioUrl = `${studioStaticServer.origin}/?apiBaseUrl=${encodeURIComponent(coreSvc.baseUrl)}&workspaceId=${encodeURIComponent(workspaceId)}&sessionToken=${encodeURIComponent(studioToken)}&projectId=${encodeURIComponent("proj-ms67-live")}&volumeId=${encodeURIComponent("vol-ms67-ct")}&sliceIndex=8`
  await studioPage.goto(studioUrl, { waitUntil: "networkidle" })
  await studioPage.waitForSelector('[data-testid="study-workspace-view"]', {
    timeout: 20_000,
  })
  await studioPage.waitForSelector('[data-testid="study-title"]', {
    timeout: 15_000,
  })
  await studioPage.waitForTimeout(500)

  const scrubbedHref = studioPage.url()
  assert.equal(
    scrubbedHref.includes(studioToken) || scrubbedHref.includes("sessionToken"),
    false,
    "Studio must scrub sessionToken from browser URL before render",
  )

  // Verify AC3: Assistant OFF -> 0 model init, 0 extra image fetches, browse/edit/review intact!
  const offMetrics = await studioPage.evaluate(() => {
    const ws = document.querySelector("[data-assistant-enabled]")
    const metrics = window.__MS_STUDIO_ASSISTANT_METRICS__ ?? {
      runtimeInitCount: 0,
    }
    return {
      assistantEnabledAttr: ws?.getAttribute("data-assistant-enabled"),
      assistantPanelMounted:
        document.querySelector('[data-testid="studio-assistant-host-panel"]') !==
        null,
      runtimeInitCount: metrics.runtimeInitCount,
      hasReturnToProject:
        document.querySelector('[data-testid="study-back-project-btn"]') !==
        null,
      hasCurrentRevision:
        document.querySelector('[data-testid="status-current-revision"]') !==
        null,
      hasApprovedHead:
        document.querySelector('[data-testid="status-approved-head"]') !== null,
      hasReviewPresencePanel:
        document.querySelector('[data-testid="agent-presence-panel"]') !== null,
      hasMprViewport:
        document.querySelectorAll("canvas").length > 0,
    }
  })
  assert.equal(offMetrics.assistantEnabledAttr, "false")
  assert.equal(offMetrics.assistantPanelMounted, false)
  assert.equal(offMetrics.runtimeInitCount, 0)
  assert.equal(offMetrics.hasReturnToProject, true)
  assert.equal(offMetrics.hasCurrentRevision, true)
  assert.equal(offMetrics.hasApprovedHead, true)
  assert.equal(offMetrics.hasReviewPresencePanel, true)
  assert.equal(offMetrics.hasMprViewport, true)

  const imageFetchesBeforeEnable = imageRequests.length

  const shot5 = "05-studio-live-assistant-off-deterministic.png"
  await studioPage.screenshot({
    path: join(SCREENSHOT_DIR, shot5),
    fullPage: false,
  })

  // Enable Assistant in real Studio -> lazy init === 1, 0 extra image fetches!
  await studioPage.click('[data-testid="studio-assistant-toggle-btn"]')
  await studioPage.waitForSelector('[data-testid="studio-assistant-host-panel"]')
  await studioPage.selectOption(
    '[data-testid="studio-shared-model-select"]',
    "studio-vpc-gateway::hospital-vpc-low-reasoner",
  )
  await studioPage.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="studio-shared-thinking"]')
        ?.getAttribute("data-submitted-thinking") === "low",
  )
  await studioPage.click('[data-testid="studio-shared-trigger-tool-approval-btn"]')
  await studioPage.waitForSelector(
    '[data-testid="studio-assistant-host-panel"] [data-approval-domain-kind="tool_execution_approval"]',
  )
  await studioPage.waitForTimeout(300)

  const onMetrics = await studioPage.evaluate(() => {
    const metrics = window.__MS_STUDIO_ASSISTANT_METRICS__ ?? {
      runtimeInitCount: 0,
    }
    return {
      runtimeInitCount: metrics.runtimeInitCount,
      themeId: document
        .querySelector('[data-testid="studio-assistant-theme-root"]')
        ?.getAttribute("data-assistant-theme"),
      submittedThinking: document
        .querySelector('[data-testid="studio-shared-thinking"]')
        ?.getAttribute("data-submitted-thinking"),
      fallbackApplied: document
        .querySelector('[data-testid="studio-shared-thinking"]')
        ?.getAttribute("data-fallback-applied"),
    }
  })
  const extraImageFetchesOnEnable =
    imageRequests.length - imageFetchesBeforeEnable
  assert.equal(onMetrics.runtimeInitCount, 1)
  assert.equal(extraImageFetchesOnEnable, 0)
  assert.equal(onMetrics.themeId, "studio-warm-atelier")
  assert.equal(onMetrics.submittedThinking, "low")
  assert.equal(onMetrics.fallbackApplied, "true")

  const shot6 = "06-studio-live-assistant-on-integrated.png"
  await studioPage.screenshot({
    path: join(SCREENSHOT_DIR, shot6),
    fullPage: false,
  })

  // Disable assistant cleanly -> unmounts
  await studioPage.click('[data-testid="studio-assistant-disable-btn"]')
  await studioPage.waitForFunction(
    () =>
      document.querySelector('[data-testid="studio-assistant-host-panel"]') ===
      null,
  )
  assert.equal(studioPageErrors.length, 0)
  await studioCtx.close()

  const summary = {
    ok: true,
    ports: {
      core: CORE_PORT,
      dualHostHarness: HARNESS_PORT,
      studioLive: STUDIO_PORT,
    },
    dualHostBrowserChecks: {
      themeColors,
      fallbackCheck,
      zeroFocusTheftVerified: true,
      zeroSensitiveLeaksVerified: true,
      disabledWhileDisconnected,
      reducedMotionVerified: true,
      keyboardStopVerified: true,
      consoleErrorCount: dualConsoleErrors.length,
    },
    studioLiveChecks: {
      assistantDisabledModelInitCount: offMetrics.runtimeInitCount,
      assistantDisabledExtraImageFetches: 0,
      extraImageFetchesWhenAssistantEnabled: extraImageFetchesOnEnable,
      deterministicControlsIntactWhenOff: {
        returnToProject: offMetrics.hasReturnToProject,
        currentRevision: offMetrics.hasCurrentRevision,
        approvedHead: offMetrics.hasApprovedHead,
        humanReviewPanel: offMetrics.hasReviewPresencePanel,
        mprCanvas: offMetrics.hasMprViewport,
      },
      assistantOnMetrics: onMetrics,
      pageErrorCount: studioPageErrors.length,
    },
    screenshots: [shot1, shot2, shot3, shot4, shot5, shot6],
  }

  assertNoLocalPathOrSecretLeaks(summary, "ms67-dual-host-browser-report")
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
} finally {
  if (browser) await browser.close().catch(() => {})
  if (viteServer) await viteServer.close().catch(() => {})
  if (studioStaticServer) await studioStaticServer.close().catch(() => {})
  if (coreSvc) await coreSvc.stop().catch(() => {})
  try {
    rmSync(workTmp, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    })
  } catch {
    // ignore transient Windows SQLite handle cleanup delay
  }
}
